import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { teamChat, type TeamChatAgentStatus } from "@/lib/db/schema/mitm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { vm } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { changeView, expireIfDue, OPEN_STATUSES } from "@/app/(agents)/lib/agent-update.server";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "./firewall-commands.server";
import { FIREWALL_REACHABLE_MS, type TeamChatBeat } from "./firewall.schema";
import { buildTeamChatView, TEAM_CHAT_SUMMARY, type TeamChatView } from "./team-chat.schema";

/**
 * Team chat, control-plane side (docs/features/team-chat.md). ClickClack runs on the org's
 * firewall; this file keeps the `team_chat` row, queues the `teamchat.*` commands and settles their
 * results. Turning it on is a firewall change with a code, kept in `agent_update_change` with
 * purpose `team_chat`, the same table and helpers automatic updates use.
 */

export type Actor = { userId: string; memberRole: string };
export type OpenTeamChatActor = Actor & { email: string | null; name: string | null };

/** Separates this feature's advisory lock from the other per-org locks (auto-updates uses 136). */
const LOCK = 137;

function can(actor: Actor, permission: "manageFirewall" | "openTeamChat"): boolean {
  return hasPermission(actor.memberRole as MemberRole, permission);
}

function requireManage(actor: Actor): void {
  if (!can(actor, "manageFirewall")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can turn Team chat on or off." });
}

function requireOpen(actor: Actor): void {
  if (!can(actor, "openTeamChat")) throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to open Team chat." });
}

function agentLabel(row: { name: string; config?: { metadata: unknown } | null }): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

async function findChange(organizationId: string, changeId: string) {
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(eq(agentUpdateChange.id, changeId), eq(agentUpdateChange.organizationId, organizationId), eq(agentUpdateChange.purpose, "team_chat")),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That Team chat change is gone." });
  return expireIfDue(row, new Date());
}

async function openTeamChatChange(organizationId: string, now: Date) {
  const rows = await db.query.agentUpdateChange.findMany({
    where: and(eq(agentUpdateChange.organizationId, organizationId), eq(agentUpdateChange.purpose, "team_chat"), inArray(agentUpdateChange.status, OPEN_STATUSES)),
    orderBy: [desc(agentUpdateChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

/** The firewall, running and reporting, that can take a Team chat change. */
async function requireTeamChatFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet. Team chat runs on it." });
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently. Try again when it is back." });
  }
  if (box.access?.teamChat !== true) throw new ORPCError("BAD_REQUEST", { message: "Update your firewall to use Team chat." });
  return box;
}

// ---- reading ----

export async function getTeamChat(organizationId: string, actor: Actor, now: Date = new Date()): Promise<TeamChatView> {
  requireOpen(actor);
  const canManage = can(actor, "manageFirewall");
  const [row, box, agents, pending] = await Promise.all([
    db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, organizationId) }),
    findOrgMitmBox(organizationId),
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
      columns: { id: true, name: true },
      with: { config: { columns: { metadata: true } } },
    }),
    canManage ? openTeamChatChange(organizationId, now) : Promise.resolve(null),
  ]);
  return buildTeamChatView({
    row: row ?? null,
    firewall: box ? { access: box.access ?? null, lastSeenAt: box.lastSeenAt } : null,
    names: new Map(agents.map((a) => [a.id, agentLabel(a)])),
    canManage,
    pending: pending ? changeView(pending, now) : null,
    reachableMs: FIREWALL_REACHABLE_MS,
    now,
  });
}

export async function getTeamChatChange(organizationId: string, actor: Actor, changeId: string) {
  requireManage(actor);
  return changeView(await findChange(organizationId, changeId), new Date());
}

/** This agent's place in Team chat, for its Channels page. Null when the org has it off. */
export async function agentTeamChat(organizationId: string, vmId: string): Promise<{ status: TeamChatAgentStatus | null; error: string | null } | null> {
  const row = await db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, organizationId) });
  if (!row?.desired) return null;
  const agent = row.agents.find((a) => a.vmId === vmId);
  return { status: agent?.status ?? null, error: agent?.error ?? null };
}

// ---- changing ----

export async function enableTeamChat(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireTeamChatFirewall(organizationId, now);
  // Expire stale proposals before checking under the organization lock.
  await openTeamChatChange(organizationId, now);
  const changeId = cuid();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, ${LOCK}))`);
    const [row, open] = await Promise.all([
      tx.query.teamChat.findFirst({ where: eq(teamChat.organizationId, organizationId) }),
      tx.query.agentUpdateChange.findFirst({
        where: and(eq(agentUpdateChange.organizationId, organizationId), eq(agentUpdateChange.purpose, "team_chat"), inArray(agentUpdateChange.status, OPEN_STATUSES)),
      }),
    ]);
    if (row?.desired || open) throw new ORPCError("CONFLICT", { message: "Team chat is already on or waiting for a code." });
    await tx.insert(agentUpdateChange).values({
      id: changeId,
      organizationId,
      vmId: box.id,
      purpose: "team_chat",
      summary: TEAM_CHAT_SUMMARY,
      requestedByUserId: actor.userId,
    });
    await tx
      .insert(teamChat)
      .values({ organizationId, changeId })
      .onConflictDoUpdate({ target: teamChat.organizationId, set: { changeId } });
  });
  const command = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "teamchat.propose", payload: { changeId }, requestedByUserId: actor.userId });
  await db.update(agentUpdateChange).set({ commandId: command.id }).where(eq(agentUpdateChange.id, changeId));
  return { changeId };
}

export async function confirmTeamChat(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await findChange(organizationId, changeId);
  if (row.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  const box = await requireTeamChatFirewall(organizationId, now);
  if (row.vmId !== box.id) throw new ORPCError("BAD_REQUEST", { message: "The firewall has changed. Turn Team chat on again." });
  if ((await listOpenCommands(box.id, now)).some((c) => c.action === "teamchat.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked." });
  }
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "teamchat.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId });
  return { ok: true };
}

export async function cancelTeamChat(organizationId: string, actor: Actor, changeId: string): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await findChange(organizationId, changeId);
  if (OPEN_STATUSES.includes(row.status)) {
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.id, changeId));
    await db.update(teamChat).set({ changeId: null, pending: null }).where(and(eq(teamChat.organizationId, organizationId), eq(teamChat.changeId, changeId)));
    await queueFirewallCommand({ organizationId, mitmVmId: row.vmId, action: "teamchat.cancel", payload: { changeId }, requestedByUserId: actor.userId });
  }
  return { ok: true };
}

/** Turning it off only narrows, so it needs no code. The history stays on the firewall. */
export async function disableTeamChat(organizationId: string, actor: Actor): Promise<{ ok: true }> {
  requireManage(actor);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${organizationId}, ${LOCK}))`);
    await tx
      .insert(teamChat)
      .values({ organizationId, desired: false })
      .onConflictDoUpdate({ target: teamChat.organizationId, set: { desired: false, changeId: null, pending: null } });
    await tx
      .update(agentUpdateChange)
      .set({ status: "cancelled" })
      .where(and(eq(agentUpdateChange.organizationId, organizationId), eq(agentUpdateChange.purpose, "team_chat"), inArray(agentUpdateChange.status, OPEN_STATUSES)));
  });
  const box = await findOrgMitmBox(organizationId);
  if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "teamchat.disable", payload: {}, requestedByUserId: actor.userId });
  return { ok: true };
}

/** The link that signs this person in to Team chat on the firewall. */
export async function openTeamChat(organizationId: string, actor: OpenTeamChatActor, now: Date = new Date()): Promise<{ url: string }> {
  requireOpen(actor);
  const [row, box] = await Promise.all([db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, organizationId) }), findOrgMitmBox(organizationId)]);
  if (!box) throw new ORPCError("PRECONDITION_FAILED", { message: "Your organization has no firewall yet, so Team chat can’t be opened." });
  if (!row?.desired) throw new ORPCError("PRECONDITION_FAILED", { message: "Team chat is off. An owner or admin can turn it on on the Team chat page." });
  return openLink(box, { userId: actor.userId, email: actor.email, canWrite: can(actor, "manageFirewall"), name: actor.name }, "team-chat", now);
}

// ---- agents joining and leaving ----

/** Ask the firewall to connect a new agent now. Best effort: its own reconcile does it within a minute. */
export async function queueTeamChatPush(agent: { id: string; organizationId: string }): Promise<boolean> {
  return queueAgentCommand(agent, "teamchat.push");
}

/** An agent is being deleted: revoke its bot. Best effort, like the other forgets. */
export async function queueTeamChatForget(agent: { id: string; organizationId: string }): Promise<boolean> {
  return queueAgentCommand(agent, "teamchat.forget");
}

async function queueAgentCommand(agent: { id: string; organizationId: string }, action: "teamchat.push" | "teamchat.forget"): Promise<boolean> {
  const row = await db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, agent.organizationId), columns: { desired: true } });
  if (!row?.desired) return false;
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box || box.access?.teamChat !== true) return false;
  await queueFirewallCommand({ organizationId: agent.organizationId, mitmVmId: box.id, action, payload: { vmId: agent.id } });
  return true;
}

// ---- the firewall reporting back ----

/**
 * The `team_chat` section of a beat, copied into the row.
 *
 * `desired` is the console's, with one exception: the firewall holds the consent, so a firewall that
 * says Team chat is off while no change is waiting (it was rebuilt, or its store could not be read)
 * is off. Turning it on again then takes a new code, which is right: nothing on the new firewall
 * says anyone agreed to it.
 */
export async function syncTeamChatFromBeat(box: { id: string; organizationId: string }, section: TeamChatBeat, now: Date = new Date()): Promise<void> {
  const reported = { state: section.state, message: section.message, pending: section.pending, agents: section.agents, statsSupported: section.stats === true };
  const [row] = await db
    .insert(teamChat)
    .values({ organizationId: box.organizationId, desired: section.enabled, ...reported })
    .onConflictDoUpdate({
      target: teamChat.organizationId,
      set: section.enabled ? reported : { ...reported, desired: sql`case when ${teamChat.changeId} is null then false else ${teamChat.desired} end` },
    })
    .returning({ desired: teamChat.desired, changeId: teamChat.changeId });
  // The other way round: turned off here, still on there. A `teamchat.disable` that expired before
  // the firewall took it (the firewall was down, say) would otherwise leave ClickClack running
  // while the console says it is off. Sent again, one at a time; it needs no code.
  if (section.enabled && row && !row.desired && !row.changeId) {
    const open = await listOpenCommands(box.id, now);
    if (!open.some((c) => c.action === "teamchat.disable")) {
      await queueFirewallCommand({ organizationId: box.organizationId, mitmVmId: box.id, action: "teamchat.disable", payload: {} });
    }
  }
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A `teamchat.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`. */
export async function onTeamChatCommandResult(box: { id: string; organizationId: string }, command: Pick<FirewallCommandRow, "action" | "payload" | "result">): Promise<void> {
  const result = (command.result ?? {}) as { ok?: boolean; status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  if (command.action === "teamchat.push" || command.action === "teamchat.forget") {
    if (result.status !== "applied") console.error(`[team-chat] ${command.action} did not apply`, { vmId: command.payload.vmId, message: result.message });
    return;
  }
  if (command.action === "teamchat.disable") {
    if (result.status !== "applied") console.error("[team-chat] disable did not apply", { boxId: box.id, message: result.message });
    return;
  }
  const id = command.payload.changeId;
  if (typeof id !== "string") return;
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(eq(agentUpdateChange.id, id), eq(agentUpdateChange.organizationId, box.organizationId), eq(agentUpdateChange.vmId, box.id), eq(agentUpdateChange.purpose, "team_chat")),
  });
  if (!row || !OPEN_STATUSES.includes(row.status)) return;

  const set: Partial<typeof agentUpdateChange.$inferInsert> = {};
  if (typeof data.summary === "string" && data.summary.length <= 300) set.summary = data.summary;
  if (result.status === "awaiting_code") {
    set.status = "awaiting_code";
    set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
    set.expiresAt = typeof data.expiresAt === "string" && Number.isFinite(Date.parse(data.expiresAt)) ? new Date(data.expiresAt) : null;
    set.attemptsLeft = num(data.attemptsLeft);
  } else if (result.status === "invalid_code") {
    set.attemptsLeft = num(data.attemptsLeft) ?? 0;
    if (set.attemptsLeft <= 0) {
      set.status = "failed";
      set.error = "Too many wrong codes. Turn Team chat on again.";
    }
  } else if (result.status === "applied" && (command.action === "teamchat.propose" || command.action === "teamchat.confirm")) {
    set.status = "applied";
    set.tofu = data.tofu === true;
    set.error = null;
    if (typeof data.sentVia === "string") set.sentVia = data.sentVia;
  } else {
    set.status = result.status === "expired" ? "expired" : result.status === "cancelled" ? "cancelled" : "failed";
    set.error = set.status === "failed" ? (result.message || "Your firewall couldn’t turn Team chat on.") : null;
  }

  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${box.organizationId}, ${LOCK}))`);
    // A disable or cancel that came first wins over a late result.
    const changed = await tx
      .update(agentUpdateChange)
      .set(set)
      .where(and(eq(agentUpdateChange.id, id), inArray(agentUpdateChange.status, OPEN_STATUSES)))
      .returning({ id: agentUpdateChange.id });
    if (!changed.length || !set.status || OPEN_STATUSES.includes(set.status)) return;
    // The change is over: on when it applied, and the row no longer points at it either way.
    const settled = set.status === "applied" ? { desired: true, changeId: null, pending: null } : { changeId: null, pending: null };
    await tx
      .insert(teamChat)
      .values({ organizationId: box.organizationId, ...settled })
      .onConflictDoUpdate({ target: teamChat.organizationId, set: settled });
  });
}
