import "server-only";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import {
  googleAccount,
  googleAgentState,
  googleAssignment,
  googleChange,
  type GoogleChangeKind,
  type GoogleChangeStatus,
  type GoogleServiceName,
} from "@/lib/db/schema/google";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { callVmAgent } from "@/app/(vm)/lib/vm-command";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, readOpenCommands, staleCommandMessage, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import {
  agentStatusError,
  audienceExpires,
  googleServiceName,
  GOOGLE_CHANGE_STUCK_MS,
  type ConnectGoogleInput,
  type GoogleAccountView,
  type GoogleAgentView,
  type GoogleChangeView,
  type GoogleServiceId,
  type GoogleView,
  type GrantGoogleInput,
  type SetGoogleServicesInput,
} from "./google.schema";

/**
 * The organization's own Google account, control-plane side (docs/features/google-account.md).
 *
 * The same shape as Drive folders and the model providers: the console collects what it needs and
 * hands it to the org's firewall as a `google.*` command; the firewall holds the credential, decides
 * whether the change needs a confirmation code, sends the code through an agent, and pushes the
 * placeholder to the agent boxes with its own signature. What comes back on the heartbeat updates the
 * rows here.
 *
 * **Connecting is two steps, and this side does neither of the interesting ones.** `runConnectGoogle`
 * sends the customer's OAuth client to the firewall, which answers with an authorization URL; the
 * person consents at Google; `/oauth/callback` relays the `code` back through
 * `runGoogleOauthCallback`, and the firewall — which alone holds the PKCE verifier and the client
 * secret — exchanges it. So the control plane never sees a refresh token, and the `code` it does
 * relay is worthless without the verifier.
 *
 * What is kept here is what the console shows. The client secret passes through once, in the
 * encrypted part of one command, wiped when the firewall picks it up.
 */

type VmRow = typeof vm.$inferSelect;
type ChangeRow = typeof googleChange.$inferSelect;
type AccountRow = typeof googleAccount.$inferSelect;
type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: GoogleChangeStatus[] = ["queued", "awaiting_authorization", "awaiting_code"];

/** One loopback call per agent, run from a console read, so it fails fast rather than hanging a page. */
/**
 * `GET /google/status`. The box shells out to `gog --version`, for which it allows itself 10 s
 * (`GOOGLE_VERSION_MS`); at 5 s we gave up first and reported a box that was answering as one
 * that was not.
 */
const GOOGLE_STATUS_TIMEOUT_MS = 15_000;

/**
 * Connecting a Google account, changing what it covers and choosing which agents hold it are all
 * owner and admin. `manageIntegrations` rather than a permission of its own: this is a credential the
 * firewall holds on the organization's behalf, which is exactly what that page is.
 */
function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageIntegrations");
}

/** One URL for every organization, and what the customer registers in their own OAuth client. */
export function googleRedirectUri(): string {
  const base = process.env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, "") || "https://controlclaw.com";
  return `${base}/oauth/callback`;
}

async function listAgents(organizationId: string): Promise<Array<VmRow & { displayName: string | null }>> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map((row) => ({ ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null }));
}

/** One agent in a proposal: everything the firewall needs to reach its box. */
function agentRef(agent: Pick<VmRow, "id" | "name" | "domainSuffix"> & { displayName?: string | null }) {
  return { vmId: agent.id, name: agent.displayName || agent.name, hostname: agentHostname(agent) };
}

function accountView(row: AccountRow): GoogleAccountView {
  return {
    id: row.id,
    accountLabel: row.accountLabel,
    services: row.services as GoogleServiceId[],
    scopes: row.scopes,
    gmailScope: row.gmailScope,
    driveScope: row.driveScope,
    audience: row.audience,
    clientId: row.clientId,
    projectId: row.projectId,
    state: row.state,
    lastError: row.lastError,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function changeView(row: ChangeRow, now: Date): GoogleChangeView {
  return {
    id: row.id,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    authorizeUrl: row.status === "awaiting_authorization" ? row.authorizeUrl : null,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    tofu: row.tofu,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > GOOGLE_CHANGE_STUCK_MS,
    request:
      row.kind === "connect" || row.kind === "reconnect"
        ? {
            clientId: row.clientId,
            projectId: row.projectId,
            services: (row.services ?? []) as GoogleServiceId[],
            gmailScope: row.gmailScope ?? "read-send",
            driveScope: row.driveScope ?? "readonly",
            audience: row.audience ?? "external_production",
          }
        : null,
  };
}

// ---- the change in flight ----

/**
 * A change whose code ran out, or whose command the firewall never picked up, is expired here and the
 * account row settled with it. Read-driven, no cron — same as Drive and the model providers.
 */
async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if ((row.status === "awaiting_code" || row.status === "awaiting_authorization") && row.expiresAt && row.expiresAt.getTime() < now.getTime()) {
    error = row.status === "awaiting_code" ? "The code expired" : "The Google sign-in wasn’t finished in time";
  } else if (row.status === "queued") {
    error = await staleCommandMessage(row.commandId, row.createdAt, now);
  }
  if (!error) return row;
  // Claim it before settling: this runs on every console read, so two callers routinely find the same
  // change due at the same moment and `settleRowsAfter` is not idempotent.
  const claimed = await db
    .update(googleChange)
    .set({ status: "expired", error })
    .where(and(eq(googleChange.id, row.id), inArray(googleChange.status, OPEN_STATUSES)))
    .returning({ id: googleChange.id });
  const expired = { ...row, status: "expired" as const, error };
  if (!claimed.length) return expired; // somebody else got there first and settled it
  await settleRowsAfter(expired, "expired", null);
  return expired;
}

/** Expire what ran out; return the change still in flight for this org, if any (one per org). */
async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.googleChange.findMany({
    where: and(eq(googleChange.organizationId, organizationId), inArray(googleChange.status, OPEN_STATUSES)),
    orderBy: [desc(googleChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet, and it stores your Google account." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take changes right now." });
  }
  if (!box.googleSeenAt) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Your firewall’s software doesn’t support a Google account yet. Update it from the Firewall page and try again.",
    });
  }
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "Another Google account change is in progress. Finish or cancel it first." });
  }
}

async function theAccount(organizationId: string): Promise<AccountRow | null> {
  const row = await db.query.googleAccount.findFirst({ where: eq(googleAccount.organizationId, organizationId) });
  return row && row.state !== "removed" ? row : null;
}

// ---- reads ----

export async function runGetGoogle(organizationId: string, memberRole: string, now: Date = new Date()): Promise<GoogleView> {
  const [box, account, agents, states, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.googleAccount.findFirst({ where: eq(googleAccount.organizationId, organizationId) }),
    listAgents(organizationId),
    db.query.googleAgentState.findMany({ where: eq(googleAgentState.organizationId, organizationId) }),
    openChange(organizationId, now),
    db.query.googleChange.findMany({ where: eq(googleChange.organizationId, organizationId), orderBy: [desc(googleChange.createdAt)], limit: 8 }),
  ]);
  const live = account && account.state !== "removed" ? account : null;
  const grants = live
    ? await db.query.googleAssignment.findMany({ where: eq(googleAssignment.accountId, live.id), columns: { vmId: true } })
    : [];
  const granted = new Set(grants.map((g) => g.vmId));
  const byVm = new Map(states.map((s) => [s.vmId, s]));
  // Which agents have a re-push in flight (T-64), so the Retry button can say so rather than being
  // clicked again. `readOpenCommands`, not `listOpenCommands`: this page polls, and the latter
  // starts by expiring stale commands, which would make every poll a write.
  const pushing = new Set(
    box ? (await readOpenCommands(box.id)).filter((c) => c.action === "google.push").map((c) => String(c.payload.vmId ?? "")) : [],
  );

  return {
    account: live ? accountView(live) : null,
    agents: agents.map((a): GoogleAgentView => {
      const s = byVm.get(a.id);
      return {
        vmId: a.id,
        name: a.name,
        displayName: a.displayName,
        status: a.status,
        granted: granted.has(a.id),
        gogVersion: s?.gogVersion ?? null,
        hasPlaceholder: s?.hasPlaceholder ?? false,
        lastError: s?.lastError ?? null,
        reportedAt: s?.reportedAt.toISOString() ?? null,
        pushing: pushing.has(a.id),
      };
    }),
    firewallReady: !!box && box.status === "running" && !!box.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
    firewallSupportsGoogle: !!box?.googleSeenAt,
    openChange: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
    canManage: canManage(memberRole),
    redirectUri: googleRedirectUri(),
  };
}

export async function runGetGoogleChange(organizationId: string, changeId: string, now = new Date()): Promise<GoogleChangeView> {
  const row = await db.query.googleChange.findFirst({ where: and(eq(googleChange.id, changeId), eq(googleChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  return changeView(await expireIfDue(row, now), now);
}

/**
 * Ask each granted agent box what it actually has, and write it down.
 *
 * A read, so anyone who can see the page can run it: it changes nothing, and a member looking at a
 * stale row is worse than one loopback call per agent. A box that cannot be reached is recorded as
 * such rather than left showing what it said last week.
 */
export async function runRefreshGoogleAgents(organizationId: string, memberRole: string): Promise<{ checked: number }> {
  // Gated even though it changes nothing about the account: it drives one loopback call per granted
  // agent and a write each, and a member cannot open the page it belongs to in the first place.
  if (!canManage(memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const account = await theAccount(organizationId);
  if (!account) return { checked: 0 };
  const grants = await db.query.googleAssignment.findMany({ where: eq(googleAssignment.accountId, account.id), columns: { vmId: true } });
  if (!grants.length) return { checked: 0 };
  const agents = (await listAgents(organizationId)).filter((a) => grants.some((g) => g.vmId === a.id));
  for (const agent of agents) {
    let gogVersion: string | null = null;
    let hasPlaceholder = false;
    let lastError: string | null = null;
    try {
      const status = (await callVmAgent(agent, "/google/status", "GET", GOOGLE_STATUS_TIMEOUT_MS)) as { gogVersion?: unknown; hasPlaceholder?: unknown };
      gogVersion = typeof status.gogVersion === "string" ? status.gogVersion : null;
      hasPlaceholder = status.hasPlaceholder === true;
    } catch (error) {
      // Two different answers, and the console's advice differs: a box whose Ansible predates `gog`
      // answers 501 and needs its Update button, while anything else is a box that did not answer.
      // `callVmAgent` throws `Agent error <status>: <body>` for any non-2xx, so the status is what
      // tells them apart. The body is not passed on — whatever a box or a proxy said is not text to
      // put in front of a customer — but it is kept in the server log.
      lastError = agentStatusError(error as Error);
      console.error("google status failed for vm", agent.id, error);
    }
    await recordAgentState(organizationId, agent.id, { gogVersion, hasPlaceholder, lastError });
  }
  return { checked: agents.length };
}

async function recordAgentState(
  organizationId: string,
  vmId: string,
  values: { gogVersion?: string | null; hasPlaceholder?: boolean; lastError?: string | null },
): Promise<void> {
  await db
    .insert(googleAgentState)
    .values({
      id: cuid(),
      organizationId,
      vmId,
      gogVersion: values.gogVersion ?? null,
      hasPlaceholder: values.hasPlaceholder ?? false,
      lastError: values.lastError ?? null,
      reportedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [googleAgentState.vmId],
      set: {
        // A box that failed keeps the version it last reported: not knowing what it runs is a
        // different thing from it having told us nothing, and the console reads the two differently.
        ...(values.gogVersion !== undefined && values.gogVersion !== null ? { gogVersion: values.gogVersion } : {}),
        ...(values.hasPlaceholder !== undefined ? { hasPlaceholder: values.hasPlaceholder } : {}),
        lastError: values.lastError ?? null,
        reportedAt: new Date(),
      },
    });
}

// ---- proposing ----

async function insertChange(
  organizationId: string,
  actor: Actor | null,
  input: { kind: GoogleChangeKind; summary: string; accountId?: string | null; vmId?: string | null } & Partial<typeof googleChange.$inferInsert>,
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.insert(googleChange).values({ ...input, id, organizationId, status: "queued", requestedByUserId: actor?.userId ?? null, createdAt: now });
  return id;
}

async function queueProposal(
  organizationId: string,
  boxId: string,
  changeId: string,
  action: string,
  payload: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  actor: Actor | null,
  summary: string,
  now: Date,
): Promise<void> {
  const command = await queueFirewallCommand({ organizationId, mitmVmId: boxId, action, payload, secret, requestedByUserId: actor?.userId ?? null, now });
  await db.update(googleChange).set({ commandId: command.id, status: "queued" }).where(eq(googleChange.id, changeId));
  await emit({ type: "google.proposed", organizationId, actorUserId: actor?.userId, payload: { changeId, kind: payload.kind, summary } });
}

/**
 * Step one of connecting: hand the customer's OAuth client to the firewall and ask it to start an
 * authorization. The secret rides the command's encrypted part and is wiped when the firewall picks
 * it up; nothing about the account is written here until the connection is confirmed.
 */
export async function runConnectGoogle(organizationId: string, actor: Actor, input: ConnectGoogleInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const existing = await theAccount(organizationId);
  const kind: GoogleChangeKind = existing ? "reconnect" : "connect";
  const agents = (await listAgents(organizationId)).filter((a) => input.vmIds.includes(a.id));
  if (agents.length !== input.vmIds.length) throw new ORPCError("BAD_REQUEST", { message: "One of those agents isn’t in this organization." });

  // The firewall writes the real summary once it knows which account consented; this is what the
  // history shows in the meantime.
  const summary = `${existing ? "Reconnect" : "Connect"} a Google account (${input.services.map((s) => googleServiceName(s)).join(", ")})`;
  const projectId = input.projectId ? input.projectId : null;
  const changeId = await insertChange(
    organizationId,
    actor,
    {
      kind,
      summary,
      accountId: existing?.id ?? null,
      services: input.services as GoogleServiceName[],
      gmailScope: input.gmailScope,
      driveScope: input.driveScope,
      audience: input.audience,
      clientId: input.clientId,
      projectId,
    },
    now,
  );
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    "google.propose",
    {
      changeId,
      kind: existing ? "replace_account" : "connect_account",
      client: { clientId: input.clientId, redirectUri: googleRedirectUri() },
      services: input.services,
      gmailScope: input.gmailScope,
      driveScope: input.driveScope,
      audience: input.audience,
      projectId,
      agents: agents.map(agentRef),
    },
    // The client secret. The firewall needs it to exchange the code and to refresh; it is never
    // stored on this side and never leaves that box again.
    //
    // At the TOP level, deliberately: `takeNextCommand` merges the decrypted half with
    // `{ ...payload, ...secret }`, a shallow spread, so `{ client: { clientSecret } }` would replace
    // the whole `client` object instead of adding a field to it — and every connect would fail
    // validation on the firewall for want of a client id. A secret has to occupy a key of its own.
    { clientSecret: input.clientSecret },
    actor,
    summary,
    now,
  );
  return { changeId };
}

/**
 * Step two: the person came back from Google. Relay the `code` to the firewall, which holds the
 * verifier and the client secret and is the only thing that can spend it.
 *
 * The `state` row is what routes it, and the caller must be a signed-in member of that organization
 * who may manage integrations — so a leaked `state` cannot be spent by a stranger to bind THEIR
 * Google account to somebody else's agents.
 */
export async function runGoogleOauthCallback(
  input: { state: string; code: string | null; error: string | null },
  session: { organizationId: string; userId: string; memberRole: string } | null,
  now: Date = new Date(),
): Promise<{ ok: boolean; changeId: string | null; message: string }> {
  const change = await db.query.googleChange.findFirst({ where: eq(googleChange.oauthState, input.state) });
  if (!change) return { ok: false, changeId: null, message: "This sign-in is no longer waiting. Start it again from the Integrations page." };
  if (change.status !== "awaiting_authorization") {
    return {
      ok: false,
      changeId: change.id,
      message: change.status === "applied" ? "This Google account is already connected." : "This sign-in is no longer waiting. Start it again.",
    };
  }
  if (!session || session.organizationId !== change.organizationId || !canManage(session.memberRole)) {
    return { ok: false, changeId: change.id, message: "Sign in to ControlClaw in this browser, with the organization that started the connection, to finish it." };
  }
  const box = await findOrgMitmBox(change.organizationId);
  if (!box) return { ok: false, changeId: change.id, message: "Your firewall is gone. Start again once it is back." };
  await queueFirewallCommand({
    organizationId: change.organizationId,
    mitmVmId: box.id,
    action: "google.callback",
    payload: { changeId: change.id, state: input.state, ...(input.error ? { error: input.error } : {}) },
    // The authorization code is short-lived, single-use and worthless without the verifier the
    // firewall holds — but it still rides the encrypted part and is wiped when the firewall takes it.
    ...(input.code ? { secret: { code: input.code } } : {}),
    now,
  });
  return { ok: true, changeId: change.id, message: "Finishing the connection on your firewall…" };
}

/** Give one agent the account, or take it away. */
export async function runGrantGoogle(organizationId: string, actor: Actor, input: GrantGoogleInput, now: Date = new Date()): Promise<{ changeId: string | null }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const account = await theAccount(organizationId);
  if (!account) throw new ORPCError("NOT_FOUND", { message: "Connect a Google account first." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const agent = (await listAgents(organizationId)).find((a) => a.id === input.vmId);
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "That agent isn’t in this organization." });
  const already = await db.query.googleAssignment.findFirst({
    where: and(eq(googleAssignment.accountId, account.id), eq(googleAssignment.vmId, agent.id)),
  });
  // Nothing to do: the console already matched the firewall. `null` rather than an empty string —
  // the hook that follows a change would take `""` for an id and poll it for ever, which left the
  // card spinning with every button disabled.
  if (input.granted === !!already) return { changeId: null };

  const name = agent.displayName || agent.name;
  const kind: GoogleChangeKind = input.granted ? "grant" : "revoke";
  const summary = input.granted ? `Give ${name} the Google account` : `Take the Google account away from ${name}`;
  const changeId = await insertChange(organizationId, actor, { kind, summary, accountId: account.id, vmId: agent.id }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    "google.propose",
    { changeId, kind: input.granted ? "grant_agent" : "revoke_agent", agents: [agentRef(agent)] },
    undefined,
    actor,
    summary,
    now,
  );
  return { changeId };
}

/**
 * Narrow what the account covers. Only narrowing: widening needs Google's consent again, because the
 * scopes are baked into the refresh token, and the firewall refuses it with that sentence.
 */
export async function runSetGoogleServices(
  organizationId: string,
  actor: Actor,
  input: SetGoogleServicesInput,
  now: Date = new Date(),
): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const account = await theAccount(organizationId);
  if (!account) throw new ORPCError("NOT_FOUND", { message: "Connect a Google account first." });
  const added = input.services.filter((s) => !account.services.includes(s));
  if (added.length) {
    throw new ORPCError("BAD_REQUEST", {
      message: `Google has to be asked again before the agents can use ${added.map((s) => googleServiceName(s)).join(", ")}. Reconnect the account with those services ticked.`,
    });
  }
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const summary = `Change what the Google account covers to ${input.services.map((s) => googleServiceName(s)).join(", ")}`;
  const changeId = await insertChange(
    organizationId,
    actor,
    { kind: "set_services", summary, accountId: account.id, services: input.services as GoogleServiceName[] },
    now,
  );
  await queueProposal(organizationId, box.id, changeId, "google.propose", { changeId, kind: "set_services", services: input.services, agents: [] }, undefined, actor, summary, now);
  return { changeId };
}

/** Take the account off the firewall and off every agent. */
export async function runForgetGoogle(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const account = await theAccount(organizationId);
  if (!account) throw new ORPCError("NOT_FOUND", { message: "This organization has no Google account." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const summary = "Disconnect the Google account and take it off every agent";
  const changeId = await insertChange(organizationId, actor, { kind: "forget", summary, accountId: account.id }, now);
  await queueProposal(organizationId, box.id, changeId, "google.propose", { changeId, kind: "forget_account", agents: [] }, undefined, actor, summary, now);
  return { changeId };
}

// ---- confirm / cancel ----

export async function runConfirmGoogleChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.googleChange.findFirst({ where: and(eq(googleChange.id, changeId), eq(googleChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (change.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t waiting for a code." });
  if (change.expiresAt && change.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(change, now);
    throw new ORPCError("BAD_REQUEST", { message: "The code expired. Start the change again." });
  }
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "google.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "The firewall is still checking the previous code." });
  }
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "google.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

export async function runCancelGoogleChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.googleChange.findFirst({ where: and(eq(googleChange.id, changeId), eq(googleChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (!OPEN_STATUSES.includes(change.status)) return { ok: true };
  await db.update(googleChange).set({ status: "cancelled" }).where(eq(googleChange.id, changeId));
  await settleRowsAfter(change, "cancelled", null);
  const box = await findOrgMitmBox(organizationId);
  if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "google.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  await emit({ type: "google.cancelled", organizationId, actorUserId: actor.userId, payload: { changeId, kind: change.kind, summary: change.summary } });
  return { ok: true };
}

// ---- boxes coming up, and going away ----

/**
 * Ask the firewall to re-apply this agent's Google state. Queued when an agent box reports ready, so
 * a re-provisioned box — which comes up with no `gog.env` — gets its placeholder back without anyone
 * touching the console.
 */
export async function queueGooglePush(agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "organizationId">): Promise<void> {
  const account = await theAccount(agent.organizationId);
  if (!account) return;
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box?.googleSeenAt) return;
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: box.id,
    action: "google.push",
    payload: { vmId: agent.id, name: agent.name, hostname: agentHostname(agent) },
  });
}

/**
 * The same push, asked for from the console (T-64).
 *
 * `queueGooglePush` only ever runs on an agent's first `/ready`, so a box that was rebooted, or
 * whose push failed once, has no placeholder and no way back: the only thing that would give it one
 * was revoking the grant and granting it again, which costs two confirmation codes for a decision
 * nobody is changing.
 *
 * **Queued with no code, deliberately.** It gives the agent nothing it was not already granted — the
 * grant itself was confirmed, and this re-applies that state and no other. A code here would be a
 * code for "do what you already agreed to", which teaches people to type codes without reading
 * them. Same reasoning as `queueGoogleForget`. It is still owner/admin, and still refused for an
 * agent that is not granted, so it cannot be used to hand the account to a box that never had it.
 */
export async function runRepushGoogleAgent(
  organizationId: string,
  actor: Actor,
  input: { vmId: string },
  now: Date = new Date(),
): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const account = await theAccount(organizationId);
  if (!account) throw new ORPCError("NOT_FOUND", { message: "Connect a Google account first." });
  if (account.state !== "active") throw new ORPCError("BAD_REQUEST", { message: "This Google account isn’t connected yet." });
  const box = await requireFirewall(organizationId, now);

  const agent = (await listAgents(organizationId)).find((a) => a.id === input.vmId);
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "That agent isn’t in this organization." });
  const granted = await db.query.googleAssignment.findFirst({
    where: and(eq(googleAssignment.accountId, account.id), eq(googleAssignment.vmId, agent.id)),
  });
  // Without this the button would be a way to give an agent the account with no code at all.
  if (!granted) throw new ORPCError("BAD_REQUEST", { message: "This agent hasn’t been given the Google account." });

  // One at a time per box. The firewall takes one command per beat, so clicking Retry four times
  // would otherwise queue four identical pushes and the agent's row would sit busy through all of
  // them for no extra effect.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "google.push" && c.payload.vmId === agent.id)) {
    throw new ORPCError("CONFLICT", { message: "Your firewall is already pushing this agent’s Google account." });
  }

  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "google.push",
    payload: { vmId: agent.id, name: agent.name, hostname: agentHostname(agent) },
    requestedByUserId: actor.userId,
    now,
  });
  // No `googleChange` row: this is not a change, and the history is for things that changed what
  // the account covers or who holds it. The event is so Activity still shows who asked.
  await emit({
    type: "google.repushed",
    organizationId,
    actorUserId: actor.userId,
    payload: { vmId: agent.id, name: agent.displayName || agent.name },
  });
  return { ok: true };
}

/**
 * An agent was deleted: have the firewall drop it. Queued with no code — it takes nothing away from
 * anybody, and a proxy still carrying a credential for a box that no longer exists is the worse
 * outcome. Same reasoning as `queueWebSearchForget`.
 */
export async function queueGoogleForget(agent: Pick<VmRow, "id" | "organizationId">): Promise<void> {
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box?.googleSeenAt) return;
  await queueFirewallCommand({ organizationId: agent.organizationId, mitmVmId: box.id, action: "google.forget", payload: { vmId: agent.id } });
}

// ---- results from the firewall ----

type Outcome = "applied" | "failed" | "cancelled" | "expired";

/**
 * The rows after a change settles. `data` is the firewall's result data; `payload` the proposal that
 * carried it, because a `google.confirm` command's own payload holds only the change id and the
 * services a connect asked for live on the propose.
 */
async function settleRowsAfter(change: ChangeRow, outcome: Outcome, data: Record<string, unknown> | null, payload: Record<string, unknown> | null = null): Promise<void> {
  const organizationId = change.organizationId;
  if (outcome !== "applied") {
    // Nothing was applied, so nothing about the account changes — except a connect that never
    // landed, which must not leave a half-set-up row behind.
    if (change.kind === "connect") {
      await db.update(googleAccount).set({ state: "removed" }).where(and(eq(googleAccount.organizationId, organizationId), eq(googleAccount.state, "pending")));
    }
    return;
  }

  if (change.kind === "connect" || change.kind === "reconnect") {
    const accountLabel = typeof data?.accountLabel === "string" ? data.accountLabel : null;
    const scopes = Array.isArray(data?.scopes) ? (data!.scopes as string[]) : [];
    const services = (Array.isArray(data?.services) ? (data!.services as GoogleServiceName[]) : (change.services ?? [])) as GoogleServiceName[];
    const id = change.accountId ?? cuid();
    // The firewall is the authority on the address and the scopes: it read them off Google's own
    // answer. Everything else is what the change asked for.
    await db
      .insert(googleAccount)
      .values({
        id,
        organizationId,
        accountLabel,
        services,
        scopes,
        gmailScope: change.gmailScope ?? "read-send",
        driveScope: change.driveScope ?? "readonly",
        audience: change.audience ?? "external_testing",
        clientId: change.clientId,
        projectId: change.projectId,
        state: "active",
        lastError: null,
      })
      .onConflictDoUpdate({
        target: [googleAccount.organizationId],
        set: {
          accountLabel,
          services,
          scopes,
          gmailScope: change.gmailScope ?? "read-send",
          driveScope: change.driveScope ?? "readonly",
          audience: change.audience ?? "external_testing",
          clientId: change.clientId,
          projectId: change.projectId,
          state: "active",
          lastError: null,
        },
      });
    const row = await db.query.googleAccount.findFirst({ where: eq(googleAccount.organizationId, organizationId), columns: { id: true } });
    // The firewall's own `granted` list, which is the only authority on who may spend the account.
    if (row) await recordGrants(organizationId, row.id, data);
    return;
  }

  if (change.kind === "forget") {
    const account = await db.query.googleAccount.findFirst({ where: eq(googleAccount.organizationId, organizationId), columns: { id: true } });
    if (account) {
      await db.delete(googleAssignment).where(eq(googleAssignment.accountId, account.id));
      await db.update(googleAccount).set({ state: "removed", lastError: null, accountLabel: null, scopes: [] }).where(eq(googleAccount.id, account.id));
    }
    return;
  }

  if (change.kind === "grant" || change.kind === "revoke") {
    if (!change.accountId || !change.vmId) return;
    if (change.kind === "grant") {
      await db.insert(googleAssignment).values({ id: cuid(), organizationId, accountId: change.accountId, vmId: change.vmId }).onConflictDoNothing();
      await recordAgentState(organizationId, change.vmId, { hasPlaceholder: true, lastError: null });
    } else {
      await db.delete(googleAssignment).where(and(eq(googleAssignment.accountId, change.accountId), eq(googleAssignment.vmId, change.vmId)));
      await recordAgentState(organizationId, change.vmId, { hasPlaceholder: false, lastError: null });
    }
    return;
  }

  if (change.kind === "set_services" && change.accountId && change.services) {
    await db.update(googleAccount).set({ services: change.services }).where(eq(googleAccount.id, change.accountId));
  }
  void payload;
}

/**
 * Make the assignment rows match the firewall's own `granted` list exactly.
 *
 * **`granted` and `applied` are different questions.** `applied` is the set of boxes the push
 * reached, and it includes revoked agents — they are pushed `placeholder: null` precisely so their
 * box clears the string. Reading `applied` as the grant list meant a reconnect inserted an
 * assignment for every agent the firewall had ever pushed to, so the console showed an agent as
 * able to use the account while the firewall would refuse it. The console contradicting enforcement
 * is the worst failure this feature has, so the list comes from the firewall's store and the rows
 * here are replaced to match it, removals included.
 *
 * Every vmId is checked against this organization's own agents first: a box deleted while the
 * firewall still held it would otherwise be inserted against a foreign key, which would throw inside
 * the heartbeat and cost the whole beat.
 *
 * A firewall too old to send `granted` sends nothing, and then nothing here changes — better a stale
 * row than one invented from the wrong list.
 */
async function recordGrants(organizationId: string, accountId: string, data: Record<string, unknown> | null): Promise<void> {
  const granted = Array.isArray(data?.granted) ? (data!.granted as string[]) : null;
  const failed = Array.isArray(data?.failed) ? (data!.failed as Array<{ vmId: string; error: string }>) : [];
  const failedBy = new Map(failed.map((f) => [f.vmId, f.error]));

  if (granted) {
    const live = await db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), inArray(vm.id, granted.length ? granted : ["-"])),
      columns: { id: true },
    });
    const keep = new Set(live.map((r) => r.id));
    for (const vmId of keep) {
      await db.insert(googleAssignment).values({ id: cuid(), organizationId, accountId, vmId }).onConflictDoNothing();
    }
    // Anything this organization has a row for that the firewall does not grant.
    const rows = await db.query.googleAssignment.findMany({ where: eq(googleAssignment.accountId, accountId), columns: { id: true, vmId: true } });
    for (const row of rows) {
      if (!keep.has(row.vmId)) await db.delete(googleAssignment).where(eq(googleAssignment.id, row.id));
    }
  }

  // What each box reported back, granted or not: a failed push means the box has not caught up,
  // which is a different thing from it not being granted.
  const named = [...new Set([...(granted ?? []), ...failedBy.keys()])];
  if (!named.length) return;
  const liveNamed = await db.query.vm.findMany({ where: and(eq(vm.organizationId, organizationId), inArray(vm.id, named)), columns: { id: true } });
  for (const { id: vmId } of liveNamed) {
    const error = failedBy.get(vmId) ?? null;
    await recordAgentState(organizationId, vmId, { hasPlaceholder: !error && (granted ?? []).includes(vmId), lastError: error });
  }
}

/** A `google.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onGoogleCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  if (row.action === "google.forget") return; // nothing to settle: the agent row is already gone

  if (row.action === "google.push") {
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : null;
    if (!vmId) return;
    const failed = Array.isArray(data.failed) ? (data.failed as Array<{ vmId: string; error: string }>) : [];
    const error = result?.ok && failed.length === 0 ? null : (failed[0]?.error ?? result?.message ?? "not applied");
    const live = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, box.organizationId), eq(vm.id, vmId)), columns: { id: true } });
    if (!live) return;
    await recordAgentState(box.organizationId, vmId, { hasPlaceholder: data.granted === true && !error, lastError: error });
    return;
  }

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.googleChange.findFirst({ where: eq(googleChange.id, changeId) });
  if (!change || !OPEN_STATUSES.includes(change.status)) return;

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof googleChange.$inferInsert> = { summary };
  let outcome: Outcome | null = null;
  switch (status) {
    case "awaiting_authorization": {
      // The firewall built the URL and generated the `state` that goes with the verifier it is
      // holding. Read the state out of the URL: it is what routes Google's callback back to this row,
      // and taking it from the URL rather than inventing one keeps the two impossible to disagree.
      const url = typeof data.authorizeUrl === "string" ? data.authorizeUrl : null;
      set.status = "awaiting_authorization";
      set.authorizeUrl = url;
      set.expiresAt = typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
      try {
        set.oauthState = url ? new URL(url).searchParams.get("state") : null;
      } catch {
        set.oauthState = null;
      }
      if (!set.oauthState) {
        // Without a state nothing can route the callback, so this connection is already dead. Say so
        // now rather than leaving somebody at a Google screen that leads nowhere.
        set.status = "failed";
        set.error = "Your firewall didn’t return a usable sign-in link. Try again.";
        outcome = "failed";
      }
      break;
    }
    case "applied": {
      set.status = "applied";
      set.tofu = data.tofu === true;
      // Applied by the firewall, but an agent box may still have refused the push: the history line
      // is the only place that says so.
      const perAgent = Array.isArray(data.failed) ? (data.failed as Array<{ error: string }>).map((f) => f.error) : [];
      set.error = perAgent.length ? perAgent.join("; ") : null;
      outcome = "applied";
      break;
    }
    case "awaiting_code":
      set.status = "awaiting_code";
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
      set.expiresAt = typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      break;
    case "invalid_code": {
      const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      set.attemptsLeft = left;
      if (left <= 0) {
        set.status = "failed";
        set.error = "Too many wrong codes. Start the change again.";
        outcome = "failed";
      }
      break;
    }
    case "expired":
      set.status = "expired";
      set.error = result?.message || "The code expired";
      outcome = "expired";
      break;
    case "cancelled":
      set.status = "cancelled";
      outcome = "cancelled";
      break;
    default:
      set.status = "failed";
      set.error = result?.message || "The firewall couldn’t apply this change";
      outcome = "failed";
  }
  await db.update(googleChange).set(set).where(eq(googleChange.id, change.id));
  if (!outcome) return;

  const settled = { ...change, ...set } as ChangeRow;
  // The proposal, for what a connect asked for: a `google.confirm` or `google.callback` command's own
  // payload holds only the change id.
  const proposal =
    row.action === "google.propose" || !change.commandId
      ? row
      : await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, change.commandId), columns: { payload: true } });
  await settleRowsAfter(settled, outcome, data, proposal?.payload ?? row.payload);
  if (outcome === "applied" || outcome === "failed") {
    await emit({
      type: outcome === "applied" ? "google.applied" : "google.failed",
      organizationId: box.organizationId,
      actorUserId: change.requestedByUserId,
      payload: {
        changeId: change.id,
        kind: change.kind,
        summary,
        sentVia: set.sentVia ?? change.sentVia,
        tofu: set.tofu ?? false,
        error: set.error ?? null,
        accountLabel: typeof data.accountLabel === "string" ? data.accountLabel : null,
      },
    });
  }
}

/**
 * A mint that failed for good, reported outside any command (`google.token:<accountId>`).
 *
 * It arrives in the heartbeat's `results` with a `command_id` that matches no `firewall_command` row,
 * so it has to be handled **before** `settleFirewallResult` — which is what `included.no-credit:` and
 * `backup.restored:` already do. An earlier version of this looked for it on `row.action` after
 * settling, where it could never match: `action` is always a real command name, and a result with no
 * row is dropped. The visible cost was that a revoked grant left the card saying the agents could
 * still use the account, which is exactly the contradiction this feature must not have.
 */
export async function onGoogleTokenReport(box: VmRow, result: { message?: string }): Promise<void> {
  await db
    .update(googleAccount)
    .set({ state: "failed", lastError: result.message || "Google refused the connection. Connect the account again." })
    .where(eq(googleAccount.organizationId, box.organizationId));
}

/** Whether this firewall's software knows the `google.*` commands (`features` on its heartbeat). */
export function googleFeatureStamp(beat: { features?: string[] }, now: Date): { googleSeenAt: Date } | null {
  return beat.features?.includes("google_account") ? { googleSeenAt: now } : null;
}

/** Whether this account's connection will be killed by Google in seven days. Used by the console. */
export function googleConnectionExpires(account: Pick<AccountRow, "audience">): boolean {
  return audienceExpires(account.audience);
}
