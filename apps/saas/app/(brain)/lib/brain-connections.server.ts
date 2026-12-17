import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { brain, brainChange, brainConnection, type BrainChangeStatus, type BrainScope } from "@/lib/db/schema/brain";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { BRAIN_CHANGE_STUCK_MS, type BrainAgentView, type BrainChangeView } from "./brain.schema";
import { dropWaitingClient, settleBrainClientChange } from "./brain-clients.server";

/**
 * Which agents may use the organization's brain (docs/plans/gbrain.md §5), control-plane side.
 *
 * Connecting is a firewall change behind a code, the same round trip as letting a Mac drive an agent
 * (`(mac)/lib/mac.server.ts`): a `brain_change` row, `gbrain.propose` to the firewall, which sends a
 * code over one of the agents' channels, and `gbrain.confirm` with the code. The firewall does the
 * rest on both boxes. Nothing here holds a token: the brain mints them and keeps them.
 *
 * Narrowing to read only and disconnecting need no code. A disconnect is recorded here at once; the
 * firewall takes the agent off the brain's gate, and its own reconcile finishes the job if the brain
 * was not reachable just then.
 */

type ChangeRow = typeof brainChange.$inferSelect;
type VmRow = typeof vm.$inferSelect;

export type Actor = { userId: string; memberRole: string };

export const OPEN_STATUSES: BrainChangeStatus[] = ["queued", "awaiting_code"];

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageAgents");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can change which agents use the brain." });
  }
}

/**
 * The provisional summary, replaced by the firewall's own once it answers. Mirrored in
 * `rust/bins/mitm-agent/src/core/gbrain.rs` `summarize`: the firewall writes the line the owner reads.
 */
export function summarizeBrainChange(kind: "connect" | "rescope", scope: BrainScope, agentName: string): string {
  if (kind === "rescope") {
    return scope === "read_write" ? `Let ${agentName} write to your organization’s brain as well as read it` : `Make ${agentName} read-only on your organization’s brain`;
  }
  return scope === "read_write"
    ? `Connect ${agentName} to your organization’s brain (read and write). It will see what your other agents saved`
    : `Let ${agentName} read your organization’s brain. It will see what your other agents saved`;
}

export function changeView(row: ChangeRow, now: Date): BrainChangeView {
  return {
    id: row.id,
    agentVmId: row.agentVmId,
    clientId: row.clientId,
    kind: row.kind,
    scope: row.scope,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > BRAIN_CHANGE_STUCK_MS,
  };
}

async function staleCommandError(row: ChangeRow, now: Date): Promise<string | null> {
  const command = row.commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  return command?.sentAt ? "Your firewall took this but never reported back. Try again." : "Your firewall never picked this up. Try again.";
}

/** Best effort: the firewall's own code expires anyway, but a proposal left there blocks the next one. */
async function dropPendingOnFirewall(row: ChangeRow, now: Date): Promise<void> {
  const box = await findOrgMitmBox(row.organizationId);
  if (!box) return;
  await queueFirewallCommand({
    organizationId: row.organizationId,
    mitmVmId: box.id,
    action: "gbrain.cancel",
    payload: row.kind.startsWith("client_") ? { changeId: row.id, clientId: row.clientId } : { changeId: row.id, agentVmId: row.agentVmId },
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
    .update(brainChange)
    .set({ status: "expired", error })
    .where(and(eq(brainChange.id, row.id), eq(brainChange.status, row.status)))
    .returning({ id: brainChange.id });
  if (claimed && hadCode) await dropPendingOnFirewall(row, now);
  if (claimed) await dropWaitingClient(row);
  return { ...row, status: "expired", error };
}

/** The change still in flight for this brain, if any. */
export async function openBrainChange(brainId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.brainChange.findMany({
    where: and(eq(brainChange.brainId, brainId), inArray(brainChange.status, OPEN_STATUSES)),
    orderBy: [desc(brainChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

function agentLabel(row: { name: string; config?: { metadata: unknown } | null }): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

/** The connected-agents card: every agent of the organization, and its connection if it has one. */
export async function brainAgentsView(organizationId: string, brainId: string): Promise<BrainAgentView[]> {
  const [agents, connections] = await Promise.all([
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
      columns: { id: true, name: true, status: true, secured: true, createdAt: true },
      with: { config: { columns: { metadata: true } } },
      orderBy: [vm.createdAt],
    }),
    db.query.brainConnection.findMany({ where: eq(brainConnection.brainId, brainId) }),
  ]);
  const byAgent = new Map(connections.map((c) => [c.agentVmId, c]));
  return agents.map((a) => {
    const c = byAgent.get(a.id);
    return {
      vmId: a.id,
      name: agentLabel(a),
      running: a.status === "running",
      secured: a.secured,
      connection: c ? { scope: c.scope, since: c.createdAt.toISOString(), autoCapture: c.autoCapture } : null,
    };
  });
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running. It is what connects agents to the brain, so it has to be up." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take this right now." });
  }
  return box;
}

async function requireBrain(organizationId: string) {
  const row = await db.query.brain.findFirst({ where: eq(brain.organizationId, organizationId) });
  const box = row?.vmId
    ? await db.query.vm.findFirst({ where: and(eq(vm.id, row.vmId), eq(vm.organizationId, organizationId), eq(vm.role, "gbrain")) })
    : null;
  if (!row || !box) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  return { row, box };
}

async function loadAgent(organizationId: string, vmId: string) {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row || row.status === "deleting") throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  return row;
}

/**
 * Connect an agent, or change how much it may do. Widening goes to the firewall for a code;
 * narrowing (read and write → read) is applied without one.
 */
export async function runConnectAgent(
  organizationId: string,
  actor: Actor,
  input: { agentVmId: string; scope: BrainScope },
  now: Date = new Date(),
): Promise<{ changeId: string | null }> {
  requireManage(actor);
  const { row: brainRow, box: brainBox } = await requireBrain(organizationId);
  if (brainBox.status !== "running") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain is still being set up. Connect agents once it is running." });
  }
  const agent = await loadAgent(organizationId, input.agentVmId);
  if (!agent.secured) {
    throw new ORPCError("BAD_REQUEST", { message: "This agent was created without a firewall, so nothing can confirm the connection. Only secured agents can use the brain." });
  }
  const current = await db.query.brainConnection.findFirst({
    where: and(eq(brainConnection.brainId, brainRow.id), eq(brainConnection.agentVmId, agent.id)),
  });
  // Only a new connection writes the agent's settings. Changing the scope of one it has is the
  // brain's business alone, so a stopped agent can still be made read-only.
  if (!current && agent.status !== "running") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "Start the agent first. Connecting it changes its settings, so it has to be running." });
  }
  // Already so: nothing to ask the firewall.
  if (current?.scope === input.scope) return { changeId: null };
  const firewall = await requireFirewall(organizationId, now);
  if (await openBrainChange(brainRow.id, now)) {
    throw new ORPCError("CONFLICT", { message: "Another brain connection is waiting. Finish or cancel it first." });
  }
  const kind = current ? "rescope" : "connect";
  const name = agentLabel(agent);
  const summary = summarizeBrainChange(kind, input.scope, name);

  // One open change per brain, claimed under a lock on the brain's row: the firewall holds one
  // pending proposal per agent, and two clicks must not leave a code that can never verify.
  const id = cuid();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select id from ${brain} where ${brain.id} = ${brainRow.id} for update`);
    const open = await tx.query.brainChange.findMany({
      where: and(eq(brainChange.brainId, brainRow.id), inArray(brainChange.status, OPEN_STATUSES)),
      columns: { id: true },
    });
    if (open.length > 0) throw new ORPCError("CONFLICT", { message: "Another brain connection is waiting. Finish or cancel it first." });
    await tx.insert(brainChange).values({
      id,
      organizationId,
      brainId: brainRow.id,
      agentVmId: agent.id,
      kind,
      scope: input.scope,
      summary,
      status: "queued",
      requestedByUserId: actor.userId,
      createdAt: now,
    });
  });
  // Ids only: the firewall looks both boxes up in its own identity map, so nothing here can point
  // the brain at an address that is not the agent's.
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: firewall.id,
    action: "gbrain.propose",
    payload: { changeId: id, agentVmId: agent.id, brainVmId: brainBox.id, scope: input.scope },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(brainChange).set({ commandId: command.id }).where(eq(brainChange.id, id));
  await emit({ type: "brain.connect.proposed", organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, changeId: id, brainId: brainRow.id, kind, scope: input.scope, summary } });
  return { changeId: id };
}

export async function runGetBrainChange(organizationId: string, changeId: string, now: Date = new Date()): Promise<BrainChangeView> {
  const row = await db.query.brainChange.findFirst({ where: and(eq(brainChange.id, changeId), eq(brainChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  return changeView(await expireIfDue(row, now), now);
}

export async function runConfirmBrainChange(organizationId: string, actor: Actor, input: { changeId: string; code: string }, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.brainChange.findFirst({ where: and(eq(brainChange.id, input.changeId), eq(brainChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (live.kind.startsWith("client_") && !live.clientId) throw new ORPCError("BAD_REQUEST", { message: "That app was removed, so there is nothing to confirm." });
  const action = live.clientId ? "gbrain.client.confirm" : "gbrain.confirm";
  if (open.some((c) => c.action === action && c.payload.changeId === input.changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action,
    payload: live.clientId ? { changeId: input.changeId, clientId: live.clientId } : { changeId: input.changeId, agentVmId: live.agentVmId },
    secret: { code: input.code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelBrainChange(organizationId: string, actor: Actor, input: { changeId: string }, now: Date = new Date()): Promise<{ ok: true }> {
  const row = await db.query.brainChange.findFirst({ where: and(eq(brainChange.id, input.changeId), eq(brainChange.organizationId, organizationId)) });
  // The person who asked for an app's sign-in may withdraw it.
  if (!(row?.clientId && row.requestedByUserId === actor.userId)) requireManage(actor);
  if (!row || !OPEN_STATUSES.includes(row.status)) return { ok: true };
  await db.update(brainChange).set({ status: "cancelled" }).where(eq(brainChange.id, row.id));
  await dropPendingOnFirewall(row, now);
  await dropWaitingClient(row);
  await emit({ type: "brain.connect.cancelled", organizationId, actorUserId: actor.userId, payload: { vmId: row.agentVmId, changeId: row.id, summary: row.summary } });
  return { ok: true };
}

/**
 * Queue the firewall's disconnect for one agent. No code: it only takes access away. Used by the
 * Brain page's switch and by an agent's deletion.
 */
export async function queueBrainDisconnect(agent: Pick<VmRow, "id" | "organizationId">, requestedByUserId: string | null, now: Date = new Date()): Promise<boolean> {
  const firewall = await findOrgMitmBox(agent.organizationId);
  if (!firewall) return false;
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: firewall.id,
    action: "gbrain.disconnect",
    payload: { agentVmId: agent.id },
    requestedByUserId,
    now,
  });
  return true;
}

export async function runDisconnectAgent(organizationId: string, actor: Actor, input: { agentVmId: string }, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const { row: brainRow } = await requireBrain(organizationId);
  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.agentVmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  const firewall = await findOrgMitmBox(organizationId);
  if (!firewall || firewall.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running. It is what disconnects agents from the brain, so it has to be up." });
  }
  await queueBrainDisconnect(agent, actor.userId, now);
  const removed = await db
    .delete(brainConnection)
    .where(and(eq(brainConnection.brainId, brainRow.id), eq(brainConnection.agentVmId, agent.id)))
    .returning({ id: brainConnection.id });
  if (removed.length > 0) {
    await emit({ type: "brain.disconnected", organizationId, actorUserId: actor.userId, payload: { vmId: agent.id, brainId: brainRow.id, name: agentLabel(agent) } });
  }
  return { ok: true };
}

/** An agent is being deleted: take it off the brain first. Best effort, like the other forgets. */
export async function queueBrainForget(agent: Pick<VmRow, "id" | "organizationId">): Promise<void> {
  const has = await db.query.brainConnection.findFirst({ where: eq(brainConnection.agentVmId, agent.id), columns: { id: true } });
  if (!has) return;
  await queueBrainDisconnect(agent, null);
}

// ---- the firewall reporting back ----

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A `gbrain.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onBrainCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = (row.result ?? {}) as { ok?: boolean; status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  if (row.action === "gbrain.disconnect" || row.action === "gbrain.client.disconnect") {
    if (result.ok === false) console.error("[brain] disconnect failed on the firewall", { vmId: row.payload.agentVmId, clientId: row.payload.clientId, message: result.message });
    return;
  }
  const changeId = str(row.payload.changeId);
  if (!changeId) return;
  const change = await db.query.brainChange.findFirst({ where: eq(brainChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;

  // Applied on the boxes, whatever this row says by now (cancelled or expired here meanwhile): the
  // connection exists, so it is recorded, or the page would show an agent as off that is on.
  if (change.kind.startsWith("client_")) await settleBrainClientChange(change, row, result.status, data);
  else if (result.status === "applied") {
    await recordConnection(change, str(data.agentPrivateIp));
    // "Save what it learns automatically" follows the new scope: on for Read and write (unless the
    // owner turned it off), off for Read only. Not awaited: this is the firewall's heartbeat, and an
    // agent can take seconds to answer. Best effort; the hourly brain job sends it again.
    const agentVmId = change.agentVmId;
    if (agentVmId) void import("./brain-settings.server")
      .then(({ syncAgentCapture }) => syncAgentCapture(change.organizationId, agentVmId))
      .catch((error) => console.error("[brain] capture switch not synced after a connection", { vmId: change.agentVmId, error }));
  }
  if (!OPEN_STATUSES.includes(change.status)) return;

  const summary = str(data.summary) ?? change.summary;
  const set: Partial<typeof brainChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | null = null;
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
        set.error = "Too many wrong codes. Start again.";
        outcome = "failed";
      }
      break;
    }
    case "expired":
      set.status = "expired";
      set.error = "The code expired";
      break;
    case "cancelled":
      set.status = "cancelled";
      break;
    default:
      set.status = "failed";
      set.error = clientError(change, result.message) || "Your firewall couldn’t connect the agent";
      outcome = "failed";
  }
  await db.update(brainChange).set(set).where(eq(brainChange.id, change.id));
  if (set.status === "failed" || set.status === "expired" || set.status === "cancelled") await dropWaitingClient(change);
  if (!outcome) return;
  await emit({
    type: outcome === "applied" ? "brain.connected" : "brain.connect.failed",
    organizationId: box.organizationId,
    actorUserId: change.requestedByUserId,
    payload: { vmId: change.agentVmId, changeId: change.id, brainId: change.brainId, scope: change.scope, summary, sentVia: set.sentVia ?? change.sentVia, tofu: set.tofu ?? false, error: set.error ?? null },
  });
}

/** An app's change that failed: a firewall too old for apps says so in words a person can act on. */
function clientError(change: ChangeRow, message: string | undefined): string | undefined {
  if (!change.clientId || !message) return message;
  if (/unknown (command|action)|not (supported|registered)/i.test(message)) return "Update your firewall first: its software is too old to approve outside apps.";
  return message;
}

async function recordConnection(change: ChangeRow, agentPrivateIp: string | null): Promise<void> {
  if (!change.agentVmId) return;
  // The brain may have been deleted meanwhile (its row cascades the change away first, but a late
  // result can still arrive): nothing to record against.
  const brainRow = await db.query.brain.findFirst({ where: eq(brain.id, change.brainId), columns: { id: true } });
  if (!brainRow) return;
  await db
    .insert(brainConnection)
    .values({
      id: cuid(),
      organizationId: change.organizationId,
      brainId: change.brainId,
      agentVmId: change.agentVmId,
      scope: change.scope,
      agentPrivateIp,
      createdByUserId: change.requestedByUserId,
    })
    .onConflictDoUpdate({
      target: [brainConnection.brainId, brainConnection.agentVmId],
      set: { scope: change.scope, agentPrivateIp, updatedAt: new Date() },
    });
}
