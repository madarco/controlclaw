import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, isNotNull, lt, or } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { sshGrant, SSH_OPEN_STATUSES, type SshGrantStatus } from "@/lib/db/schema/ssh";
import { user } from "@/lib/db/schema/auth";
import { emit } from "@/lib/events";
import { encryptSecret } from "@/lib/secrets-crypto";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { closeSshPort, openSshPort } from "@/app/(vm)/lib/hetzner";
import {
  findOrgMitmBox,
  listOpenCommands,
  queueFirewallCommand,
  type FirewallCommandRow,
  type FirewallResultInput,
} from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import {
  SSH_CHANGE_STUCK_MS,
  SSH_DEFAULT_HOURS,
  SSH_MAX_HOURS,
  SSH_WINDOW_HOURS,
  sshHoursText,
  type SshAccessView,
  type SshGrantView,
} from "./ssh.schema";

/**
 * Rescue shell access, control-plane side (`docs/features/shell-access.md`).
 *
 * The same round trip as a firewall update — propose, code, confirm — pointed at the one thing
 * the product previously could not do at all: put a person on the machine. The pieces that differ
 * are the ones worth reading:
 *
 *   - **No trust-on-first-use, ever.** An organisation with nobody approved on any channel cannot
 *     grant this. The firewall enforces that (`rust/bins/mitm-agent/src/core/ssh.rs`); this file only
 *     explains it. `update.ts` takes the other position for agent updates, and the difference is
 *     deliberate: an org that could never patch its agents is stuck, an org that can never be
 *     asked simply does not get rescued this way.
 *   - **The key arrives once, in a command result, and is sealed before it is written.**
 *     `splitSshSecret` takes it out of the result in `firewall.rpc.ts` BEFORE
 *     `settleFirewallResult` writes that result to `firewall_command.result`. Nothing else in
 *     this file may put it in an event, a log line or a view.
 *   - **Expiry is checked on every read as well as by the sweep.** The box ends the session on
 *     its own timer whatever we do; deleting our copy of the key is our half, and a control plane
 *     that has not run its cron for a day must not still be holding one.
 *
 * Bookkeeping is a table of its own (`ssh_grant`) rather than `agent_update_change` reused: the
 * grant outlives the consent round trip by up to three days and carries a sealed secret, and
 * bolting both onto the update table would have made every update row nullable-secret too.
 */

type GrantRow = typeof sshGrant.$inferSelect;
type VmRow = typeof vm.$inferSelect;

export type Actor = { userId: string; memberRole: string };

function requireManage(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageShellAccess")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to grant shell access." });
  }
}

function requireView(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "viewShellAccess")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to see shell access." });
  }
}

/** The human name of a box, which for an agent lives in its config relation rather than a column. */
type BoxRow = VmRow & { config?: { metadata: unknown } | null };
export function boxLabel(row: BoxRow): string {
  if (row.role === "mitm") return "your firewall";
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

export function grantView(row: GrantRow, now: Date, requestedBy: string | null = null): SshGrantView {
  return {
    id: row.id,
    vmId: row.vmId,
    summary: row.summary,
    status: row.status,
    // Always false. This change has no first-use shortcut; the field exists so the console's
    // consent component is the same one channels and updates use.
    tofu: false,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.codeExpiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > SSH_CHANGE_STUCK_MS,
    note: row.note,
    windowHours: row.windowHours,
    sshUser: row.sshUser,
    host: row.host,
    sudo: row.sudo,
    fingerprint: row.fingerprint,
    openedAt: row.openedAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    closedAt: row.closedAt?.toISOString() ?? null,
    readCount: row.readCount,
    lastReadAt: row.lastReadAt?.toISOString() ?? null,
    requestedBy,
  };
}

/** Measured from the command, not the grant, so a grant that sat in the console is not stale. */
async function staleCommandError(row: GrantRow, now: Date): Promise<string | null> {
  const command = row.commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  return command?.sentAt ? "Your firewall took this but never reported back. Try again." : "Your firewall never picked this up. Try again.";
}

/**
 * Settle a grant that has run out, on read. Three kinds run out: a code nobody typed, a command
 * nobody took, and — the one that matters — an open session past its deadline, whose key we must
 * not still be holding. Called from every read path as well as from the Inngest sweep, so the key
 * is gone even on a deployment whose cron has not run.
 */
export async function expireIfDue(row: GrantRow, now: Date): Promise<GrantRow> {
  if (row.status === "open") {
    if (!row.endsAt || row.endsAt.getTime() > now.getTime()) return row;
    return endGrant(row, "expired", now);
  }
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.codeExpiresAt && row.codeExpiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "queued") error = await staleCommandError(row, now);
  if (!error) return row;
  await db.update(sshGrant).set({ status: "expired", error, closedAt: now }).where(eq(sshGrant.id, row.id));
  return { ...row, status: "expired", error, closedAt: now };
}

/**
 * Take a grant down: shut the port at the provider, forget the key, mark the row. The box has its
 * own timer and its own UFW rule, so this is our half and not the enforcement — which is why the
 * order is "forget the key, then tidy the provider" and a provider call that fails does not stop
 * the rest.
 *
 * `reason` is shown next to the grant afterwards, in the same place "The code expired" is. It is
 * set when the grant ended for a reason the customer would otherwise have to guess at — a reboot,
 * above all — and left alone when "closed" says everything there is to say.
 */
async function endGrant(
  row: GrantRow,
  status: Extract<SshGrantStatus, "closed" | "expired">,
  now: Date,
  reason?: string,
): Promise<GrantRow> {
  let firewallId = row.hetznerFirewallId;
  if (firewallId) {
    const box = await db.query.vm.findFirst({ where: eq(vm.id, row.vmId), columns: { hetznerServerId: true } });
    const gone = await closeSshPort({ firewallId, serverId: box?.hetznerServerId ?? null });
    // Keep the id when the provider refused, so the next sweep tries again rather than leaking
    // an open port-22 rule nobody knows about.
    if (gone) firewallId = null;
  }
  const set = {
    status,
    privateKey: null,
    privateKeyDeletedAt: row.privateKey ? now : row.privateKeyDeletedAt,
    closedAt: now,
    hetznerFirewallId: firewallId,
    error: reason ?? row.error,
  };
  await db.update(sshGrant).set(set).where(eq(sshGrant.id, row.id));
  await emit({
    type: status === "expired" ? "ssh.expired" : "ssh.closed",
    organizationId: row.organizationId,
    payload: { grantId: row.id, vmId: row.vmId, summary: row.summary, fingerprint: row.fingerprint, reason: reason ?? null },
  });
  return { ...row, ...set };
}

/**
 * Why a grant the box no longer holds ended. A reboot is what does this in practice — it is the
 * only thing that runs `cc-ssh-close-at-boot` — and saying so is the point: an operator who was
 * told they had until tomorrow needs to read why they cannot get in, not discover it at the
 * prompt.
 */
export const BOX_CLOSED_REASON =
  "The box restarted, which closes any shell session on it. Let support in again if they still need it.";

/**
 * What a box says about its own rescue session, reported on every `/ready` (T-63).
 *
 * The box is the authority here, and this is the half that was missing. `cc-ssh-close-at-boot`
 * ends a session on every boot — the key comes out of `authorized_keys`, UFW shuts 22, the state
 * file goes — because a window the customer agreed to must not be extended across a restart
 * nobody asked for. Nothing told the control plane, so a rebooted box showed its grant open in
 * the console, offering a "Get the key" button for a key that no longer opened anything, until
 * the window ran out on its own.
 *
 * Closing rather than restoring is the choice this makes, and it is the safer of the two. A
 * restore would have to put a door back up unattended, after the one event in a box's life that
 * nobody in the conversation ordered; it is also not really available, because the box keeps no
 * private key and the boot unit has already removed the public half, so "restore" would mean
 * minting a second key outside the consent round trip that bought the first.
 *
 * Only `open` grants are touched. A grant still waiting for its code is not something the box
 * knows about yet, and a box that has nothing open is not evidence against it. An absent `ssh`
 * key means a box too old to say, and changes nothing.
 *
 * And nothing opened after the reading was taken. The box's HTTP server is listening while its
 * bootstrap is still running, so the firewall can open a grant on it while a report saying
 * "nothing open" is in flight — which is exactly what the console tells the customer to do after a
 * reboot. Closing that one would delete the only copy of a key nobody can get back, while the box
 * kept the door open until its own timer fired. `at` is clamped to now, so a box whose clock runs
 * fast cannot talk its way past this.
 */
export async function reconcileBoxSshState(vmId: string, reported: unknown, now = new Date()): Promise<void> {
  if (reported === undefined) return;
  const box = reported as { open?: unknown; grantId?: unknown; at?: unknown } | null;
  const boxOpen = box?.open === true;
  const boxGrantId = typeof box?.grantId === "string" ? box.grantId : null;
  const stamped = typeof box?.at === "string" ? Date.parse(box.at) : NaN;
  const readAt = Number.isFinite(stamped) ? Math.min(stamped, now.getTime()) : null;

  const rows = await db.query.sshGrant.findMany({ where: and(eq(sshGrant.vmId, vmId), eq(sshGrant.status, "open")) });
  for (const row of rows) {
    // Past its deadline it is an expiry, not a reboot, and that has its own wording.
    const live = await expireIfDue(row, now);
    if (live.status !== "open") continue;
    if (boxOpen && boxGrantId === live.id) continue;
    if (readAt !== null && live.openedAt && live.openedAt.getTime() > readAt) continue;
    await endGrant(live, "closed", now, BOX_CLOSED_REASON);
  }
}

/** The grant still in flight or open for this box, if any. Scoped per box, like an update. */
export async function activeGrant(vmId: string, now: Date): Promise<GrantRow | null> {
  const rows = await db.query.sshGrant.findMany({
    where: and(eq(sshGrant.vmId, vmId), inArray(sshGrant.status, SSH_OPEN_STATUSES)),
    orderBy: [desc(sshGrant.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (SSH_OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", {
      message: "Your firewall isn’t running, and it has to send you the confirmation code. Try again once it’s up.",
    });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t ask you to confirm right now." });
  }
  return box;
}

async function findBox(organizationId: string, vmId: string): Promise<BoxRow> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such box." });
  return row;
}

/**
 * Why this box cannot be opened, or null. An unsecured dev box has no firewall behind it, so
 * there is nothing to ask for a code and nothing that could deliver one — and saying that is
 * better than offering a button whose whole point is the confirmation it cannot get.
 */
function unsupportedReason(box: BoxRow): string | null {
  if (!box.secured) {
    return "This is an unsecured development box. It has no firewall to send you a confirmation code, and shell access always needs one.";
  }
  if (box.provider === "adopted") return "Support access needs a box ControlClaw created. This one runs on a machine you run.";
  if (!box.hetznerServerId) return "This box has no server yet. Try again once it finishes setting up.";
  return null;
}

// ---- reads ----

export async function runGetSshAccess(organizationId: string, actor: Actor, vmId: string): Promise<SshAccessView> {
  requireView(actor);
  const now = new Date();
  const box = await findBox(organizationId, vmId);
  const active = await activeGrant(vmId, now);
  const recent = await db
    .select({ grant: sshGrant, requestedBy: user.email })
    .from(sshGrant)
    .leftJoin(user, eq(user.id, sshGrant.requestedByUserId))
    .where(eq(sshGrant.vmId, vmId))
    .orderBy(desc(sshGrant.createdAt))
    .limit(5);

  const unsupported = unsupportedReason(box);
  return {
    vmId,
    boxKind: box.role === "mitm" ? "firewall" : "agent",
    boxName: boxLabel(box),
    supported: unsupported === null,
    unsupportedReason: unsupported,
    canManage: hasPermission(actor.memberRole as MemberRole, "manageShellAccess"),
    active: active ? grantView(active, now) : null,
    recent: recent.map((r) => grantView(r.grant, now, r.requestedBy)),
    defaultHours: SSH_DEFAULT_HOURS,
    maxHours: SSH_MAX_HOURS,
    windowOptions: [...SSH_WINDOW_HOURS],
  };
}

export async function runGetSshGrant(organizationId: string, actor: Actor, grantId: string): Promise<SshGrantView> {
  requireView(actor);
  const now = new Date();
  const row = await db.query.sshGrant.findFirst({
    where: and(eq(sshGrant.id, grantId), eq(sshGrant.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That grant is gone." });
  return grantView(await expireIfDue(row, now), now);
}

// ---- writes ----

export async function runStartSupportAccess(
  organizationId: string,
  actor: Actor,
  input: { vmId: string; hours: number; note: string },
): Promise<{ grantId: string }> {
  requireManage(actor);
  const now = new Date();
  if (input.hours < 1 || input.hours > SSH_MAX_HOURS) {
    throw new ORPCError("BAD_REQUEST", { message: `A window has to be between 1 and ${SSH_MAX_HOURS} hours.` });
  }
  const box = await findBox(organizationId, input.vmId);
  const reason = unsupportedReason(box);
  if (reason) throw new ORPCError("BAD_REQUEST", { message: reason });
  if (await activeGrant(input.vmId, now)) {
    throw new ORPCError("CONFLICT", { message: "This box already has shell access open or waiting. Close or cancel it first." });
  }
  const firewall = await requireFirewall(organizationId, now);

  // The summary stored here is provisional: the firewall writes its own and it replaces this one
  // when the box answers. Ours exists only so the row reads sensibly before that.
  const summary = `Let ControlClaw support open a shell on ${boxLabel(box)} for ${sshHoursText(input.hours)}`;
  const id = cuid();
  await db.insert(sshGrant).values({
    id,
    organizationId,
    vmId: input.vmId,
    summary,
    status: "queued",
    note: input.note,
    windowHours: input.hours,
    requestedByUserId: actor.userId,
    createdAt: now,
  });

  // The payload names the box and a duration. No key, no user, no command — the box mints its
  // own key, and the account it installs it for is fixed in the Ansible role.
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: firewall.id,
    action: "ssh.propose",
    payload: {
      changeId: id,
      seconds: input.hours * 3600,
      // Absent for the firewall's own box: the firewall opens itself and has no hostname.
      ...(box.role === "mitm" ? {} : { agent: { vmId: box.id, name: boxLabel(box), hostname: agentHostname(box) } }),
    },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(sshGrant).set({ commandId: command.id }).where(eq(sshGrant.id, id));
  await emit({
    type: "ssh.proposed",
    organizationId,
    actorUserId: actor.userId,
    payload: { grantId: id, vmId: box.id, summary, windowHours: input.hours, note: input.note },
  });
  return { grantId: id };
}

export async function runConfirmSupportAccess(organizationId: string, actor: Actor, grantId: string, code: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const row = await db.query.sshGrant.findFirst({
    where: and(eq(sshGrant.id, grantId), eq(sshGrant.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That grant is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That grant isn’t waiting for a code." });
  const firewall = await requireFirewall(organizationId, now);

  // The firewall is the one checking the code; a second confirm would just burn an attempt.
  const open = await listOpenCommands(firewall.id, now);
  if (open.some((c) => c.action === "ssh.confirm" && c.payload.changeId === grantId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }

  const box = await db.query.vm.findFirst({ where: eq(vm.id, live.vmId), columns: { role: true } });
  await queueFirewallCommand({
    organizationId,
    mitmVmId: firewall.id,
    action: "ssh.confirm",
    // `vmId` picks the pending proposal's scope on the firewall. Absent means its own box, which
    // is exactly how the proposal was scoped.
    payload: { changeId: grantId, ...(box?.role === "mitm" ? {} : { vmId: live.vmId }) },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

/**
 * Close a grant now, or cancel one still waiting for a code. One entry point for both because it
 * is one button on the page: whatever state the grant is in, "Close now" has to end it.
 *
 * The control plane's half happens immediately and does not wait for the box: the port is shut at
 * the provider and our copy of the key is deleted before the firewall has even picked the command
 * up. A box that never gets the command has already lost its route in.
 */
export async function runCloseSupportAccess(organizationId: string, actor: Actor, grantId: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const row = await db.query.sshGrant.findFirst({
    where: and(eq(sshGrant.id, grantId), eq(sshGrant.organizationId, organizationId)),
  });
  if (!row) return { ok: true };
  if (!SSH_OPEN_STATUSES.includes(row.status)) return { ok: true };

  const box = await db.query.vm.findFirst({
    where: eq(vm.id, row.vmId),
    with: { config: { columns: { metadata: true } } },
  });
  if (row.status === "open") {
    await endGrant(row, "closed", now);
  } else {
    await db.update(sshGrant).set({ status: "cancelled", closedAt: now }).where(eq(sshGrant.id, grantId));
  }

  // Best effort: the firewall drops its pending code and the box takes the key out, but the grant
  // is over either way.
  const firewall = await findOrgMitmBox(organizationId);
  if (firewall && box) {
    await queueFirewallCommand({
      organizationId,
      mitmVmId: firewall.id,
      action: row.status === "open" ? "ssh.close" : "ssh.cancel",
      payload: {
        changeId: grantId,
        ...(box.role === "mitm" ? {} : { vmId: row.vmId, agent: { vmId: row.vmId, hostname: agentHostname(box) } }),
      },
      requestedByUserId: actor.userId,
      now,
    }).catch(() => undefined);
  }
  return { ok: true };
}

// ---- the firewall reporting back ----

/**
 * Take a rescue key out of a command result before anything persists it.
 *
 * Called on EVERY result in the heartbeat loop, not only on `ssh.*` ones, and that is the point:
 * `settleFirewallResult` writes `result` into `firewall_command.result` verbatim, so the only
 * safe place to do this is upstream of it. No other command family sends one; if one ever did,
 * this would catch that too.
 */
export function splitSshSecret(result: FirewallResultInput): { result: FirewallResultInput; privateKey: string | null } {
  const key = result.data?.privateKey;
  if (typeof key !== "string" || !key) return { result, privateKey: null };
  const data = { ...result.data };
  delete data.privateKey;
  return { result: { ...result, data }, privateKey: key };
}

export async function onSshCommandResult(box: VmRow, row: FirewallCommandRow, privateKey: string | null): Promise<void> {
  const result = (row.result ?? {}) as { status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command payload, not the result: a handler that threw reports no data at all, and
  // reading the id from there would drop the failure and leave the grant hanging.
  const grantId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!grantId) return;

  const grant = await db.query.sshGrant.findFirst({ where: eq(sshGrant.id, grantId) });
  if (!grant || grant.organizationId !== box.organizationId) return;
  const now = new Date();
  if (!SSH_OPEN_STATUSES.includes(grant.status)) {
    // Closed or cancelled while the confirm was in flight. Dropping the result here would be the
    // wrong kind of quiet: the BOX has a key installed and its own UFW open, and `ssh.cancel`
    // only drops a pending code on the firewall — it never reaches the box. So undo it. The key
    // in `result.data` is discarded either way; nothing seals a key for a grant that is over.
    if (result.status === "opened") await queueClose(grant, now);
    return;
  }

  const summary = typeof data.summary === "string" && data.summary ? data.summary : grant.summary;

  switch (result.status) {
    case "awaiting_code":
      await db
        .update(sshGrant)
        .set({
          status: "awaiting_code",
          summary,
          sentVia: typeof data.sentVia === "string" ? data.sentVia : null,
          codeExpiresAt: typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null,
          attemptsLeft: typeof data.attemptsLeft === "number" ? data.attemptsLeft : null,
        })
        .where(eq(sshGrant.id, grant.id));
      return;

    case "invalid_code": {
      const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      await db
        .update(sshGrant)
        .set(left <= 0 ? { attemptsLeft: 0, status: "failed", error: "Too many wrong codes. Start a new request." } : { attemptsLeft: left })
        .where(eq(sshGrant.id, grant.id));
      if (left <= 0) await failEvent(grant, "Too many wrong codes");
      return;
    }

    case "opened":
      await openGrant(grant, { ...data, summary }, privateKey, now);
      return;

    case "closed":
      // The box confirming a close we already recorded. Nothing to do but make sure the row says
      // so, for the case where the box closed itself and the control plane had not caught up.
      if (grant.status === "open") await endGrant(grant, "closed", now);
      return;

    case "expired":
      await db.update(sshGrant).set({ status: "expired", error: "The code expired" }).where(eq(sshGrant.id, grant.id));
      return;

    case "cancelled":
      await db.update(sshGrant).set({ status: "cancelled", closedAt: now }).where(eq(sshGrant.id, grant.id));
      return;

    default: {
      const error = result.message || "Your firewall couldn’t open shell access";
      await db.update(sshGrant).set({ status: "failed", summary, error }).where(eq(sshGrant.id, grant.id));
      await failEvent(grant, error);
    }
  }
}

async function failEvent(grant: GrantRow, error: string): Promise<void> {
  await emit({
    type: "ssh.failed",
    organizationId: grant.organizationId,
    actorUserId: grant.requestedByUserId,
    payload: { grantId: grant.id, vmId: grant.vmId, summary: grant.summary, error },
  });
}

/**
 * The box has a key installed and its port open. Seal our copy, record the session, and open the
 * port at the provider — which is the real gate, so it goes last: a window where UFW is open and
 * Hetzner is not lets nobody in, while the reverse would.
 */
async function openGrant(grant: GrantRow, data: Record<string, unknown>, privateKey: string | null, now: Date): Promise<void> {
  if (!privateKey) {
    const error = "Your firewall opened a session but sent no key, so there is no way in. Nothing was left open.";
    await db.update(sshGrant).set({ status: "failed", error }).where(eq(sshGrant.id, grant.id));
    await failEvent(grant, error);
    // Tell the box to undo it: a key it installed that nobody can use must not sit there.
    await queueClose(grant, now);
    return;
  }

  const box = await db.query.vm.findFirst({ where: eq(vm.id, grant.vmId) });
  const endsAt = typeof data.endsAt === "string" ? new Date(data.endsAt) : new Date(now.getTime() + grant.windowHours * 3600_000);
  const set: Partial<typeof sshGrant.$inferInsert> = {
    status: "open",
    summary: typeof data.summary === "string" ? data.summary : grant.summary,
    // `ccsupport`, not `controlclaw`, when a box does not say. The key only ever goes into
    // ccsupport's authorized_keys now, so the old fallback would hand the operator an `ssh` line
    // for an account with no key in it — and show the customer a different one on the same grant.
    sshUser: typeof data.user === "string" ? data.user : "ccsupport",
    // The box's own public address. Not `<name>.vm.controlclaw.com`, which resolves to the blind
    // proxy box and relays 443 and 80 only.
    host: box?.ipv4 ?? null,
    sudo: data.sudo === true,
    fingerprint: typeof data.fingerprint === "string" ? data.fingerprint : null,
    openedAt: now,
    endsAt,
    error: null,
    // Sealed here and only here. Everything else about this grant is ordinary data.
    privateKey: JSON.stringify(encryptSecret(privateKey)),
    privateKeyDeletedAt: null,
  };

  if (box?.hetznerServerId) {
    try {
      set.hetznerFirewallId = await openSshPort({ vmId: box.id, serverId: box.hetznerServerId });
    } catch (error) {
      // The box is holding a key it cannot be reached with. Say so rather than showing a session
      // that does not work, and have the box take the key out again.
      console.error("[ssh] could not open port 22 at the provider", { grantId: grant.id, error });
      await db
        .update(sshGrant)
        .set({ status: "failed", error: "Shell access couldn’t be opened at the provider’s firewall. Nothing was left open." })
        .where(eq(sshGrant.id, grant.id));
      await failEvent(grant, "the provider firewall refused");
      await queueClose(grant, now);
      return;
    }
  }

  await db.update(sshGrant).set(set).where(eq(sshGrant.id, grant.id));
  await emit({
    type: "ssh.opened",
    organizationId: grant.organizationId,
    actorUserId: grant.requestedByUserId,
    // The fingerprint, never the key: it is what a login record is matched against, and it is
    // public by nature.
    payload: {
      grantId: grant.id,
      vmId: grant.vmId,
      summary: set.summary,
      sentVia: typeof data.sentVia === "string" ? data.sentVia : grant.sentVia,
      fingerprint: set.fingerprint,
      endsAt: endsAt.toISOString(),
      sudo: set.sudo,
    },
  });
}

/** Ask the box to undo an open we could not finish. Best effort; the box's timer is the backstop. */
async function queueClose(grant: GrantRow, now: Date): Promise<void> {
  const firewall = await findOrgMitmBox(grant.organizationId);
  const box = await db.query.vm.findFirst({ where: eq(vm.id, grant.vmId), columns: { name: true, domainSuffix: true, transportName: true, role: true } });
  if (!firewall || !box) return;
  await queueFirewallCommand({
    organizationId: grant.organizationId,
    mitmVmId: firewall.id,
    action: "ssh.close",
    payload: {
      changeId: grant.id,
      ...(box.role === "mitm" ? {} : { vmId: grant.vmId, agent: { vmId: grant.vmId, hostname: agentHostname(box) } }),
    },
    now,
  }).catch(() => undefined);
}

// ---- the sweep ----

/**
 * Close every grant whose window has ended, and delete the key of any grant that somehow still
 * has one after its deadline. Exported so the e2e test can run a pass directly.
 *
 * The second half is the belt to the braces: `expireIfDue` already settles a grant on read, but a
 * grant nobody opens the page for would otherwise keep its sealed key until somebody did.
 */
export async function sweepExpiredSshGrants(now = new Date()): Promise<{ closed: number; keysDeleted: number; portsClosed: number }> {
  const due = await db.query.sshGrant.findMany({
    where: and(eq(sshGrant.status, "open"), lt(sshGrant.endsAt, now)),
    limit: 200,
  });
  let closed = 0;
  for (const row of due) {
    try {
      await endGrant(row, "expired", now);
      closed++;
    } catch (error) {
      console.error("[ssh] could not close an expired grant", { grantId: row.id, error });
    }
  }

  // Settled rows that still hold something they should not: a key, or a port-22 firewall whose
  // delete failed at the provider. Both need a SECOND pass over settled statuses, because
  // `endGrant` above marks the row over whether or not the provider cooperated — without this,
  // one transient Hetzner 5xx would leave inbound 22 open on a box with nothing left to retry it.
  const settled = [eq(sshGrant.status, "closed"), eq(sshGrant.status, "expired"), eq(sshGrant.status, "failed")] as const;
  const stragglers = await db
    .select({ id: sshGrant.id, vmId: sshGrant.vmId, privateKey: sshGrant.privateKey, hetznerFirewallId: sshGrant.hetznerFirewallId })
    .from(sshGrant)
    .where(and(or(isNotNull(sshGrant.privateKey), isNotNull(sshGrant.hetznerFirewallId))!, or(...settled)!))
    .limit(200);
  let keysDeleted = 0;
  let portsClosed = 0;
  for (const row of stragglers) {
    if (row.hetznerFirewallId) {
      const box = await db.query.vm.findFirst({ where: eq(vm.id, row.vmId), columns: { hetznerServerId: true } });
      if (await closeSshPort({ firewallId: row.hetznerFirewallId, serverId: box?.hetznerServerId ?? null })) {
        await db.update(sshGrant).set({ hetznerFirewallId: null }).where(eq(sshGrant.id, row.id));
        portsClosed++;
      }
    }
    if (row.privateKey) {
      await db.update(sshGrant).set({ privateKey: null, privateKeyDeletedAt: now }).where(eq(sshGrant.id, row.id));
      keysDeleted++;
    }
  }
  return { closed, keysDeleted, portsClosed };
}

/**
 * Delete the port-22 firewalls of every grant on a box that is about to be torn down.
 *
 * Called from `teardownAgentVm` before the `vm` row goes, because the grant rows cascade with it
 * and take the provider ids with them. The server is being deleted anyway, so detaching first is
 * pointless and the delete is retried by the caller's own loop rather than here.
 */
export async function releaseSshFirewallsFor(vmId: string): Promise<void> {
  const rows = await db
    .select({ id: sshGrant.id, hetznerFirewallId: sshGrant.hetznerFirewallId })
    .from(sshGrant)
    .where(and(eq(sshGrant.vmId, vmId), isNotNull(sshGrant.hetznerFirewallId)));
  for (const row of rows) {
    // Best effort, like the egress firewall next to it: a leftover rule on a server that no
    // longer exists is tidiness, not exposure.
    await closeSshPort({ firewallId: row.hetznerFirewallId!, serverId: null });
    await db.update(sshGrant).set({ hetznerFirewallId: null }).where(eq(sshGrant.id, row.id));
  }
}
