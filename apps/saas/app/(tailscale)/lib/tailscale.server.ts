import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { agentTailscale, tailscaleChange, type AgentTailscaleState, type TailscaleChangeKind, type TailscaleChangeStatus } from "@/lib/db/schema/tailscale";
import { emit } from "@/lib/events";
import { consoleTailnetOrigin } from "@/lib/console-browser";
import { CONTAINER_SENT_VIA, containerCode } from "@controlclaw/console-ui/lib/container-code";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { getVmTailscaleStatus, type VmTailscaleStatusResponse } from "@/app/(vm)/lib/vm-command";
import type { BoxRead, BoxReadOptions } from "@/app/(vm)/lib/box-read";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { tailscaleBoxError } from "./tailscale-box-error";
import {
  TAILSCALE_CHANGE_STUCK_MS,
  sshCommandFor,
  type JoinTailscaleInput,
  type TailscaleChangeView,
  type TailscaleView,
} from "./tailscale.schema";

/**
 * Tailscale, control-plane side (`apps/saas/docs/features/tailscale.md`).
 *
 * The owner pastes an auth key; it goes straight into the encrypted half of one
 * `tailscale.propose` command and is never written to a column here. The firewall asks for a
 * confirmation code over the agent's own channel (trust-on-first-use while nobody is approved),
 * pushes the key to the box, and the box runs `tailscale up`. This file is only the bookkeeping
 * for that round trip and the rows the console reads.
 *
 * The same shape as `(agents)/lib/agent-update.server.ts` — one box per change, one code, the
 * firewall's summary wins — and deliberately so: three copies of this dance already exist and a
 * fourth that behaves the same is easier to reason about than a premature abstraction over all
 * four.
 */

type ChangeRow = typeof tailscaleChange.$inferSelect;
type StateRow = typeof agentTailscale.$inferSelect;
type VmRow = typeof vm.$inferSelect;
type AgentRow = VmRow & { config?: { metadata: unknown } | null };

export type Actor = { userId: string; memberRole: string };

export const OPEN_STATUSES: TailscaleChangeStatus[] = ["queued", "awaiting_code"];

function agentLabel(row: AgentRow): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageTailscale");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to change this agent’s network access." });
  }
}

/**
 * The provisional summary, replaced by the firewall's own once it answers. Mirrored in
 * `rust/bins/mitm-agent/src/core/tailscale.rs` `summarize` — the firewall writes the line the person
 * reads on their phone, so the two must say the same thing.
 */
export function summarizeChange(kind: TailscaleChangeKind, agentName: string, ssh: boolean): string {
  return kind === "join"
    ? `Put ${agentName} on your Tailscale network${ssh ? ", with Tailscale SSH" : ""}`
    : `Take ${agentName} off your Tailscale network`;
}

export function changeView(row: ChangeRow, now: Date): TailscaleChangeView {
  return {
    id: row.id,
    vmId: row.vmId,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > TAILSCALE_CHANGE_STUCK_MS,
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
 * change is over here either way, and the firewall's own code expires on its own after ten
 * minutes. It matters more here than for the other change families because what the firewall is
 * holding in memory is the owner's **auth key** — a standing credential until it is used — so the
 * expiry path asks for it to be forgotten rather than waiting out the TTL.
 */
async function dropPendingOnFirewall(row: ChangeRow, now: Date): Promise<void> {
  const box = await findOrgMitmBox(row.organizationId);
  if (!box) return;
  await queueFirewallCommand({
    organizationId: row.organizationId,
    mitmVmId: box.id,
    action: "tailscale.cancel",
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
    .update(tailscaleChange)
    .set({ status: "expired", error })
    .where(and(eq(tailscaleChange.id, row.id), eq(tailscaleChange.status, row.status)))
    .returning({ id: tailscaleChange.id });
  // A join that never landed must not leave the section saying "joining…" forever.
  await db.update(agentTailscale).set({ state: "off", lastError: error }).where(and(eq(agentTailscale.vmId, row.vmId), eq(agentTailscale.state, "pending")));
  // Only the caller whose UPDATE actually moved the row asks; two concurrent reads must not queue
  // the same cancel twice.
  if (claimed && hadCode) await dropPendingOnFirewall(row, now);
  return { ...row, status: "expired", error };
}

/** The change still in flight for this box, if any. Per box: two agents can join at once. */
export async function openChange(vmId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.tailscaleChange.findMany({
    where: and(eq(tailscaleChange.vmId, vmId), inArray(tailscaleChange.status, OPEN_STATUSES)),
    orderBy: [desc(tailscaleChange.createdAt)],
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
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet, and it sends your auth key to the box. Try again once it’s up." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take this right now." });
  }
  return box;
}

/**
 * `mode` decides what a box that is not an agent is. On a **read** it is a 404, because that is
 * what every other loader on the agent settings page says about the same id and the page renders
 * them together — a `BAD_REQUEST` from this one would turn that page into a 500. On a **write** it
 * is the explicit refusal: a firewall box is out of scope, it holds the organisation's keys and
 * its CA, and putting a shell on it would undo the one property the two-box split buys.
 */
async function loadAgent(organizationId: string, vmId: string, mode: "read" | "write"): Promise<AgentRow> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (row.role !== "openclaw") {
    if (mode === "read") throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
    throw new ORPCError("BAD_REQUEST", { message: "Firewall boxes can’t join a Tailscale network." });
  }
  return row;
}

/**
 * Why the Join button is off, in the owner's words. An unsecured box is the one refusal about the
 * box itself: there is no firewall behind it, so nothing can carry the auth key without the
 * control plane holding it — which is exactly what this feature exists not to do.
 */
function blockedReason(agent: AgentRow): string | null {
  if (!agent.secured) return "Tailscale needs a secured agent. This agent was created without a firewall, and the firewall is what sends your auth key to the box.";
  if (agent.status !== "running") return "Start the agent first: the box joins the network itself.";
  return null;
}

async function stateRow(organizationId: string, vmId: string): Promise<StateRow | null> {
  return (await db.query.agentTailscale.findFirst({ where: and(eq(agentTailscale.vmId, vmId), eq(agentTailscale.organizationId, organizationId)) })) ?? null;
}

async function upsertState(organizationId: string, vmId: string, set: Partial<typeof agentTailscale.$inferInsert>): Promise<void> {
  await db
    .insert(agentTailscale)
    .values({ id: cuid(), organizationId, vmId, state: "off", ssh: false, ...set })
    .onConflictDoUpdate({ target: agentTailscale.vmId, set });
}

// ---- reads ----

/**
 * What a live box answer is allowed to change about a row that says the agent is on a tailnet.
 *
 * Only two of the four answers are the box speaking for itself. `joined` is a confirmation, and a
 * plain `off` (tailscaled is up and says it is signed out) is the one way the box can tell us the
 * membership is gone — somebody removed the node in the Tailscale console, say. `starting` and
 * `unavailable` are "ask again later": tailscaled coming up after a reboot, a helper that is not
 * installed, an agent build without the routes. Treating those as `off` would wipe the name and
 * address of a box that is still on the network, and with them the only way to sign it out from
 * here (`runLeaveTailscale` refuses when the row says `off`).
 */
function liveUpdate(row: StateRow, live: VmTailscaleStatusResponse, now: Date): Partial<typeof agentTailscale.$inferInsert> | null {
  if (live.state === "joined") {
    return {
      state: "joined",
      // The box confirms SSH by advertising host keys, which it may not do for a moment after
      // `tailscale up --ssh`. So a live answer can RAISE this but never lower it: what the row
      // holds is what the join asked for, and the only way to change that is to leave and rejoin.
      ssh: row.ssh || live.ssh,
      tailnetName: live.name ?? row.tailnetName,
      tailnetIp: live.ip ?? row.tailnetIp,
      reportedAt: now,
      lastError: null,
    };
  }
  if (live.state === "off") {
    return { state: "off", ssh: false, tailnetName: null, tailnetIp: null, reportedAt: now, lastError: tailscaleBoxError(live.message) };
  }
  // `starting` / `unavailable`: record only that we asked, and why it is not an answer yet.
  return { reportedAt: now, lastError: tailscaleBoxError(live.message) ?? row.lastError };
}

/**
 * The section's data. The box is asked directly for its tailnet identity when it is running and
 * we believe it has joined — the same read `GET /llm/status` does, and the "next status" the
 * join promises. A box that cannot be reached keeps whatever it last reported.
 */
export async function runGetAgentTailscale(
  organizationId: string,
  vmId: string,
  memberRole: string,
  now: Date = new Date(),
  { readBox = true }: BoxReadOptions = {},
): Promise<TailscaleView> {
  // Neither needs the other's answer, and the box read below needs both.
  const [agent, stateBefore] = await Promise.all([loadAgent(organizationId, vmId, "read"), stateRow(organizationId, vmId)]);

  // A box only has a tailnet identity worth asking for once it has joined one.
  const joined = agent.status === "running" && stateBefore !== null && stateBefore.state !== "off";
  let row = stateBefore;
  let boxRead: BoxRead = joined && !readBox ? "deferred" : "unreachable";
  if (joined && readBox && stateBefore) {
    try {
      const set = liveUpdate(stateBefore, await getVmTailscaleStatus(agent), now);
      boxRead = "ok";
      if (set) {
        await db.update(agentTailscale).set(set).where(eq(agentTailscale.id, stateBefore.id));
        row = { ...stateBefore, ...set } as StateRow;
      }
    } catch {
      // Unreachable, mid-update, or an agent build without the routes: keep the last word.
    }
  }

  // After the live read, not beside it: both of these expire changes that are due, and expiring a
  // `pending` join writes `state = "off"` on the same row the read above may have just written
  // `joined` to. Reading them first would let the stale write land last and undo the box's own word.
  const [pending, history] = await Promise.all([
    openChange(vmId, now),
    db.query.tailscaleChange.findMany({
      where: eq(tailscaleChange.vmId, vmId),
      orderBy: [desc(tailscaleChange.createdAt)],
      limit: 5,
    }),
  ]);

  // Through `expireIfDue` as well: `openChange` only looks at the newest open one, so an older
  // change nobody ever picked up would sit in the history reading "queued" for good.
  const recent = await Promise.all(history.map((r) => (r.id === pending?.id ? r : expireIfDue(r, now))));

  const { remoteAccessFor } = await import("./remote-access.server");
  const remoteAccess = await remoteAccessFor(organizationId);

  return {
    ...(remoteAccess ? { remoteAccess } : {}),
    vmId,
    agentName: agentLabel(agent),
    canManage: canManage(memberRole),
    state: row?.state ?? "off",
    node:
      row && row.state !== "off"
        ? { name: row.tailnetName, ip: row.tailnetIp, ssh: row.ssh, at: row.reportedAt?.toISOString() ?? null }
        : null,
    lastError: row?.lastError ?? null,
    sshCommand: row?.state === "joined" ? sshCommandFor(row.tailnetName) : null,
    blocked: blockedReason(agent),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.map((r) => changeView(r, now)),
    boxRead,
  };
}

export async function runGetTailscaleChange(organizationId: string, changeId: string, now: Date = new Date()): Promise<TailscaleChangeView> {
  const row = await db.query.tailscaleChange.findFirst({
    where: and(eq(tailscaleChange.id, changeId), eq(tailscaleChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  return changeView(await expireIfDue(row, now), now);
}

// ---- writes ----

async function startChange(
  organizationId: string,
  actor: Actor,
  agent: AgentRow,
  kind: TailscaleChangeKind,
  ssh: boolean,
  secret: Record<string, unknown> | undefined,
  now: Date,
  serve?: { self: boolean },
): Promise<{ changeId: string }> {
  const box = await requireFirewall(organizationId, now);
  const name = agentLabel(agent);
  const summary = summarizeChange(kind, name, ssh);
  const id = cuid();
  await db.insert(tailscaleChange).values({ id, organizationId, vmId: agent.id, kind, summary, status: "queued", requestedByUserId: actor.userId, createdAt: now });

  // The payload names the box, the tailnet hostname to ask for and whether SSH is on. The key
  // itself travels in `secret`, which is stored as ciphertext and wiped at hand-out.
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "tailscale.propose",
    payload: {
      changeId: id,
      kind,
      ssh,
      agent: { vmId: agent.id, name, hostname: agentHostname(agent), tailnetHostname: agent.name },
      // Remote access (a self-hosted console): Tailscale Serve for the box's pages, and the firewall
      // joining itself. Only sent to a firewall that advertised `tailnet_serve`.
      // `consoleOrigin`: the console's own `ts.net` address, for the box's links back to it.
      ...(serve ? { serve: true, ...(serve.self ? { self: true } : {}), ...(consoleTailnetOrigin() ? { consoleOrigin: consoleTailnetOrigin() } : {}) } : {}),
    },
    secret,
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(tailscaleChange).set({ commandId: command.id }).where(eq(tailscaleChange.id, id));
  await emit({ type: "tailscale.proposed", organizationId, actorUserId: actor.userId, payload: { changeId: id, vmId: agent.id, kind, summary } });
  return { changeId: id };
}

/**
 * Hand an auth key to the firewall. The key is in the command's encrypted part and is wiped when
 * the firewall picks the command up; no row here, and no log line, ever holds it.
 */
export async function runJoinTailscale(organizationId: string, actor: Actor, input: JoinTailscaleInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const agent = await loadAgent(organizationId, input.vmId, "write");
  const blocked = blockedReason(agent);
  if (blocked) throw new ORPCError("BAD_REQUEST", { message: blocked });
  if (await openChange(agent.id, now)) {
    throw new ORPCError("CONFLICT", { message: "This agent already has a Tailscale change in progress. Finish or cancel it first." });
  }
  // The row goes to `pending` first so the section says "Joining…" even if the person reloads
  // before the command is queued — and is put back if queuing it fails, which it does whenever the
  // firewall is stopped or quiet. Without the rollback there is no change row to expire and no box
  // answer to correct it, so the spinner would never stop.
  const before = await stateRow(organizationId, agent.id);
  // `serve: false`: a join with a pasted key is the owner's own, and Remote access never takes it off.
  await upsertState(organizationId, agent.id, { state: "pending", ssh: input.ssh, serve: false, viaRemoteAccess: false, lastError: null });
  try {
    return await startChange(organizationId, actor, agent, "join", input.ssh, { authKey: input.authKey }, now);
  } catch (error) {
    await upsertState(organizationId, agent.id, { state: before?.state ?? "off", ssh: before?.ssh ?? false, lastError: before?.lastError ?? null });
    throw error;
  }
}

/**
 * Remote access on a self-hosted console (docs/features/tailscale.md, "Remote access to a console on
 * one machine"): an agent, or the organization's firewall, joins with a key the console minted, no
 * Tailscale SSH, and Tailscale Serve for its pages. The firewall serves its pages only: there is no
 * shell on it this way. The caller checked that Remote access is on and that the firewall can.
 */
export async function runJoinTailnetServe(organizationId: string, actor: Actor, vmId: string, mintKey: () => Promise<string>, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row || (row.role !== "openclaw" && row.role !== "mitm")) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  const self = row.role === "mitm";
  if (!self) {
    const blocked = blockedReason(row);
    if (blocked) throw new ORPCError("BAD_REQUEST", { message: blocked });
  }
  if (await openChange(row.id, now)) throw new ORPCError("CONFLICT", { message: "This box already has a Tailscale change in progress. Finish or cancel it first." });
  const before = await stateRow(organizationId, row.id);
  // On a tailnet already (joined by hand, maybe with SSH): never joined again over it.
  if (before?.state === "joined") throw new ORPCError("CONFLICT", { message: "This box is on a Tailscale network already. Take it off first to turn on Remote access for it." });
  // The key last, once every check passed: a refused join makes no machine key.
  const authKey = await mintKey();
  // Remote access's own join, which Turn off takes back. `serve` waits for the box's word.
  await upsertState(organizationId, row.id, { state: "pending", ssh: false, serve: false, viaRemoteAccess: true, lastError: null });
  try {
    return await startChange(organizationId, actor, row, "join", false, { authKey }, now, { self });
  } catch (error) {
    await upsertState(organizationId, row.id, { state: before?.state ?? "off", ssh: before?.ssh ?? false, serve: before?.serve ?? false, viaRemoteAccess: before?.viaRemoteAccess ?? false, lastError: before?.lastError ?? null });
    throw error;
  }
}

/** The tailnet rows of an organization's boxes that are on it (or joining), by box. */
export async function tailnetRowsOf(organizationId: string): Promise<StateRow[]> {
  return db.query.agentTailscale.findMany({ where: and(eq(agentTailscale.organizationId, organizationId), inArray(agentTailscale.state, ["joined", "pending"])) });
}

export async function runLeaveTailscale(organizationId: string, actor: Actor, vmId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const agent = await loadAgent(organizationId, vmId, "write");
  const row = await stateRow(organizationId, vmId);
  if (!row || row.state === "off") throw new ORPCError("BAD_REQUEST", { message: "This agent isn’t on a Tailscale network." });
  if (await openChange(vmId, now)) {
    throw new ORPCError("CONFLICT", { message: "This agent already has a Tailscale change in progress. Finish or cancel it first." });
  }
  // Leaving needs no key, so nothing rides the encrypted half.
  return startChange(organizationId, actor, agent, "leave", row.ssh, undefined, now);
}

/** The firewall off the tailnet (Remote access turned off): it joined itself, so it leaves itself. */
export async function runFirewallLeaveTailnet(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ changeId: string } | null> {
  requireManage(actor);
  const box = await findOrgMitmBox(organizationId);
  if (!box) return null;
  const row = await stateRow(organizationId, box.id);
  if (!row || row.state === "off" || (await openChange(box.id, now))) return null;
  return startChange(organizationId, actor, box, "leave", false, undefined, now, { self: true });
}

export async function runConfirmTailscaleChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.tailscaleChange.findFirst({ where: and(eq(tailscaleChange.id, changeId), eq(tailscaleChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);
  // The firewall is the one checking the code; a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "tailscale.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "tailscale.confirm",
    payload: { changeId, vmId: live.vmId },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelTailscaleChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.tailscaleChange.findFirst({ where: and(eq(tailscaleChange.id, changeId), eq(tailscaleChange.organizationId, organizationId)) });
  if (!row) return { ok: true };
  if (!OPEN_STATUSES.includes(row.status)) return { ok: true };
  await db.update(tailscaleChange).set({ status: "cancelled" }).where(eq(tailscaleChange.id, changeId));
  if (row.kind === "join") {
    await db.update(agentTailscale).set({ state: "off", lastError: null }).where(and(eq(agentTailscale.vmId, row.vmId), eq(agentTailscale.state, "pending")));
  }
  // The firewall drops its pending code — and, on a join, the auth key that came with it.
  await dropPendingOnFirewall(row, now);
  await emit({ type: "tailscale.cancelled", organizationId, actorUserId: actor.userId, payload: { changeId, vmId: row.vmId, kind: row.kind, summary: row.summary } });
  return { ok: true };
}

// ---- the firewall reporting back ----

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** The tailnet name and address the box reported back through the firewall. Never a key. */
function nodeOf(data: Record<string, unknown>): { name: string | null; ip: string | null } {
  const node = (data.node ?? {}) as Record<string, unknown>;
  return { name: str(node.name), ip: str(node.ip) };
}

/** What an applied join or leave means for the agent's row. */
async function recordApplied(organizationId: string, change: ChangeRow, data: Record<string, unknown>, now: Date): Promise<void> {
  const node = nodeOf(data);
  // A box Remote access joined has left: its machine goes from the owner's list too.
  if (change.kind === "leave") {
    const before = await stateRow(organizationId, change.vmId);
    if (before?.viaRemoteAccess && before.tailnetName) {
      const { forgetTailnetMachine } = await import("./remote-access.server");
      const box = await db.query.vm.findFirst({ where: eq(vm.id, change.vmId), columns: { role: true } });
      await forgetTailnetMachine(organizationId, before.tailnetName, box?.role === "mitm" ? "firewall" : "agent");
    }
  }
  await upsertState(organizationId, change.vmId, {
    state: change.kind === "join" ? "joined" : "off",
    ssh: change.kind === "join" ? data.ssh === true : false,
    // The box's word that Tailscale Serve answers for its pages (Remote access joins only).
    serve: change.kind === "join" ? data.serve === true : false,
    // Kept on a join (set when it started), cleared on a leave.
    ...(change.kind === "leave" ? { viaRemoteAccess: false } : {}),
    tailnetName: change.kind === "join" ? node.name : null,
    tailnetIp: change.kind === "join" ? node.ip : null,
    reportedAt: now,
    joinedAt: change.kind === "join" ? now : null,
    lastError: null,
  });
}

/** A `tailscale.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onTailscaleCommandResult(box: VmRow, row: FirewallCommandRow, now: Date = new Date()): Promise<void> {
  const result = (row.result ?? {}) as { ok?: boolean; status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command payload, not the result: a handler that threw reports no data at all, and
  // reading the id from there would leave the change hanging.
  const changeId = str(row.payload.changeId);
  if (!changeId) return;
  const change = await db.query.tailscaleChange.findFirst({ where: eq(tailscaleChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;

  // Cancelled or expired here while the firewall was already applying it. The change row stays as
  // it is — the person did say to drop it — but the BOX is on a network now, and a row that says
  // otherwise is the one state from which the console can never take it off again. So an `applied`
  // result is always written to the agent's row, whether or not its change was still open.
  if (!OPEN_STATUSES.includes(change.status)) {
    if (result.status === "applied") {
      await recordApplied(box.organizationId, change, data, now);
      await emit({
        type: change.kind === "join" ? "tailscale.joined" : "tailscale.left",
        organizationId: box.organizationId,
        actorUserId: change.requestedByUserId,
        payload: { changeId: change.id, vmId: change.vmId, kind: change.kind, summary: change.summary, sentVia: change.sentVia, tofu: data.tofu === true, error: null, node: nodeOf(data), late: true },
      });
    }
    return;
  }

  const summary = str(data.summary) ?? change.summary;
  const set: Partial<typeof tailscaleChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | null = null;

  switch (result.status) {
    case "applied":
      set.status = "applied";
      set.tofu = data.tofu === true;
      set.error = null;
      outcome = "applied";
      break;
    case "awaiting_code": {
      set.status = "awaiting_code";
      // A firewall that is a container on this console's Docker answered its code instead of sending
      // it (lib/container-code.ts): confirmed here at once, as the person who asked, as webhooks do.
      // The section's dialog did it in the browser before; a join nobody watches (the firewall's own,
      // one at create) would wait for ever otherwise. The row keeps `container`, never the code.
      const noCode = containerCode(str(data.sentVia));
      set.sentVia = noCode ? CONTAINER_SENT_VIA : str(data.sentVia);
      set.expiresAt = str(data.expiresAt) ? new Date(String(data.expiresAt)) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      if (noCode) {
        await queueFirewallCommand({
          organizationId: box.organizationId,
          mitmVmId: box.id,
          action: "tailscale.confirm",
          payload: { changeId: change.id, vmId: change.vmId },
          secret: { code: noCode },
          requestedByUserId: change.requestedByUserId ?? null,
          now,
        });
      }
      break;
    }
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
      // An old box's raw sudo failure becomes "update the agent"; see tailscale-box-error.ts.
      set.error = tailscaleBoxError(result.message) || "Your firewall couldn’t apply this change";
      outcome = "failed";
  }
  await db.update(tailscaleChange).set(set).where(eq(tailscaleChange.id, change.id));

  if (outcome === "applied") {
    await recordApplied(box.organizationId, change, data, now);
  } else if (outcome === "failed" || outcome === "expired") {
    await db
      .update(agentTailscale)
      .set({ state: change.kind === "join" ? "failed" : "joined", lastError: set.error ?? null })
      .where(and(eq(agentTailscale.vmId, change.vmId), eq(agentTailscale.organizationId, box.organizationId)));
  }

  if (outcome !== "applied" && outcome !== "failed") return;
  await emit({
    type: outcome === "applied" ? (change.kind === "join" ? "tailscale.joined" : "tailscale.left") : "tailscale.failed",
    organizationId: box.organizationId,
    actorUserId: change.requestedByUserId,
    payload: {
      changeId: change.id,
      vmId: change.vmId,
      kind: change.kind,
      summary,
      sentVia: set.sentVia ?? change.sentVia,
      tofu: set.tofu ?? false,
      error: set.error ?? null,
      node: outcome === "applied" && change.kind === "join" ? nodeOf(data) : null,
    },
  });
}
