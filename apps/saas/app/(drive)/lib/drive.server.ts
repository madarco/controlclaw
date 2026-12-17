import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { egressRule } from "@/lib/db/schema/mitm";
import { driveAccount, driveAssignment, driveChange, driveFolder, driveMountState, type DriveChangeKind, type DriveChangeStatus } from "@/lib/db/schema/drive";
import { googleAccount } from "@/lib/db/schema/google";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { callVmAgent } from "@/app/(vm)/lib/vm-command";
import {
  DRIVE_NARROWED_TO_READONLY,
  DRIVE_SCOPE_RO,
  DRIVE_SCOPE_RW,
  driveEffectiveScope,
  driveGoogleCanWrite,
  driveGoogleProblem,
  extractFolderId,
  parseServiceAccountKey,
  type AddDriveFolderInput,
  type AssignDriveFolderInput,
  type ConnectDriveInput,
  type DriveChangeView,
  type DriveFolderView,
  type DriveGoogleView,
  type DriveView,
  type EditDriveFolderInput,
} from "./drive.schema";

/**
 * Google Drive folders, control-plane side (docs/plans/drive-folders.md §4, §5).
 *
 * Every change goes to the organisation's firewall as a `drive.*` command and comes back on its
 * heartbeat, the same round trip as channels, model providers and app integrations. The rows here
 * are what the console draws; the credential is not among them. A service-account key is parsed in
 * memory to split out the three fields the firewall wants, rides the encrypted half of one command,
 * and is wiped when the firewall picks it up.
 *
 * **Two credential sources** (T-78), chosen per organisation:
 *
 * - `google_account` — the org Google account the firewall already holds. The only one that can
 *   write to an ordinary My Drive folder, because it owns storage; a service account does not. The
 *   control plane sends **no secret at all** for it: the credential is already on the firewall, and
 *   the firewall refuses a proposal that carries one.
 * - `service_account` — a key in the customer's own Cloud project (plan §2.2, §13.3). Narrower: the
 *   identity owns nothing, so its reach is the folders shared with its address. Read-write needs a
 *   shared drive or domain-wide delegation, both Workspace features.
 *
 * `oauth` (the customer's own OAuth app) stays in the type because the firewall implements it. There
 * is still no console flow for it, and borrowing the Google account answers the case it was for.
 */

type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: DriveChangeStatus[] = ["queued", "awaiting_code"];
/** Mirrors the firewall's own caps, which are checked again there and in `cc-drive-apply`. */
export const MAX_FOLDERS_PER_ORG = 8;
export const MAX_FOLDERS_PER_AGENT = 4;
/** How long a queued change may sit before the console stops waiting on it. */
const CHANGE_STALE_MS = 15 * 60_000;
/** After this a queued change is offered a cancel instead of a spinner. */
const CHANGE_STUCK_MS = 45_000;
/** Reading one box's mount health is a loopback call behind an HTTPS hop; it should be quick. */
const DRIVE_STATUS_TIMEOUT_MS = 8_000;

function canManage(memberRole: string): boolean {
  // The same permission as app integrations: this hands an agent access to a customer's documents.
  return hasPermission(memberRole as MemberRole, "manageIntegrations");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change Drive folders." });
}

export function driveFolderUrl(folderId: string): string {
  return `https://drive.google.com/drive/folders/${folderId}`;
}

// ---- reads ----

async function agentsOf(organizationId: string) {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, privateIp: true },
    with: { config: { columns: { metadata: true } } },
  });
  return rows.map((r) => ({
    vmId: r.id,
    name: r.name,
    domainSuffix: r.domainSuffix, transportName: r.transportName,
    privateIp: r.privateIp,
    displayName: ((r.config?.metadata as { displayName?: string } | null)?.displayName ?? null) as string | null,
  }));
}

function changeView(row: typeof driveChange.$inferSelect, now: Date): DriveChangeView {
  return {
    id: row.id,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    tofu: row.tofu,
    createdAt: row.createdAt.toISOString(),
    // Queued for longer than a firewall takes to pick a command up. The console offers a cancel
    // rather than spinning for the full expiry.
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > CHANGE_STUCK_MS,
  };
}

/** One change, for the hook that follows it from proposal to outcome. */
export async function runGetDriveChange(organizationId: string, changeId: string, now: Date = new Date()): Promise<DriveChangeView> {
  const row = await db.query.driveChange.findFirst({ where: and(eq(driveChange.organizationId, organizationId), eq(driveChange.id, changeId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  return changeView(await expireIfDue(row, now), now);
}

/**
 * A change whose code ran out, or whose command the firewall never picked up, is expired on read.
 * No cron: the page asks, and the answer is the truth as of now.
 */
async function expireIfDue(row: typeof driveChange.$inferSelect, now: Date): Promise<typeof driveChange.$inferSelect> {
  const age = now.getTime() - row.createdAt.getTime();
  let error: string | null = null;
  if (row.status === "awaiting_code") {
    // The firewall's clock when it gave us one, and the stale fallback when it did not. Without the
    // fallback a result that omitted `expiresAt` left a change open for ever, and
    // `requireNoOpenChange` then refused every later Drive change until somebody cancelled it.
    if (row.expiresAt ? row.expiresAt.getTime() < now.getTime() : age > CHANGE_STALE_MS) error = "The code expired.";
  } else if (row.status === "queued" && age > CHANGE_STALE_MS) {
    error = "Your firewall never picked this up. Try again.";
  }
  if (!error) return row;
  // Claimed before it is settled. The firewall's own beat asks this too, so two callers routinely
  // find the same change due at the same moment — and `settleRowsAfter` is not idempotent: running
  // an `unassign` rollback twice would insert the assignment, then insert it again.
  const claimed = await db
    .update(driveChange)
    .set({ status: "expired", error })
    .where(and(eq(driveChange.id, row.id), inArray(driveChange.status, OPEN_STATUSES)))
    .returning({ id: driveChange.id });
  if (!claimed.length) {
    // Somebody else got there first, and it may well have been the firewall settling this as
    // APPLIED a moment after the deadline. Returning a fabricated `expired` here told the console a
    // change had failed when it had just succeeded, so the truth is re-read instead of assumed.
    return (await db.query.driveChange.findFirst({ where: eq(driveChange.id, row.id) })) ?? { ...row, status: "expired" as const, error };
  }
  const expired = { ...row, status: "expired" as const, error };
  await settleRowsAfter(expired, "expired", {}, error);
  return expired;
}

/**
 * The open change, if there is one. A command the firewall never picked up is expired here rather
 * than left to block every later change: the box may simply have been rebuilt.
 */
async function openChange(organizationId: string, now: Date): Promise<typeof driveChange.$inferSelect | null> {
  const row = await db.query.driveChange.findFirst({
    where: and(eq(driveChange.organizationId, organizationId), inArray(driveChange.status, OPEN_STATUSES)),
    orderBy: desc(driveChange.createdAt),
  });
  if (!row) return null;
  const settled = await expireIfDue(row, now);
  return (OPEN_STATUSES as string[]).includes(settled.status) ? settled : null;
}

/**
 * The org Google account, as far as Drive folders care. A read of a row this module does not own, so
 * it stays small and derived: whether it can be borrowed, and what to say when it cannot.
 */
async function googleFor(organizationId: string): Promise<DriveGoogleView | null> {
  const row = await db.query.googleAccount.findFirst({ where: eq(googleAccount.organizationId, organizationId) });
  if (!row) return null;
  // The scope consent actually GRANTED, not the one the connect asked for: those differ whenever
  // Google hands back less, and the firewall reads the same list to decide what it may spend.
  const scopes = new Set(row.scopes);
  const driveScope = scopes.has(DRIVE_SCOPE_RW)
    ? ("full" as const)
    : scopes.has(DRIVE_SCOPE_RO)
      ? ("readonly" as const)
      : scopes.has("https://www.googleapis.com/auth/drive.file")
        ? ("file" as const)
        : null;
  return { connected: row.state === "active", accountLabel: row.accountLabel, driveScope, state: row.state, lastError: row.lastError };
}

export async function runGetDrive(organizationId: string, memberRole: string, now: Date = new Date()): Promise<DriveView> {
  const [account, folders, assignments, mountStates, agents, box, change, google] = await Promise.all([
    db.query.driveAccount.findFirst({ where: and(eq(driveAccount.organizationId, organizationId), ne(driveAccount.state, "removed")) }),
    db.query.driveFolder.findMany({ where: eq(driveFolder.organizationId, organizationId) }),
    db.query.driveAssignment.findMany({ where: eq(driveAssignment.organizationId, organizationId) }),
    db.query.driveMountState.findMany({ where: eq(driveMountState.organizationId, organizationId) }),
    agentsOf(organizationId),
    findOrgMitmBox(organizationId),
    openChange(organizationId, now),
    googleFor(organizationId),
  ]);

  const agentName = new Map(agents.map((a) => [a.vmId, a.displayName || a.name]));
  const health = new Map(mountStates.map((m) => [`${m.folderId}:${m.vmId}`, m]));

  const folderViews: DriveFolderView[] = folders.map((f) => ({
    id: f.id,
    folderId: f.folderId,
    name: f.name,
    mode: f.mode,
    url: driveFolderUrl(f.folderId),
    mounts: assignments
      .filter((a) => a.folderId === f.id && agentName.has(a.vmId))
      .map((a) => {
        const h = health.get(`${f.id}:${a.vmId}`);
        return {
          vmId: a.vmId,
          agentName: agentName.get(a.vmId) ?? a.vmId,
          mounted: h?.mounted ?? false,
          active: h?.active ?? null,
          cacheBytes: h?.cacheBytes ?? null,
          queuedUploads: h?.queuedUploads ?? null,
          failingUploads: h?.failingUploads ?? null,
          erroredFiles: h?.erroredFiles ?? null,
          outOfSpace: h?.outOfSpace ?? null,
          lastError: h?.lastError ?? null,
          reportedAt: h?.reportedAt?.toISOString() ?? null,
        };
      }),
  }));

  // A borrowed connection has no state of its own worth showing: whether it works is whether the
  // Google account works, and that can change without a Drive change ever being made (the grant is
  // revoked, the app in Testing ages out, somebody reconnects with less). So it is derived on read,
  // the same way the firewall derives it, rather than left at whatever the last command wrote.
  const borrowedProblem = account?.kind === "google_account" ? driveGoogleProblem(google) : null;
  // The scope the credential can spend right now, not the one the row was written with: a Google
  // account reconnected with less narrows a borrowed connection with nothing written here. Read-only
  // is still a WORKING connection, so it is not a `borrowedProblem` — the folders stay up — but the
  // page has to stop saying "with write access" and stop offering read-write.
  const scope = account ? driveEffectiveScope(account.kind, account.scope, google) : "";
  const narrowed = !!account && account.scope === DRIVE_SCOPE_RW && scope === DRIVE_SCOPE_RO;
  return {
    account: account
      ? {
          id: account.id,
          kind: account.kind,
          accountLabel: account.kind === "google_account" ? (google?.accountLabel ?? account.accountLabel) : account.accountLabel,
          scope,
          canWrite: scope === DRIVE_SCOPE_RW && !borrowedProblem,
          // `pending` still means "the firewall has not confirmed this connection yet", which is a
          // Drive fact and outranks anything about the Google account.
          state: account.state === "pending" ? "pending" : borrowedProblem ? "failed" : account.state,
          lastError: borrowedProblem ?? (narrowed ? DRIVE_NARROWED_TO_READONLY : null) ?? account.lastError,
        }
      : null,
    google,
    folders: folderViews.sort((a, b) => a.name.localeCompare(b.name)),
    agents: agents.map((a) => ({ vmId: a.vmId, name: a.name, displayName: a.displayName })),
    firewallReady: !!box && box.status === "running" && !!box.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
    firewallSupportsDrive: !!box?.driveSeenAt,
    openChange: change ? changeView(change, now) : null,
    canManage: canManage(memberRole),
    maxFolders: MAX_FOLDERS_PER_ORG,
    maxFoldersPerAgent: MAX_FOLDERS_PER_AGENT,
  };
}

// ---- guards ----

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet, and it stores your Google connection." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take changes right now." });
  }
  if (!box.driveSeenAt) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall’s software is older than Drive folders. Update it from the Firewall page." });
  }
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "Another Drive change is in progress. Finish or cancel it first." });
  }
}

async function requireAccount(organizationId: string) {
  const account = await db.query.driveAccount.findFirst({ where: and(eq(driveAccount.organizationId, organizationId), ne(driveAccount.state, "removed")) });
  if (!account) throw new ORPCError("BAD_REQUEST", { message: "Connect a Google account before adding folders." });
  return account;
}

/**
 * A borrowed connection can be narrowed behind its back: somebody reconnects Google with Drive on
 * "Only its own files", or without Drive at all, and the Drive row still says `drive` while the token
 * grants nothing usable. Refused here with the reason and the fix, so the folder is not added and
 * then found empty. The firewall checks the same thing against its own copy.
 */
async function requireBorrowableGoogle(organizationId: string, account: { kind: string }): Promise<void> {
  if (account.kind !== "google_account") return;
  const problem = driveGoogleProblem(await googleFor(organizationId));
  if (problem) throw new ORPCError("BAD_REQUEST", { message: problem });
}

async function loadFolder(organizationId: string, folderRowId: string) {
  const row = await db.query.driveFolder.findFirst({ where: and(eq(driveFolder.organizationId, organizationId), eq(driveFolder.id, folderRowId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That folder isn’t set up." });
  return row;
}

async function resolveAgents(organizationId: string, vmIds: string[]) {
  if (vmIds.length === 0) return [];
  const all = await agentsOf(organizationId);
  const byId = new Map(all.map((a) => [a.vmId, a]));
  return vmIds.map((id) => {
    const a = byId.get(id);
    if (!a) throw new ORPCError("NOT_FOUND", { message: "One of those agents isn’t in this organization." });
    return { vmId: a.vmId, name: a.displayName || a.name, hostname: agentHostname(a) };
  });
}

// ---- proposing ----

async function insertChange(
  organizationId: string,
  actor: Actor | null,
  input: {
    kind: DriveChangeKind;
    summary: string;
    folderRowId?: string | null;
    accountId?: string | null;
    vmId?: string | null;
    scope?: string | null;
    previousName?: string | null;
    previousMode?: "ro" | "rw" | null;
  },
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.insert(driveChange).values({
    id,
    organizationId,
    kind: input.kind,
    summary: input.summary,
    folderRowId: input.folderRowId ?? null,
    accountId: input.accountId ?? null,
    vmId: input.vmId ?? null,
    scope: input.scope ?? null,
    previousName: input.previousName ?? null,
    previousMode: input.previousMode ?? null,
    status: "queued",
    requestedByUserId: actor?.userId ?? null,
    createdAt: now,
  });
  return id;
}

/**
 * Hand a proposal to the firewall. `secret` rides the command's encrypted part and is wiped when
 * the firewall picks it up; nothing here keeps it or a hint of it.
 *
 * The summary this side writes is only for the console's own history. The words a person is asked
 * to confirm are written by the firewall and come back on the result — a compromised control plane
 * can propose a change and cannot describe it as something smaller.
 */
async function queueProposal(
  organizationId: string,
  boxId: string,
  changeId: string,
  payload: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  actor: Actor | null,
  now: Date,
): Promise<void> {
  const command = await queueFirewallCommand({ organizationId, mitmVmId: boxId, action: "drive.propose", payload, secret, requestedByUserId: actor?.userId ?? null, now });
  await db.update(driveChange).set({ commandId: command.id }).where(eq(driveChange.id, changeId));
  await emit({
    type: "drive.proposed",
    organizationId,
    actorUserId: actor?.userId,
    payload: { changeId, kind: payload.kind, summary: (await db.query.driveChange.findFirst({ where: eq(driveChange.id, changeId), columns: { summary: true } }))?.summary },
  });
}

function folderPayload(row: { id: string; folderId: string; name: string; mode: "ro" | "rw" }) {
  return { id: row.id, folderId: row.folderId, name: row.name, mode: row.mode };
}

// ---- commands ----

export async function runConnectDrive(organizationId: string, actor: Actor, input: ConnectDriveInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  // What the connection may do, and what it does it with. The two sources read this differently: a
  // service account is told what to ask Google for, while a borrowed one is bounded by what Google
  // already granted.
  let scope: string;
  let accountLabel: string | null;
  let secret: Record<string, unknown> | undefined;
  if (input.kind === "google_account") {
    const google = await googleFor(organizationId);
    const problem = driveGoogleProblem(google);
    if (problem) throw new ORPCError("BAD_REQUEST", { message: problem });
    if (input.allowWrites && !driveGoogleCanWrite(google)) {
      throw new ORPCError("BAD_REQUEST", {
        message: 'Your Google account grants Drive as "Read only", so the agents can’t change anything. Reconnect it on the Google page with Drive on "Full" to mount a folder read-write.',
      });
    }
    scope = input.allowWrites ? DRIVE_SCOPE_RW : DRIVE_SCOPE_RO;
    accountLabel = google!.accountLabel;
    // No secret, and there must not be one: this credential is already on the firewall and has
    // never been here. The firewall refuses a `google_account` proposal that carries one.
    secret = undefined;
  } else {
    const key = parseServiceAccountKey(input.key);
    if (typeof key === "string") throw new ORPCError("BAD_REQUEST", { message: key });
    scope = input.allowWrites ? DRIVE_SCOPE_RW : DRIVE_SCOPE_RO;
    accountLabel = key.clientEmail;
    // Nested on purpose: `queueFirewallCommand` merges this object into the TOP level of the
    // payload at hand-out, and the firewall reads the credential at `payload.secret`. Passing the
    // fields flat here made `payload.secret` undefined and every connect fail with "no secret in
    // the proposal". Same shape as channels, model providers and integrations.
    secret = { secret: { clientEmail: key.clientEmail, privateKey: key.privateKey, tokenUri: key.tokenUri, ...(input.subject ? { subject: input.subject } : {}) } };
  }

  // Narrowing the grant under folders that are already read-write would leave those mounts looking
  // writable and failing on every write. The firewall refuses it too; this is the message somebody
  // can act on before they have gone and made a new key.
  if (!input.allowWrites) {
    const writable = await db.query.driveFolder.findMany({ where: and(eq(driveFolder.organizationId, organizationId), eq(driveFolder.mode, "rw")), columns: { name: true } });
    if (writable.length) {
      throw new ORPCError("BAD_REQUEST", {
        message: `${writable.map((f) => f.name).join(", ")} ${writable.length === 1 ? "is" : "are"} mounted read-write. Tick "Let agents change files", or make ${writable.length === 1 ? "it" : "them"} read-only first.`,
      });
    }
  }

  const existing = await db.query.driveAccount.findFirst({ where: and(eq(driveAccount.organizationId, organizationId), ne(driveAccount.state, "removed")) });
  const accountId = existing?.id ?? cuid();
  if (existing) {
    // A reconnect leaves the row as it is until the firewall agrees. Flipping it to `pending`, or
    // writing the new scope now, would mean a refused reconnect took the working connection with it
    // — and `drive_folder.account_id` cascades, so every folder would go too, while the firewall
    // still held the old credential and the agents still had the mounts.
    //
    // `kind` is in the same boat and for the same reason: switching source is a reconnect, and the
    // row only learns the new one when the firewall says the new credential works
    // (`settleRowsAfter`).
    await db.update(driveAccount).set({ lastError: null }).where(eq(driveAccount.id, accountId));
  } else {
    await db.insert(driveAccount).values({ id: accountId, organizationId, kind: input.kind, scope, state: "pending" });
  }

  const what = input.kind === "google_account" ? "your Google account" : accountLabel;
  const changeId = await insertChange(
    organizationId,
    actor,
    { kind: existing ? "replace" : "connect", accountId, scope, summary: `${existing ? "Reconnect" : "Connect"} Drive folders using ${what}` },
    now,
  );
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    {
      changeId,
      kind: existing ? "replace_account" : "connect_account",
      accountId,
      // The label is the firewall's to confirm: it reads a service account's back off the key it was
      // given, and a borrowed one off its own Google store. This is only what the console shows
      // while the change is in flight.
      account: { kind: input.kind, scope, accountLabel },
      agents: [],
    },
    secret,
    actor,
    now,
  );
  return { changeId };
}

export async function runForgetDrive(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const account = await requireAccount(organizationId);
  const changeId = await insertChange(organizationId, actor, { kind: "forget", accountId: account.id, summary: "Disconnect Google Drive and unmount every folder" }, now);
  await queueProposal(organizationId, box.id, changeId, { changeId, kind: "forget_account", accountId: account.id, agents: [] }, undefined, actor, now);
  return { changeId };
}

export async function runAddDriveFolder(organizationId: string, actor: Actor, input: AddDriveFolderInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const account = await requireAccount(organizationId);

  await requireBorrowableGoogle(organizationId, account);

  const folderId = extractFolderId(input.folder);
  if (!folderId) throw new ORPCError("BAD_REQUEST", { message: "That isn’t a Google Drive folder link." });
  if (input.mode === "rw" && account.scope !== DRIVE_SCOPE_RW) {
    throw new ORPCError("BAD_REQUEST", { message: "This Google connection is read-only. Reconnect it with writes allowed to add a read-write folder." });
  }

  const existing = await db.query.driveFolder.findMany({ where: eq(driveFolder.organizationId, organizationId) });
  if (existing.length >= MAX_FOLDERS_PER_ORG) throw new ORPCError("BAD_REQUEST", { message: `An organization can mount at most ${MAX_FOLDERS_PER_ORG} Drive folders.` });
  if (existing.some((f) => f.name.toLowerCase() === input.name.toLowerCase())) {
    throw new ORPCError("BAD_REQUEST", { message: `Another folder is already mounted as ${input.name}. Pick a different name.` });
  }
  if (existing.some((f) => f.folderId === folderId)) throw new ORPCError("BAD_REQUEST", { message: "That Drive folder is already set up." });
  await assertAgentCapacity(organizationId, input.vmIds, null);

  const agents = await resolveAgents(organizationId, input.vmIds);
  const rowId = cuid();
  await db.insert(driveFolder).values({ id: rowId, organizationId, accountId: account.id, folderId, name: input.name, mode: input.mode });
  for (const a of agents) await db.insert(driveAssignment).values({ id: cuid(), organizationId, folderId: rowId, vmId: a.vmId });

  const changeId = await insertChange(
    organizationId,
    actor,
    { kind: "add_folder", folderRowId: rowId, accountId: account.id, summary: `Add the Drive folder ${input.name}`, vmId: agents.length === 1 ? agents[0].vmId : null },
    now,
  );
  await queueProposal(organizationId, box.id, changeId, { changeId, kind: "add_folder", folder: folderPayload({ id: rowId, folderId, name: input.name, mode: input.mode }), agents }, undefined, actor, now);
  return { changeId };
}

export async function runEditDriveFolder(organizationId: string, actor: Actor, input: EditDriveFolderInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const account = await requireAccount(organizationId);
  const row = await loadFolder(organizationId, input.folderRowId);
  await requireBorrowableGoogle(organizationId, account);
  if (input.mode === "rw" && account.scope !== DRIVE_SCOPE_RW) {
    throw new ORPCError("BAD_REQUEST", { message: "This Google connection is read-only. Reconnect it with writes allowed to make a folder writable." });
  }
  // Any OTHER folder already using this name, compared case-insensitively because the name becomes a
  // directory and two that differ only in case are a collision waiting for a case-folding filesystem.
  const others = await db.query.driveFolder.findMany({ where: and(eq(driveFolder.organizationId, organizationId), ne(driveFolder.id, row.id)), columns: { name: true } });
  if (others.some((f) => f.name.toLowerCase() === input.name.toLowerCase())) {
    throw new ORPCError("BAD_REQUEST", { message: `Another folder is already mounted as ${input.name}. Pick a different name.` });
  }

  await db.update(driveFolder).set({ name: input.name, mode: input.mode }).where(eq(driveFolder.id, row.id));
  const agents = await resolveAgents(organizationId, (await db.query.driveAssignment.findMany({ where: eq(driveAssignment.folderId, row.id), columns: { vmId: true } })).map((a) => a.vmId));
  const changeId = await insertChange(
    organizationId,
    actor,
    { kind: "edit_folder", folderRowId: row.id, summary: `Change the Drive folder ${input.name}`, previousName: row.name, previousMode: row.mode },
    now,
  );
  await queueProposal(organizationId, box.id, changeId, { changeId, kind: "edit_folder", folder: folderPayload({ id: row.id, folderId: row.folderId, name: input.name, mode: input.mode }), agents }, undefined, actor, now);
  return { changeId };
}

export async function runRemoveDriveFolder(organizationId: string, actor: Actor, folderRowId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const row = await loadFolder(organizationId, folderRowId);
  const changeId = await insertChange(organizationId, actor, { kind: "remove_folder", folderRowId: row.id, summary: `Stop mounting the Drive folder ${row.name}` }, now);
  await queueProposal(organizationId, box.id, changeId, { changeId, kind: "remove_folder", folder: folderPayload(row), agents: [] }, undefined, actor, now);
  return { changeId };
}

export async function runAssignDriveFolder(organizationId: string, actor: Actor, input: AssignDriveFolderInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const row = await loadFolder(organizationId, input.folderRowId);
  const [agent] = await resolveAgents(organizationId, [input.vmId]);
  if (input.attached) await assertAgentCapacity(organizationId, [input.vmId], row.id);

  if (input.attached) {
    await db.insert(driveAssignment).values({ id: cuid(), organizationId, folderId: row.id, vmId: input.vmId }).onConflictDoNothing();
  } else {
    await db.delete(driveAssignment).where(and(eq(driveAssignment.folderId, row.id), eq(driveAssignment.vmId, input.vmId)));
    await db.delete(driveMountState).where(and(eq(driveMountState.folderId, row.id), eq(driveMountState.vmId, input.vmId)));
  }

  const changeId = await insertChange(
    organizationId,
    actor,
    { kind: input.attached ? "assign" : "unassign", folderRowId: row.id, vmId: input.vmId, summary: `${input.attached ? "Mount" : "Stop mounting"} ${row.name} on ${agent.name}` },
    now,
  );
  await queueProposal(organizationId, box.id, changeId, { changeId, kind: input.attached ? "assign" : "unassign", folder: folderPayload(row), agents: [agent] }, undefined, actor, now);
  return { changeId };
}

/** Refuse before the firewall has to: an agent may only mount so many folders. */
async function assertAgentCapacity(organizationId: string, vmIds: string[], exceptFolderRowId: string | null): Promise<void> {
  if (vmIds.length === 0) return;
  const rows = await db.query.driveAssignment.findMany({ where: eq(driveAssignment.organizationId, organizationId), columns: { vmId: true, folderId: true } });
  for (const vmId of vmIds) {
    const held = rows.filter((r) => r.vmId === vmId && r.folderId !== exceptFolderRowId).length;
    if (held >= MAX_FOLDERS_PER_AGENT) throw new ORPCError("BAD_REQUEST", { message: `An agent can mount at most ${MAX_FOLDERS_PER_AGENT} Drive folders.` });
  }
}

export async function runConfirmDriveChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  const row = await db.query.driveChange.findFirst({ where: and(eq(driveChange.organizationId, organizationId), eq(driveChange.id, changeId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  if (row.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  // Refused here rather than sent on: the firewall would reject it anyway, and the caller would sit
  // through the hook's 30-second wait for a generic "no answer yet" instead of being told why.
  if (row.expiresAt && row.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(row, now);
    throw new ORPCError("BAD_REQUEST", { message: "That code expired. Start the change again." });
  }
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "drive.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

export async function runCancelDriveChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const box = await findOrgMitmBox(organizationId);
  const row = await db.query.driveChange.findFirst({ where: and(eq(driveChange.organizationId, organizationId), eq(driveChange.id, changeId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  // Only a change that has not happened yet. Without this, cancelling an already-applied
  // `add_folder` would roll its rows back — cascading the assignments — while the firewall and the
  // agents still had the mount.
  if (!(OPEN_STATUSES as string[]).includes(row.status)) {
    throw new ORPCError("BAD_REQUEST", { message: "That change has already finished." });
  }
  if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "drive.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  await db.update(driveChange).set({ status: "cancelled" }).where(eq(driveChange.id, changeId));
  await settleRowsAfter(row, "cancelled");
  return { ok: true };
}

// ---- pushes ----

/**
 * Re-apply an agent's whole mount set. Called when a box reports ready, because a re-provisioned
 * box comes up with no mounts and the firewall is the only thing that knows which it should have.
 */
export async function queueDrivePush(agent: Pick<typeof vm.$inferSelect, "id" | "name" | "domainSuffix" | "organizationId">): Promise<void> {
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box || !box.driveSeenAt) return;
  // No "does it have any?" guard. The firewall's push handler is written to be called with an empty
  // set on purpose — that is how a box whose folders were unassigned while it was unreachable gets
  // its stale mounts taken down — and it no-ops for an agent it has never mounted anything on.
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: box.id,
    action: "drive.push",
    payload: { vmId: agent.id, name: agent.name, hostname: agentHostname(agent) },
  });
}

/**
 * Ask every agent that mounts something for its mount health and write it down. Called by the Drive
 * page's Refresh, and by the page's own load, because `drive_mount_state` has no other writer —
 * without this every healthy mount would read as `mounted: false` forever and a working folder would
 * be indistinguishable from a broken one.
 *
 * Best effort per box: an agent that is off or unreachable leaves its last report in place rather
 * than blanking the row, and one bad box does not fail the page.
 */
export async function runRefreshDriveMounts(organizationId: string, now: Date = new Date()): Promise<{ asked: number; answered: number }> {
  const assignments = await db.query.driveAssignment.findMany({ where: eq(driveAssignment.organizationId, organizationId), columns: { vmId: true } });
  const vmIds = [...new Set(assignments.map((a) => a.vmId))];
  if (vmIds.length === 0) return { asked: 0, answered: 0 };
  const boxes = await db.query.vm.findMany({ where: and(eq(vm.organizationId, organizationId), inArray(vm.id, vmIds)) });
  let answered = 0;
  for (const box of boxes) {
    if (box.status !== "running") continue;
    try {
      const status = (await callVmAgent(box, "/drive/status", "GET", DRIVE_STATUS_TIMEOUT_MS)) as { mounts?: unknown };
      const mounts = Array.isArray(status.mounts) ? (status.mounts as Array<Record<string, unknown>>) : [];
      await recordDriveMountState(
        organizationId,
        box.id,
        mounts.map((m) => ({
          name: String(m.name ?? ""),
          mounted: m.mounted === true,
          active: typeof m.active === "string" ? m.active : null,
          cacheBytes: typeof m.cacheBytes === "number" ? m.cacheBytes : null,
          queuedUploads: typeof m.queuedUploads === "number" ? m.queuedUploads : null,
          failingUploads: typeof m.failingUploads === "number" ? m.failingUploads : null,
          erroredFiles: typeof m.erroredFiles === "number" ? m.erroredFiles : null,
          outOfSpace: typeof m.outOfSpace === "boolean" ? m.outOfSpace : null,
          lastError: typeof m.lastError === "string" ? m.lastError : null,
        })),
        now,
      );
      answered++;
    } catch (error) {
      // A box that is booting, stopped or on an older build. Its last report stands.
      console.warn("[drive] could not read mount health", { vmId: box.id, error: (error as Error).message });
    }
  }
  return { asked: boxes.length, answered };
}

/**
 * What a box last said about its mounts, from `GET /drive/status`. A cache of the box's word, so
 * the console has something to draw before it has asked; the box stays the source of truth.
 */
export async function recordDriveMountState(
  organizationId: string,
  vmId: string,
  mounts: Array<{ name: string; mounted: boolean; active: string | null; cacheBytes: number | null; queuedUploads: number | null; failingUploads: number | null; erroredFiles: number | null; outOfSpace: boolean | null; lastError: string | null }>,
  now: Date = new Date(),
): Promise<void> {
  const folders = await db.query.driveFolder.findMany({ where: eq(driveFolder.organizationId, organizationId), columns: { id: true, name: true } });
  const byName = new Map(folders.map((f) => [f.name, f.id]));
  for (const m of mounts) {
    const folderRowId = byName.get(m.name);
    // A mount the box has and this side does not know about is not an error to record: the folder
    // was just removed here and the box has not reconciled yet.
    if (!folderRowId) continue;
    await db
      .insert(driveMountState)
      .values({
        id: cuid(),
        organizationId,
        folderId: folderRowId,
        vmId,
        mounted: m.mounted,
        active: m.active,
        cacheBytes: m.cacheBytes,
        queuedUploads: m.queuedUploads,
        failingUploads: m.failingUploads,
        erroredFiles: m.erroredFiles,
        outOfSpace: m.outOfSpace,
        lastError: m.lastError,
        reportedAt: now,
      })
      .onConflictDoUpdate({
        target: [driveMountState.folderId, driveMountState.vmId],
        set: { mounted: m.mounted, active: m.active, cacheBytes: m.cacheBytes, queuedUploads: m.queuedUploads, failingUploads: m.failingUploads, erroredFiles: m.erroredFiles, outOfSpace: m.outOfSpace, lastError: m.lastError, reportedAt: now },
      });
  }
}

// ---- default egress rules ----

/**
 * The rules the plan asks for (§5.5), added once the organisation has a folder and then left alone:
 * they are ordinary rules on the Egress page, editable and deletable like any other.
 *
 * The middle rule is the honest one. The proxy sees the folder id in a `files.list` query and can
 * pin it, but a per-file read carries only the file id — so that rule lets every one of them
 * through, and its name says so. The rows exist to put the limitation on the screen rather than
 * only in a document.
 */
export const DRIVE_EGRESS_RULE_PREFIX = "Drive:";
const GOOGLE_API_HOST = "www.googleapis.com";

/**
 * The rules the plan asked for (§5.5) are **not created automatically**, and this is why.
 *
 * `match_path` is a substring test against the request path including the query
 * (`rust/bins/cc-proxy`), and the plan's set was: allow each folder id, allow
 * `/drive/v3/files/`, block the rest of the host. Checked against what rclone actually sends:
 *
 * - An upload is `POST /upload/drive/v3/files?uploadType=resumable` — no trailing slash after
 *   `files` — so it misses the allow rule and hits the block. Every write to a read-write folder
 *   would fail.
 * - Listing a SUBfolder is `GET /drive/v3/files?q='<subfolderId>' in parents`, and only the root
 *   folder's id has an allow rule. Nothing below the top level of a mounted folder would be
 *   readable.
 * - A blanket block on `www.googleapis.com` also catches anything else on that host an agent was
 *   already doing, which is not ours to break on the way past.
 *
 * A folder-scoped rule set is therefore not something the proxy can express: a per-file call
 * carries only the file id, which is the limitation §2.6 already records. Recommended rules, with
 * the correct prefixes (`/drive/v3/` and `/upload/drive/v3/`) and the honest caveat, belong in the
 * feature doc where somebody can decide to add them; creating them here would ship a default that
 * breaks the feature it is meant to bound.
 *
 * `driveEgressRuleSuggestions` is what the doc and the Egress page's empty state can show.
 */
export function driveEgressRuleSuggestions(): Array<{ name: string; matchDomain: string; matchPath: string | null; effect: "allow" | "block"; priority: number; note: string }> {
  return [
    {
      name: `${DRIVE_EGRESS_RULE_PREFIX} the Drive API`,
      matchDomain: GOOGLE_API_HOST,
      matchPath: "/drive/v3/",
      effect: "allow",
      priority: 100,
      note: "Listing, metadata, reads and Google-doc exports.",
    },
    {
      name: `${DRIVE_EGRESS_RULE_PREFIX} Drive uploads`,
      matchDomain: GOOGLE_API_HOST,
      matchPath: "/upload/drive/v3/",
      effect: "allow",
      priority: 101,
      note: "Writes go to a different path prefix; without this rule a read-write folder cannot save.",
    },
    {
      name: `${DRIVE_EGRESS_RULE_PREFIX} everything else on Google’s API host`,
      matchDomain: GOOGLE_API_HOST,
      effect: "block",
      matchPath: null,
      priority: 120,
      note: "Stops the Drive token being used on other Google APIs. It doesn’t limit the token to the chosen folders. A per-file call has only the file ID, so the proxy can’t tell its folder. What bounds the reach is the service account, which only sees the folders shared with it.",
    },
  ];
}

// ---- results ----

type Outcome = "applied" | "failed" | "cancelled" | "expired";

/**
 * A `drive.*` command settled on the firewall's heartbeat. Called from the results loop in
 * `firewall.rpc.ts`, which has no try/catch around it — a throw here would abort the whole beat, so
 * `last_seen_at` would not be stamped and no command would be handed out at all. A settle that
 * cannot be written is worth a log line, never the organisation's control channel.
 */
export async function onDriveCommandResult(box: typeof vm.$inferSelect, row: FirewallCommandRow): Promise<void> {
  try {
    await settleDriveResult(box, row);
  } catch (error) {
    console.error("[drive] could not settle a command result", { boxId: box.id, commandId: row.id, action: row.action, error });
  }
}

async function settleDriveResult(box: typeof vm.$inferSelect, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  // A push carries no change row: it is the firewall re-applying what it already holds.
  if (row.action === "drive.push") return;

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : typeof data.changeId === "string" ? data.changeId : null;
  if (!changeId) return;
  const change = await db.query.driveChange.findFirst({ where: eq(driveChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;

  if (status === "awaiting_code") {
    await db.update(driveChange).set({
      status: "awaiting_code",
      // The firewall's own words, which are what the person was asked to confirm.
      summary: typeof data.summary === "string" ? data.summary : change.summary,
      sentVia: typeof data.sentVia === "string" ? data.sentVia : null,
      attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null,
      // The firewall owns the clock on a code; the console counts down to what it said.
      expiresAt: typeof data.expiresAt === "string" && !Number.isNaN(Date.parse(data.expiresAt)) ? new Date(data.expiresAt) : null,
    }).where(eq(driveChange.id, change.id));
    return;
  }
  if (status === "invalid_code") {
    await db.update(driveChange).set({ attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null, error: result?.message ?? "Wrong code." }).where(eq(driveChange.id, change.id));
    return;
  }

  const outcome: Outcome = status === "applied" ? "applied" : status === "cancelled" ? "cancelled" : status === "expired" ? "expired" : "failed";
  const error = outcome === "applied" ? null : (result?.message ?? "The firewall refused the change.");
  await db
    .update(driveChange)
    .set({ status: outcome, tofu: data.tofu === true, error, summary: typeof data.summary === "string" ? data.summary : change.summary })
    .where(eq(driveChange.id, change.id));
  // `error` is passed rather than read off `change`: that row was loaded before the update above, so
  // its `error` is still null and the account would have got a generic line instead of Google's.
  await settleRowsAfter(change, outcome, data, error);
}

/**
 * Bring the rows in line with what the firewall did. The firewall is the source of truth for
 * whether a change happened, so a refusal has to undo what was written optimistically — otherwise
 * the console shows a folder the agents do not have.
 */
async function settleRowsAfter(change: typeof driveChange.$inferSelect, outcome: Outcome, data: Record<string, unknown> = {}, error: string | null = null): Promise<void> {
  const accountLabel = typeof data.accountLabel === "string" ? data.accountLabel : null;
  // Which credential the firewall actually stored. A reconnect can change source (T-78), and only
  // the firewall knows it took — a refused one leaves the working connection, and its kind, alone.
  const kind = data.kind === "google_account" || data.kind === "service_account" || data.kind === "oauth" ? data.kind : null;

  if (change.kind === "connect" || change.kind === "replace") {
    if (!change.accountId) return;
    if (outcome === "applied") {
      // The scope lands HERE and not at propose time: until the firewall has the new key, the grant
      // is still whatever the old one was, and the console must not say otherwise.
      await db
        .update(driveAccount)
        .set({ state: "active", lastError: null, ...(change.scope ? { scope: change.scope } : {}), ...(accountLabel ? { accountLabel } : {}), ...(kind ? { kind } : {}) })
        .where(eq(driveAccount.id, change.accountId));
    } else if (change.kind === "connect") {
      // A first connect that never happened leaves nothing half set up.
      await db.delete(driveAccount).where(eq(driveAccount.id, change.accountId));
    } else {
      // A refused reconnect leaves the connection that is still working, with the reason on it.
      // Keyed off the change kind and not the row's state: a `pending` row can also be a live
      // connection somebody is replacing, and deleting it cascades away every folder.
      await db.update(driveAccount).set({ lastError: error ?? "The new connection wasn’t applied." }).where(eq(driveAccount.id, change.accountId));
    }
    return;
  }

  if (change.kind === "forget") {
    if (outcome !== "applied") return;
    await db.delete(driveFolder).where(eq(driveFolder.organizationId, change.organizationId));
    await db.delete(driveAccount).where(eq(driveAccount.organizationId, change.organizationId));
    return;
  }

  if (!change.folderRowId) return;

  if (change.kind === "edit_folder") {
    // The name and mode were written before the firewall agreed, and a refusal is most likely its
    // own name-clash or read-only-grant check. Leaving `mode: "rw"` on a folder that is still
    // mounted read-only is precisely the failure those checks exist to prevent, so put both back.
    if (outcome !== "applied" && change.previousName && change.previousMode) {
      await db.update(driveFolder).set({ name: change.previousName, mode: change.previousMode }).where(eq(driveFolder.id, change.folderRowId));
    }
    return;
  }
  if (change.kind === "add_folder") {
    // Written before the firewall agreed, so a refusal takes it back out.
    if (outcome !== "applied") await db.delete(driveFolder).where(eq(driveFolder.id, change.folderRowId));
    return;
  }
  if (change.kind === "remove_folder") {
    if (outcome === "applied") await db.delete(driveFolder).where(eq(driveFolder.id, change.folderRowId));
    return;
  }
  if (change.kind === "assign" && outcome !== "applied" && change.vmId) {
    await db.delete(driveAssignment).where(and(eq(driveAssignment.folderId, change.folderRowId), eq(driveAssignment.vmId, change.vmId)));
    return;
  }
  if (change.kind === "unassign" && outcome !== "applied" && change.vmId) {
    await db.insert(driveAssignment).values({ id: cuid(), organizationId: change.organizationId, folderId: change.folderRowId, vmId: change.vmId }).onConflictDoNothing();
  }
}

/** Whether this firewall's software knows the `drive.*` commands (`features` on its heartbeat). */
export function driveFeatureStamp(beat: { features?: string[] }, now: Date): { driveSeenAt: Date } | null {
  return beat.features?.includes("drive_folders") ? { driveSeenAt: now } : null;
}
