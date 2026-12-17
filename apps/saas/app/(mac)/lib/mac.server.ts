import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { agentDeviceChange, type DeviceChangeKind, type DeviceChangeStatus } from "@/lib/db/schema/mac-devices";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { getVmDevices, type VmDevicesResponse } from "@/app/(vm)/lib/vm-command";
import type { BoxRead, BoxReadOptions } from "@/app/(vm)/lib/box-read";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import {
  DEVICE_CHANGE_STUCK_MS,
  deviceKind,
  macConnectSettings,
  prettyPlatform,
  type DeviceChangeView,
  type MacAppView,
  type PairedDeviceView,
  type PendingDeviceView,
} from "./mac.schema";

/**
 * The Mac app section, control-plane side (`apps/saas/docs/features/mac-app.md`).
 *
 * Two halves that meet in the middle. The **read** goes straight to the box: OpenClaw's gateway owns
 * the device list and nothing here caches it, so what the console shows is what the gateway would
 * answer. The **writes** go the long way round — through the organisation's firewall, which mints a
 * confirmation code, sends it over one of the agent's own channels and only then tells the box to
 * approve. Approving a device makes it an operator of the agent, which is the same order of access
 * as a shell, so it is held to the same rule a Tailscale join is.
 *
 * The same shape as `(tailscale)/lib/tailscale.server.ts` — one box per change, one code, the
 * firewall's summary wins — and deliberately so: four copies of this dance already exist and a
 * fifth that behaves the same is easier to reason about than a premature abstraction over all five.
 */

type ChangeRow = typeof agentDeviceChange.$inferSelect;
type VmRow = typeof vm.$inferSelect;
type AgentRow = VmRow & { config?: { metadata: unknown } | null };

export type Actor = { userId: string; memberRole: string };

export const OPEN_STATUSES: DeviceChangeStatus[] = ["queued", "awaiting_code"];

function agentLabel(row: AgentRow): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageAgentDevices");
}

function canView(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "viewAgentDevices");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to change which devices can control this agent." });
  }
}

/**
 * The provisional summary, replaced by the firewall's own once it answers. Mirrored in
 * `rust/bins/mitm-agent/src/core/devices.rs` `summarize` — the firewall writes the line the person
 * reads on their phone, so the two must say the same thing.
 */
export function summarizeDeviceChange(kind: DeviceChangeKind, agentName: string, targetLabel: string | null): string {
  const what = targetLabel ?? "an unnamed device";
  switch (kind) {
    case "approve":
      return `Let ${what} control ${agentName}`;
    case "reject":
      return `Refuse ${what} access to ${agentName}`;
    case "remove":
      return `Cut ${what} off from ${agentName}`;
  }
}

export function changeView(row: ChangeRow, now: Date): DeviceChangeView {
  return {
    id: row.id,
    vmId: row.vmId,
    kind: row.kind,
    targetId: row.targetId,
    targetLabel: row.targetLabel,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > DEVICE_CHANGE_STUCK_MS,
  };
}

/** Measured from the command, not the change, so a change that sat in the console is not stale. */
async function staleCommandError(row: ChangeRow, now: Date): Promise<string | null> {
  const command = row.commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  return command?.sentAt ? "Your firewall took this but never reported back. Try again." : "Your firewall never picked this up. Try again.";
}

/**
 * Tell the firewall to drop a proposal it is still holding. Best effort and fire-and-forget: the
 * change is over here either way and the firewall's own code expires on its own. It matters less
 * than it does for Tailscale — what the firewall holds here is a device id, not an auth key — but a
 * pending proposal left in place would make the owner's next change on the same box collide with it.
 */
async function dropPendingOnFirewall(row: ChangeRow, now: Date): Promise<void> {
  const box = await findOrgMitmBox(row.organizationId);
  if (!box) return;
  await queueFirewallCommand({
    organizationId: row.organizationId,
    mitmVmId: box.id,
    action: "devices.cancel",
    payload: { changeId: row.id, vmId: row.vmId },
    requestedByUserId: row.requestedByUserId,
    now,
  }).catch(() => undefined);
}

/** Read-driven expiry, no cron: a code that ran out or a command nobody took. */
export async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  let hadCode = false;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) {
    error = "The code expired";
    hadCode = true;
  } else if (row.status === "queued") error = await staleCommandError(row, now);
  if (!error) return row;
  const [claimed] = await db
    .update(agentDeviceChange)
    .set({ status: "expired", error })
    .where(and(eq(agentDeviceChange.id, row.id), eq(agentDeviceChange.status, row.status)))
    .returning({ id: agentDeviceChange.id });
  // Only the caller whose UPDATE actually moved the row asks; two concurrent reads must not queue
  // the same cancel twice.
  if (claimed && hadCode) await dropPendingOnFirewall(row, now);
  return { ...row, status: "expired", error };
}

/** The change still in flight for this box, if any. Per box: two agents can be dealt with at once. */
export async function openChange(vmId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.agentDeviceChange.findMany({
    where: and(eq(agentDeviceChange.vmId, vmId), inArray(agentDeviceChange.status, OPEN_STATUSES)),
    orderBy: [desc(agentDeviceChange.createdAt)],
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
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet, and it has to confirm this change. Try again once it’s up." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take this right now." });
  }
  return box;
}

/**
 * `mode` decides what a box that is not an agent is. On a **read** it is a 404, because that is what
 * every other loader on the agent settings page says about the same id and the page renders them
 * together. On a **write** it is the explicit refusal: a firewall box runs no OpenClaw gateway, so
 * it has no devices to pair with in the first place.
 */
async function loadAgent(organizationId: string, vmId: string, mode: "read" | "write"): Promise<AgentRow> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (row.role !== "openclaw") {
    if (mode === "read") throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
    throw new ORPCError("BAD_REQUEST", { message: "Firewall boxes run no assistant, so nothing can pair with them." });
  }
  return row;
}

/**
 * Why the buttons are off, in the owner's words. An unsecured box is the one refusal about the box
 * itself: there is no firewall behind it, so nothing can carry the confirmation this change needs.
 */
function blockedReason(agent: AgentRow): string | null {
  if (!agent.secured) return "This agent was created without a firewall, so there is nothing to confirm a device with. The Mac app is only offered on secured agents.";
  if (agent.status !== "running") return "Start the agent first. Its own gateway is what holds the list of devices.";
  return null;
}

function iso(ms: number | null): string | null {
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function nameOf(d: { displayName: string | null; label?: string | null; clientId: string | null }): string {
  return d.label?.trim() || d.displayName?.trim() || d.clientId?.trim() || "An unnamed device";
}

export function pendingView(d: VmDevicesResponse["pending"][number]): PendingDeviceView {
  return {
    requestId: d.requestId,
    deviceId: d.deviceId,
    name: nameOf(d),
    platform: prettyPlatform(d.platform, d.deviceFamily),
    kind: deviceKind({ clientMode: d.clientMode, clientId: d.clientId, role: d.role, browserOrigin: null }),
    scopes: d.scopes,
    at: iso(d.at),
  };
}

export function pairedView(d: VmDevicesResponse["paired"][number]): PairedDeviceView {
  const kind = deviceKind(d);
  return {
    deviceId: d.deviceId,
    name: nameOf(d),
    platform: prettyPlatform(d.platform, d.deviceFamily),
    kind,
    scopes: d.scopes,
    connected: d.connected,
    approvedAt: iso(d.approvedAt),
    lastSeenAt: iso(d.lastSeenAt),
    // The console's own Open sessions. They pair themselves on every Open and a removal only signs
    // one browser out, which is not what a button next to "Cut off" looks like it does — and the
    // next Open would put the device straight back.
    removeBlocked:
      kind === "browser"
        ? "This is a browser that opened the agent from the console. It pairs itself again on the next Open, so removing it only signs that tab out."
        : null,
  };
}

/**
 * Most interesting first, newest first inside each group.
 *
 * Operators lead: one of those is a person driving the agent. A client we could not identify comes
 * next, because "something unrecognised can reach this agent" is worth a look. Nodes are below both
 * (a machine lending a capability is ordinary), and the console's own browsers are last, since they
 * arrive on every Open and nobody needs to act on them.
 */
function byInterest<T extends { kind: PendingDeviceView["kind"]; at?: string | null; approvedAt?: string | null }>(a: T, b: T): number {
  const rank = { operator: 0, other: 1, node: 2, browser: 3 } as const;
  if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
  const at = (x: T) => x.at ?? x.approvedAt ?? "";
  return at(b).localeCompare(at(a));
}

// ---- reads ----

/**
 * The section's data. The box is asked directly for its device list when it is running: the gateway
 * owns that list and a copy here would be wrong exactly when it matters. A box that cannot be
 * reached reports `listError` rather than an empty list, because "nothing is paired" and "we could
 * not ask" are different answers and only one of them is safe to act on.
 */
export async function runGetAgentMacApp(
  organizationId: string,
  vmId: string,
  memberRole: string,
  now: Date = new Date(),
  { readBox = true }: BoxReadOptions = {},
): Promise<MacAppView> {
  const [agent, tailscaleRow] = await Promise.all([
    loadAgent(organizationId, vmId, "read"),
    db.query.agentTailscale.findFirst({ where: and(eq(agentTailscale.vmId, vmId), eq(agentTailscale.organizationId, organizationId)) }),
  ]);

  const view: MacAppView = {
    vmId,
    agentName: agentLabel(agent),
    canManage: canManage(memberRole),
    canView: canView(memberRole),
    // Only a box that is actually on the tailnet gets settings: the app's SSH target is the node's
    // MagicDNS name, and there is nothing honest to print before it has one.
    connect: tailscaleRow?.state === "joined" ? macConnectSettings(tailscaleRow.tailnetName) : null,
    pending: [],
    paired: [],
    listError: null,
    blocked: blockedReason(agent),
    change: null,
    recent: [],
    boxRead: "unreachable",
  };

  const askable = agent.status === "running" && canView(memberRole);
  if (askable && !readBox) view.boxRead = "deferred";
  else if (askable) {
    try {
      const live = await getVmDevices(agent);
      view.boxRead = "ok";
      view.pending = live.pending.map(pendingView).sort(byInterest);
      view.paired = live.paired.map(pairedView).sort(byInterest);
      view.listError = live.error;
    } catch {
      // Unreachable, mid-restart, or an agent built before this route existed. `listError` stays
      // null and `boxRead` says `unreachable`: the section shows "could not ask", not "none".
    }
  }

  const [pending, history] = await Promise.all([
    openChange(vmId, now),
    db.query.agentDeviceChange.findMany({ where: eq(agentDeviceChange.vmId, vmId), orderBy: [desc(agentDeviceChange.createdAt)], limit: 5 }),
  ]);
  // Through `expireIfDue` as well: `openChange` only looks at the newest open one, so an older
  // change nobody ever picked up would sit in the history reading "queued" for good.
  const recent = await Promise.all(history.map((r) => (r.id === pending?.id ? r : expireIfDue(r, now))));
  view.change = pending ? changeView(pending, now) : null;
  view.recent = recent.map((r) => changeView(r, now));
  return view;
}

export async function runGetDeviceChange(organizationId: string, changeId: string, now: Date = new Date()): Promise<DeviceChangeView> {
  const row = await db.query.agentDeviceChange.findFirst({
    where: and(eq(agentDeviceChange.id, changeId), eq(agentDeviceChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  return changeView(await expireIfDue(row, now), now);
}

// ---- writes ----

async function startChange(
  organizationId: string,
  actor: Actor,
  agent: AgentRow,
  kind: DeviceChangeKind,
  targetId: string,
  targetLabel: string | null,
  now: Date,
): Promise<{ changeId: string }> {
  const box = await requireFirewall(organizationId, now);
  const name = agentLabel(agent);
  const summary = summarizeDeviceChange(kind, name, targetLabel);
  // The row is claimed under a lock on the agent, so two callers arriving together cannot both get
  // one. A claim whose command then fails to queue expires on the next read, like any other.
  const id = await claimChange(organizationId, actor, agent, kind, targetId, targetLabel, summary, now);
  // Nothing rides the encrypted half: a device id is not a secret, and the thing being confirmed is
  // the decision, not a credential.
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "devices.propose",
    payload: { changeId: id, kind, targetId, targetLabel, agent: { vmId: agent.id, name, hostname: agentHostname(agent) } },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(agentDeviceChange).set({ commandId: command.id }).where(eq(agentDeviceChange.id, id));
  await emit({ type: "device.proposed", organizationId, actorUserId: actor.userId, payload: { changeId: id, vmId: agent.id, kind, summary, targetLabel } });
  return { changeId: id };
}

/**
 * The label to put in the change row, read from the box now rather than taken from the client.
 *
 * It matters that this is not a parameter. The label is what the firewall writes into the message
 * the owner reads before typing a code, so a console that could choose it could ask for "Marco's
 * MacBook" and have the firewall approve something else. Asking the box means the name in the
 * message is the name the gateway has for the device that is actually waiting.
 *
 * A box that will not answer gets `null`, and the summary says "an unnamed device" — vaguer than we
 * would like, and still honest, which is the trade the other direction does not offer.
 */
async function labelFor(agent: AgentRow, kind: DeviceChangeKind, targetId: string): Promise<string | null> {
  try {
    const live = await getVmDevices(agent);
    if (kind === "remove") {
      const paired = live.paired.find((d) => d.deviceId === targetId);
      return paired ? pairedView(paired).name : null;
    }
    const request = live.pending.find((d) => d.requestId === targetId);
    return request ? pendingView(request).name : null;
  } catch {
    return null;
  }
}

/**
 * One change per box, held under a row lock rather than by looking first.
 *
 * The check and the insert have to be one step. The firewall keeps a single pending proposal per
 * `devices:<vmId>` scope, so two approves that both pass the check leave the second overwriting the
 * first: the code already sent can then never verify, and the orphaned row sits open until it
 * expires. Two clicks on Approve, or two open tabs, are enough to do it — and what is being handed
 * out here is operator control of the agent, so it is worth the lock. `select … for update` on the
 * agent's own row serialises them; the loser gets the same CONFLICT a sequential caller would.
 */
async function claimChange(
  organizationId: string,
  actor: Actor,
  agent: AgentRow,
  kind: DeviceChangeKind,
  targetId: string,
  targetLabel: string | null,
  summary: string,
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select id from ${vm} where ${vm.id} = ${agent.id} for update`);
    const open = await tx.query.agentDeviceChange.findMany({
      where: and(eq(agentDeviceChange.vmId, agent.id), inArray(agentDeviceChange.status, OPEN_STATUSES)),
      columns: { id: true },
    });
    if (open.length > 0) {
      throw new ORPCError("CONFLICT", { message: "This agent already has a device change in progress. Finish or cancel it first." });
    }
    // Inside the lock, not after it: the row is what the next caller's check will see, so inserting
    // it once the lock is gone would let both of them through.
    await tx.insert(agentDeviceChange).values({
      id,
      organizationId,
      vmId: agent.id,
      kind,
      targetId,
      targetLabel,
      summary,
      status: "queued",
      requestedByUserId: actor.userId,
      createdAt: now,
    });
  });
  return id;
}

async function beginWrite(organizationId: string, actor: Actor, vmId: string, kind: DeviceChangeKind, targetId: string, now: Date): Promise<{ changeId: string }> {
  requireManage(actor);
  const agent = await loadAgent(organizationId, vmId, "write");
  const blocked = blockedReason(agent);
  if (blocked) throw new ORPCError("BAD_REQUEST", { message: blocked });
  // First the read-driven expiry, so a change nobody ever confirmed does not block the next one for
  // good; then the lock, which is what actually decides between two callers arriving together.
  if (await openChange(agent.id, now)) {
    throw new ORPCError("CONFLICT", { message: "This agent already has a device change in progress. Finish or cancel it first." });
  }
  return startChange(organizationId, actor, agent, kind, targetId, await labelFor(agent, kind, targetId), now);
}

export async function runApproveDevice(organizationId: string, actor: Actor, vmId: string, requestId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  return beginWrite(organizationId, actor, vmId, "approve", requestId, now);
}

export async function runRejectDevice(organizationId: string, actor: Actor, vmId: string, requestId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  return beginWrite(organizationId, actor, vmId, "reject", requestId, now);
}

export async function runRemoveDevice(organizationId: string, actor: Actor, vmId: string, deviceId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  return beginWrite(organizationId, actor, vmId, "remove", deviceId, now);
}

export async function runConfirmDeviceChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.agentDeviceChange.findFirst({ where: and(eq(agentDeviceChange.id, changeId), eq(agentDeviceChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);
  // The firewall is the one checking the code; a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "devices.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "devices.confirm",
    payload: { changeId, vmId: live.vmId },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelDeviceChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.agentDeviceChange.findFirst({ where: and(eq(agentDeviceChange.id, changeId), eq(agentDeviceChange.organizationId, organizationId)) });
  if (!row) return { ok: true };
  if (!OPEN_STATUSES.includes(row.status)) return { ok: true };
  await db.update(agentDeviceChange).set({ status: "cancelled" }).where(eq(agentDeviceChange.id, changeId));
  await dropPendingOnFirewall(row, now);
  await emit({
    type: "device.cancelled",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId, vmId: row.vmId, kind: row.kind, summary: row.summary, targetLabel: row.targetLabel },
  });
  return { ok: true };
}

// ---- the firewall reporting back ----

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A `devices.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onDevicesCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = (row.result ?? {}) as { ok?: boolean; status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command payload, not the result: a handler that threw reports no data at all, and
  // reading the id from there would leave the change hanging.
  const changeId = str(row.payload.changeId);
  if (!changeId) return;
  const change = await db.query.agentDeviceChange.findFirst({ where: eq(agentDeviceChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;

  // Cancelled or expired here while the firewall was already applying it. There is no state row of
  // ours to repair — the box's own list is the truth and the next poll reads it — but the change did
  // happen, so it is still recorded on the Activity page rather than disappearing.
  if (!OPEN_STATUSES.includes(change.status)) {
    if (result.status === "applied") {
      await emit({
        type: "device.applied",
        organizationId: box.organizationId,
        actorUserId: change.requestedByUserId,
        payload: {
          changeId: change.id,
          vmId: change.vmId,
          kind: change.kind,
          summary: change.summary,
          targetLabel: change.targetLabel,
          sentVia: change.sentVia,
          tofu: data.tofu === true,
          error: null,
          late: true,
        },
      });
    }
    return;
  }

  const summary = str(data.summary) ?? change.summary;
  const set: Partial<typeof agentDeviceChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | null = null;

  switch (result.status) {
    case "applied":
      set.status = "applied";
      set.tofu = data.tofu === true;
      set.error = null;
      outcome = "applied";
      break;
    case "awaiting_code":
      set.status = "awaiting_code";
      set.sentVia = str(data.sentVia);
      set.expiresAt = str(data.expiresAt) ? new Date(String(data.expiresAt)) : null;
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
      set.error = "The code expired";
      outcome = "expired";
      break;
    case "cancelled":
      set.status = "cancelled";
      outcome = "cancelled";
      break;
    default:
      set.status = "failed";
      set.error = result.message || "Your firewall couldn’t apply this change";
      outcome = "failed";
  }
  await db.update(agentDeviceChange).set(set).where(eq(agentDeviceChange.id, change.id));

  if (outcome !== "applied" && outcome !== "failed") return;
  await emit({
    type: outcome === "applied" ? "device.applied" : "device.failed",
    organizationId: box.organizationId,
    actorUserId: change.requestedByUserId,
    payload: {
      changeId: change.id,
      vmId: change.vmId,
      kind: change.kind,
      summary,
      targetLabel: change.targetLabel,
      sentVia: set.sentVia ?? change.sentVia,
      tofu: set.tofu ?? false,
      error: set.error ?? null,
    },
  });
}
