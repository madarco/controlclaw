import "server-only";
import { nobodyGetsCodes } from "@/app/(mitm)/lib/no-recipients";
import React from "react";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { member, organization, user } from "@/lib/db/schema/auth";
import { permissionRequest } from "@/lib/db/schema/permissions";
import {
  agentKillSwitch,
  killSwitch,
  killSwitchChange,
  type AgentKillState,
  type KillChangeKind,
  type KillChangeStatus,
  type KillEnforcement,
} from "@/lib/db/schema/kill-switch";
import { emit } from "@/lib/events";
import { sendEmail } from "@/lib/email";
import { KillSwitchTemplate } from "@/lib/emails/kill-switch";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import { runResolvePermissionRequest } from "@/app/(requests)/lib/permission-request.server";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, staleCommandMessage, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { applyFirewallToServer, createEgressFirewall, egressFirewallRules, killSwitchFirewallRules, setFirewallRules } from "@/app/(vm)/lib/hetzner";
import { stopVm } from "@/app/(vm)/lib/vm-command";
import {
  KILL_CHANGE_STUCK_MS,
  type AgentKillView,
  type KillBlocked,
  type KillChangeView,
  type KillSwitchView,
} from "./kill-switch.schema";
import { emailBaseUrl, orgLink } from "@/lib/org-link";

/**
 * The kill switch, control-plane side (`apps/saas/docs/features/kill-switch.md`).
 *
 * The same round trip as every other firewall change — a command queued for the org's mitm box,
 * one code, the firewall's own summary wins — with two differences that come straight out of what
 * the feature is for:
 *
 *   1. **Engaging never asks for consent.** It only restricts, and the person pressing it may be
 *      pressing it *because* they no longer trust what is on the other end of a channel.
 *   2. **It has a fallback.** Every other change simply fails when the firewall is unreachable.
 *      This one cannot: "your firewall is down" is one of the shapes an emergency takes. So the
 *      agent's Hetzner Cloud Firewall is narrowed instead, from outside the box.
 *
 * Nothing here enforces anything by itself. The rows are what the console shows; the firewall's own
 * encrypted store is the truth, and `reconcileKillFromBeat` is what notices when the two differ.
 */

type VmRow = typeof vm.$inferSelect;
type ChangeRow = typeof killSwitchChange.$inferSelect;
type AgentStateRow = typeof agentKillSwitch.$inferSelect;
type AgentRow = VmRow & { config?: { metadata: unknown } | null };

export type Actor = { userId: string; memberRole: string };

export const OPEN_STATUSES: KillChangeStatus[] = ["queued", "awaiting_code"];
/** States in which an agent really is, or is about to be, cut off. */
const HELD_STATES: AgentKillState[] = ["engaging", "on", "releasing"];
/**
 * Every state in which the kill switch has a claim on an agent, `failed` included.
 *
 * `failed` is in here and deliberately NOT in `HELD_STATES`, and keeping the two apart is the whole
 * point: an agent nothing could stop still has to be re-stopped when it reboots and still has to
 * keep whatever provider rules were managed for it, but it must never be COUNTED as stopped. The
 * console said "2 agents are stopped" over two agents that were merrily online, which is the one
 * lie this feature cannot afford.
 */
export const STOPPED_STATES: AgentKillState[] = [...HELD_STATES, "failed"];

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function agentLabel(row: AgentRow): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageKillSwitch");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to stop this organization’s agents." });
  }
}

/**
 * The provisional summary, replaced by the firewall's own once it answers. Mirrored in
 * `rust/bins/mitm-agent/src/core/kill.rs` `summarize` — the firewall writes the line the person reads on
 * their phone, so the two have to say the same thing.
 */
function summarizeKillChange(kind: KillChangeKind, agentName: string | null): string {
  if (kind === "engage") return agentName ? `Emergency stop on ${agentName}` : "Emergency stop on every agent";
  return agentName ? `Lift the emergency stop on ${agentName}` : "Lift the emergency stop on every agent";
}

export function changeView(row: ChangeRow, now: Date): KillChangeView {
  return {
    id: row.id,
    scope: row.scope,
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
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > KILL_CHANGE_STUCK_MS,
  };
}

// ---- reads ----------------------------------------------------------------

async function orgAgents(organizationId: string): Promise<AgentRow[]> {
  return db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
  });
}

async function agentStates(organizationId: string): Promise<Map<string, AgentStateRow>> {
  const rows = await db.query.agentKillSwitch.findMany({ where: eq(agentKillSwitch.organizationId, organizationId) });
  return new Map(rows.map((r) => [r.vmId, r]));
}

/** Read-driven expiry, no cron: a code that ran out, or a command nobody ever took. */
export async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "queued") error = await staleCommandMessage(row.commandId, row.createdAt, now);
  if (!error) return row;
  await db
    .update(killSwitchChange)
    .set({ status: "expired", error })
    .where(and(eq(killSwitchChange.id, row.id), eq(killSwitchChange.status, row.status)));
  // A release that never landed must not leave the console saying "lifting…" for ever.
  await db
    .update(agentKillSwitch)
    .set({ state: "on", lastError: error })
    .where(and(eq(agentKillSwitch.organizationId, row.organizationId), eq(agentKillSwitch.state, "releasing")));
  return { ...row, status: "expired", error };
}

/** The change still in flight for this organisation, if any. One at a time, org-wide. */
export async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.killSwitchChange.findMany({
    where: and(eq(killSwitchChange.organizationId, organizationId), inArray(killSwitchChange.status, OPEN_STATUSES)),
    orderBy: [desc(killSwitchChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function names(userIds: Array<string | null>): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: user.id, name: user.name, email: user.email }).from(user).where(inArray(user.id, ids));
  return new Map(rows.map((r) => [r.id, r.name || r.email]));
}

/**
 * Whether the organisation's firewall is up and answering. The heartbeat is the only signal there
 * is — nothing can call in to a mitm box — so "has not reported in for a while" is as close to
 * "unreachable" as this can get, and it is the same window the rest of the console uses.
 */
export async function firewallReachable(organizationId: string, now: Date): Promise<VmRow | null> {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") return null;
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) return null;
  return box;
}

/**
 * Whether lifting a stop will need a six-digit code.
 *
 * Read from what the firewall last reported about who it can send one to (`vm.codeRecipients`),
 * which is a MIRROR of the firewall's own list and not the authority — the firewall decides again
 * when the command reaches it. It is here so the dialog can say what is about to happen, and so a
 * release can be refused honestly when the firewall is down: with no firewall there is nobody to
 * send a code to, and an organisation that HAS approved people must not have its consent quietly
 * skipped because the thing that takes consent is the thing that is broken.
 */
function releaseNeedsCode(box: VmRow | null): boolean {
  return !nobodyGetsCodes(box); // never reported: the strict answer
}

export async function runGetKillSwitch(organizationId: string, memberRole: string, now: Date = new Date()): Promise<KillSwitchView> {
  const [orgRow, agents, states, box] = await Promise.all([
    db.query.killSwitch.findFirst({ where: eq(killSwitch.organizationId, organizationId) }),
    orgAgents(organizationId),
    agentStates(organizationId),
    findOrgMitmBox(organizationId),
  ]);

  const reachable = box !== null && box !== undefined && box.status === "running" && !!box.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS;
  const who = await names([orgRow?.engagedByUserId ?? null, ...[...states.values()].map((s) => s.engagedByUserId)]);

  const agentViews: AgentKillView[] = agents.map((a) => {
    const s = states.get(a.id);
    return {
      vmId: a.id,
      agentName: agentLabel(a),
      state: s?.state ?? "off",
      source: s?.source ?? "agent",
      enforcement: s?.enforcement ?? null,
      openclawStopped: s?.openclawStopped ?? false,
      by: s?.engagedByUserId ? (who.get(s.engagedByUserId) ?? null) : null,
      at: s?.engagedAt?.toISOString() ?? null,
      lastError: s?.lastError ?? null,
      // An agent the organization runs, still waiting for its pairing code: nothing runs yet.
      ...(a.provider === "adopted" && a.status === "creating" ? { pairing: true } : {}),
    };
  });

  // One query, not two. An open change is always among the newest handful, so the history IS the
  // place to find it — and this runs on every console page render (the switch lives in the chrome),
  // so a second read of the same table for the same rows is worth not doing.
  const history = await db.query.killSwitchChange.findMany({
    where: eq(killSwitchChange.organizationId, organizationId),
    orderBy: [desc(killSwitchChange.createdAt)],
    limit: 5,
  });
  const recent = await Promise.all(history.map((r) => expireIfDue(r, now)));
  const pending = recent.find((r) => OPEN_STATUSES.includes(r.status)) ?? null;

  const needsCode = releaseNeedsCode(box ?? null);
  const blocked: KillBlocked = {
    engage: agents.length === 0 ? "You have no agents yet, so there is nothing to stop." : pending ? "Finish the change already in progress first." : null,
    release: pending
      ? "Finish the change already in progress first."
      : !reachable && needsCode
        ? "Your firewall isn’t reporting in, so it can’t send you a confirmation code. Get the firewall back first. The agents stay stopped until then."
        : null,
  };

  return {
    canManage: canManage(memberRole),
    engaged: orgRow?.engaged ?? false,
    engagedBy: orgRow?.engagedByUserId ? (who.get(orgRow.engagedByUserId) ?? null) : null,
    engagedAt: orgRow?.engagedAt?.toISOString() ?? null,
    agents: agentViews,
    stoppedCount: agentViews.filter((a) => HELD_STATES.includes(a.state)).length,
    failedCount: agentViews.filter((a) => a.state === "failed").length,
    blocked,
    firewallReachable: reachable,
    needsCode,
    // Managers only: it carries the code's delivery and deadline, and a member who polled it
    // would get a 403 on a loop.
    pending: pending && canManage(memberRole) ? changeView(pending, now) : null,
    recent: recent.map((r) => changeView(r, now)),
  };
}

/**
 * One change, polled while it is in flight. Manager-only, like every other call on this router: it
 * carries `sentVia`, `attemptsLeft` and the code's deadline, which belong to the person who started
 * the change. `runGetKillSwitch` therefore hands `pending` to managers only, so nothing a member
 * renders ever polls this.
 */
export async function runGetKillChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<KillChangeView> {
  requireManage(actor);
  const row = await db.query.killSwitchChange.findFirst({ where: and(eq(killSwitchChange.id, changeId), eq(killSwitchChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  return changeView(await expireIfDue(row, now), now);
}

/** What an agent card says about the kill switch. `failed` is not `stopped`; see `STOPPED_STATES`. */
export type AgentKillBadge = "stopped" | "failed";

/**
 * How the console should render each agent the kill switch has a claim on. Used by the agent cards,
 * which need one small query rather than the whole view.
 */
export async function agentKillBadges(organizationId: string): Promise<Map<string, AgentKillBadge>> {
  const rows = await db
    .select({ vmId: agentKillSwitch.vmId, state: agentKillSwitch.state })
    .from(agentKillSwitch)
    .where(and(eq(agentKillSwitch.organizationId, organizationId), inArray(agentKillSwitch.state, STOPPED_STATES)));
  return new Map(rows.map((r) => [r.vmId, r.state === "failed" ? "failed" : "stopped"] as const));
}

// ---- writes ---------------------------------------------------------------

async function upsertAgentState(organizationId: string, vmId: string, set: Partial<typeof agentKillSwitch.$inferInsert>): Promise<void> {
  await db
    .insert(agentKillSwitch)
    .values({ id: cuid(), organizationId, vmId, state: "off", source: "agent", ...set })
    .onConflictDoUpdate({ target: agentKillSwitch.vmId, set });
}

async function loadAgent(organizationId: string, vmId: string): Promise<AgentRow> {
  const row = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)), with: { config: { columns: { metadata: true } } } });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (row.role !== "openclaw") throw new ORPCError("BAD_REQUEST", { message: "The emergency stop doesn’t stop firewall boxes: they do the stopping." });
  return row;
}

/**
 * Deny everything waiting on a person for these agents.
 *
 * An emergency stop answers every open request with "no". Leaving them pending would mean an owner
 * coming back to a queue of things to approve for an agent they have just cut off — and one absent
 * click away from approving one. Best effort, and never allowed to fail the stop.
 */
async function denyPendingRequests(organizationId: string, target: { all: boolean; vmIds: Set<string> }, actor: Actor): Promise<number> {
  try {
    const rows = await db.select({ id: permissionRequest.id, vmId: permissionRequest.vmId }).from(permissionRequest).where(pendingWhere(organizationId));
    let denied = 0;
    for (const row of rows) {
      // An org-wide stop takes the whole queue, including the requests with no box behind them.
      // A single agent's stop takes only its own; another agent's are still worth answering.
      if (!target.all && !(row.vmId && target.vmIds.has(row.vmId))) continue;
      const settled = await runResolvePermissionRequest(organizationId, { id: row.id }, "denied", { resolvedBy: "system", actorUserId: actor.userId });
      if (settled) denied++;
    }
    return denied;
  } catch (error) {
    console.error("[kill-switch] could not deny the pending requests", { organizationId, error });
    return 0;
  }
}

/**
 * What an owner is told when the provider fallback would not take, and what the log gets.
 *
 * The provider's own error is a JSON body with its codes in it, and it went straight into a red box
 * on the console before this existed. It says nothing an owner can act on and it is exactly the kind
 * of internal detail the repo's exception rule is about, so it goes to the server log with its cause
 * and the console gets one sentence that names the one thing that matters: the agent is NOT stopped.
 */
function fallbackFailure(agent: { id: string; provider?: string }, error: unknown, direction: "cut off" | "let back out"): string {
  console.error(`[kill-switch] the provider would not ${direction === "cut off" ? "lock" : "unlock"} an agent`, { vmId: agent.id, error });
  // An adopted agent runs on the organization's own machine: there is no provider firewall to fall
  // back on, and its firewall is the only way to cut it off (byoc.md §10).
  if (agent.provider === "adopted") {
    return direction === "cut off"
      ? "Your firewall couldn’t be reached, and this agent runs on a machine you run, so ControlClaw has no other way to cut it off. It is still running. Get your firewall back, or stop the machine yourself."
      : "Your firewall couldn’t be reached to let this agent back out. Try again once it reports in.";
  }
  return direction === "cut off"
    ? "Your firewall couldn’t be reached, and this agent couldn’t be cut off at its provider either. It is still running. Try again, or get your firewall back."
    : "This agent couldn’t be let back out at its provider. It is still cut off. Try again in a moment.";
}

/**
 * The fallback, for a stop whose firewall could not be reached.
 *
 * Narrows the agent's own Hetzner Cloud Firewall to the disk-unlock port (see
 * `killSwitchFirewallRules`). Applied from outside the box, so a compromised agent cannot undo it;
 * reversible without touching the box, so lifting the stop is not a reprovision.
 *
 * A box with no cloud firewall of its own yet — an unsecured dev box, or one that never finished
 * `/ready` — gets one made for it here rather than being left running.
 */
async function applyCloudFirewallLockdown(agent: VmRow, lock: boolean): Promise<void> {
  if (agent.provider === "adopted") throw new Error("this agent runs on a machine the organization runs: no provider firewall");
  if (!agent.hetznerServerId) throw new Error("this box has no server behind it");
  const mitmBox = await db.query.vm.findFirst({ where: and(eq(vm.organizationId, agent.organizationId), eq(vm.role, "mitm")), columns: { privateIp: true } });
  if (!mitmBox?.privateIp) throw new Error("this organization has no firewall box to pin the rules to");

  let firewallId = agent.hetznerFirewallId;
  if (firewallId == null) {
    const fw = await createEgressFirewall({ name: `cc-egress-${agent.id.slice(0, 8)}`, mitmPrivateIp: mitmBox.privateIp });
    firewallId = fw.firewall.id;
    await db.update(vm).set({ hetznerFirewallId: firewallId }).where(eq(vm.id, agent.id));
    await applyFirewallToServer(firewallId, agent.hetznerServerId);
  }
  await setFirewallRules(firewallId, lock ? killSwitchFirewallRules(mitmBox.privateIp) : egressFirewallRules(mitmBox.privateIp));
}

/**
 * What `applyEgressLockdown` should consider the desired rules for a box, so its idempotent
 * refresh on `/ready` does not quietly undo a stop. Called from provisioning.ts.
 */
export async function killSwitchRulesFor(agent: { id: string; organizationId: string }, mitmPrivateIp: string) {
  const row = await db.query.agentKillSwitch.findFirst({ where: eq(agentKillSwitch.vmId, agent.id), columns: { state: true, enforcement: true } });
  const held = row && STOPPED_STATES.includes(row.state) && row.enforcement === "cloud_firewall";
  return held ? killSwitchFirewallRules(mitmPrivateIp) : null;
}

/** Tell the owners. An emergency stop is worth an email even though the console already says so. */
async function tellOwners(organizationId: string, actor: Actor, input: { scope: "org" | "agent"; agentName: string | null; stoppedCount: number }): Promise<void> {
  try {
    const [org, who, recipients] = await Promise.all([
      db.query.organization.findFirst({ where: eq(organization.id, organizationId), columns: { name: true } }),
      db.query.user.findFirst({ where: eq(user.id, actor.userId), columns: { email: true, name: true } }),
      db
        .select({ email: user.email })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner"))),
    ]);
    const link = orgLink(emailBaseUrl(), organizationId, "/dashboard/agents");
    const orgName = org?.name ?? "Your organization";
    for (const to of recipients) {
      await sendEmail(
        to.email,
        input.scope === "org" ? `${orgName}: your agents have been stopped` : `${orgName}: ${input.agentName} has been stopped`,
        React.createElement(KillSwitchTemplate, {
          organizationName: org?.name ?? "Your organization",
          actor: who?.name || who?.email || "somebody with access",
          scope: input.scope,
          agentName: input.agentName,
          stoppedCount: input.stoppedCount,
          link,
        }),
      );
    }
  } catch (error) {
    // The stop has already happened. An email that will not send must not undo it or fail it.
    console.error("[kill-switch] could not tell the owners", { organizationId, error });
  }
}

async function startChange(
  organizationId: string,
  actor: Actor,
  opts: { kind: KillChangeKind; scope: "org" | "agent"; agent: AgentRow | null; agents: AgentRow[]; box: VmRow | null; now: Date },
): Promise<{ changeId: string }> {
  const { kind, scope, agent, agents, box, now } = opts;
  const summary = summarizeKillChange(kind, agent ? agentLabel(agent) : null);
  const id = cuid();
  await db.insert(killSwitchChange).values({
    id,
    organizationId,
    vmId: agent?.id ?? null,
    scope,
    kind,
    summary,
    status: box ? "queued" : "applied",
    requestedByUserId: actor.userId,
    createdAt: now,
  });
  if (box) {
    const command = await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: kind === "engage" ? "kill.engage" : "kill.release",
      payload: {
        changeId: id,
        scope,
        ...(agent ? { vmId: agent.id } : {}),
        agents: agents.map((a) => ({ vmId: a.id, name: agentLabel(a), hostname: agentHostname(a) })),
      },
      requestedByUserId: actor.userId,
      now,
    });
    await db.update(killSwitchChange).set({ commandId: command.id }).where(eq(killSwitchChange.id, id));
  }
  return { changeId: id };
}

/**
 * Stop everything, or stop one agent.
 *
 * Order matters and is the opposite of the usual one: the rows go to `engaging` FIRST, so a
 * console that is reloaded mid-press already shows the stop, and every later step is allowed to
 * fail without the organisation believing it is still running. The firewall does the real work;
 * what happens here on top of queuing the command is the part the firewall cannot do —
 * denying the queue, telling the owners, and the fallback when there is no firewall to ask.
 */
export async function runEngageKill(organizationId: string, actor: Actor, input: { vmId?: string }, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const scope = input.vmId ? "agent" : "org";
  const [agent, agents] = await Promise.all([input.vmId ? loadAgent(organizationId, input.vmId) : Promise.resolve(null), orgAgents(organizationId)]);
  if (agents.length === 0) throw new ORPCError("BAD_REQUEST", { message: "You have no agents yet, so there is nothing to stop." });
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "This organization already has an emergency stop change in progress. Finish or cancel it first." });
  }

  const targets = agent ? [agent] : agents;
  const targetIds = new Set(targets.map((a) => a.id));
  const [box, before] = await Promise.all([firewallReachable(organizationId, now), agentStates(organizationId)]);

  /**
   * Who owns this agent's stop. An agent already stopped on its own KEEPS `agent` when the
   * organisation-wide switch goes on, which is exactly what the firewall's store does: its own
   * entry survives the `org` flag and outlives it. Overwriting it here left that agent shown as
   * stopped by the org-wide switch, and therefore with no button of its own, once the org-wide
   * stop was lifted and the firewall went on holding it.
   */
  const sourceFor = (vmId: string): "org" | "agent" => {
    if (scope === "agent") return "agent";
    const existing = before.get(vmId);
    return existing && existing.source === "agent" && STOPPED_STATES.includes(existing.state) ? "agent" : "org";
  };

  for (const a of targets) {
    await upsertAgentState(organizationId, a.id, {
      state: "engaging",
      source: sourceFor(a.id),
      engagedAt: now,
      engagedByUserId: actor.userId,
      releasedAt: null,
      releasedByUserId: null,
      lastError: null,
      openclawStopped: false,
    });
  }
  if (scope === "org") {
    await db
      .insert(killSwitch)
      .values({ organizationId, engaged: true, engagedAt: now, engagedByUserId: actor.userId })
      .onConflictDoUpdate({ target: killSwitch.organizationId, set: { engaged: true, engagedAt: now, engagedByUserId: actor.userId, releasedAt: null, releasedByUserId: null } });
  }

  const started = await startChange(organizationId, actor, { kind: "engage", scope, agent, agents, box, now });

  // The firewall is the enforcement. Without one, every target is held at Hetzner instead, and the
  // console says which — "we could not reach your firewall" is not the same promise and must not
  // be shown as though it were.
  if (!box) {
    let failed = 0;
    for (const a of targets) {
      try {
        await applyCloudFirewallLockdown(a, true);
        await upsertAgentState(organizationId, a.id, { state: "on", enforcement: "cloud_firewall", lastError: null });
      } catch (error) {
        failed++;
        await upsertAgentState(organizationId, a.id, { state: "failed", lastError: fallbackFailure(a, error, "cut off") });
      }
    }
    // A stop that stopped nothing is not `applied`. The history list read "done" over it, which is
    // the one place in this feature where the console could be read as reassuring and be wrong.
    await db
      .update(killSwitchChange)
      .set({
        status: failed === targets.length ? "failed" : "applied",
        error: failed > 0 ? `${failed} of ${targets.length} could not be cut off; ${failed === 1 ? "it is" : "they are"} still running.` : null,
      })
      .where(eq(killSwitchChange.id, started.changeId));
  }

  // Stopping OpenClaw from here as well as from the firewall. The firewall's copy is what survives
  // a reboot; this one is what makes the agent go quiet in the second after the button, and is the
  // only one there is when the firewall is down. All at once: each stop can take up to
  // SERVICE_ACTION_TIMEOUT_MS, and one after another an org's stops would outlast the request.
  await Promise.all(
    targets
      .filter((a) => a.status === "running")
      .map(async (a) => {
        try {
          await stopVm(a);
          await upsertAgentState(organizationId, a.id, { openclawStopped: true });
        } catch {
          // Reported, not hidden: the firewall retries this every minute and the console shows it.
        }
      }),
  );

  const denied = await denyPendingRequests(organizationId, { all: scope === "org", vmIds: targetIds }, actor);

  await emit({
    type: "kill_switch.engaged",
    organizationId,
    actorUserId: actor.userId,
    payload: {
      changeId: started.changeId,
      scope,
      vmId: agent?.id ?? null,
      agentName: agent ? agentLabel(agent) : null,
      agents: targets.length,
      requestsDenied: denied,
      enforcement: box ? "firewall" : "cloud_firewall",
    },
  });
  void tellOwners(organizationId, actor, { scope, agentName: agent ? agentLabel(agent) : null, stoppedCount: targets.length });
  return started;
}

/**
 * Lift a stop. Needs the same confirmation code as any other firewall change whenever anybody is
 * approved — see `releaseNeedsCode` for why a firewall that is down blocks this rather than
 * quietly waving it through.
 */
export async function runReleaseKill(organizationId: string, actor: Actor, input: { vmId?: string }, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const scope = input.vmId ? "agent" : "org";
  const [agent, agents] = await Promise.all([input.vmId ? loadAgent(organizationId, input.vmId) : Promise.resolve(null), orgAgents(organizationId)]);
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "This organization already has an emergency stop change in progress. Finish or cancel it first." });
  }

  const states = await agentStates(organizationId);
  const stopped = (a: AgentRow) => STOPPED_STATES.includes(states.get(a.id)?.state ?? "off");

  // An agent the ORG-WIDE stop is holding cannot be let out on its own: the firewall's `org` flag
  // locks every box in the identity map, so lifting one agent's entry would start OpenClaw on a box
  // whose egress is still dead, and the firewall's reconcile would stop it again a minute later.
  // The panel already hides that button; this is the same rule where it is enforced.
  if (agent && states.get(agent.id)?.source === "org") {
    throw new ORPCError("BAD_REQUEST", { message: "Everything is stopped. Lift the emergency stop on every agent, and this one comes back with the rest." });
  }

  // For an org-wide release, only the agents the ORG stop is holding. One that was stopped on its
  // own stays stopped, which is what the firewall does — and marking it `releasing` here anyway
  // left it saying "Starting again…" for ever, because no outcome for it ever comes back.
  const targets = (agent ? [agent] : agents.filter((a) => states.get(a.id)?.source === "org")).filter(stopped);
  if (targets.length === 0) {
    throw new ORPCError("BAD_REQUEST", { message: agent ? "That agent isn’t stopped." : agents.some(stopped) ? "Nothing is stopped by the organization-wide switch." : "Nothing is stopped." });
  }

  const box = await firewallReachable(organizationId, now);
  if (!box) {
    const anyApproved = releaseNeedsCode(await findOrgMitmBox(organizationId).then((b) => b ?? null));
    if (anyApproved) {
      throw new ORPCError("BAD_REQUEST", {
        message: "Your firewall isn’t reporting in, so nobody can be sent a confirmation code. Your agents stay stopped until the firewall is back.",
      });
    }
    // Nobody is approved anywhere, so there is no consent to take and nothing to wait for.
    //
    // Only the agents the PROVIDER fallback is holding, though. An agent cut off by the firewall's
    // own store cannot be let out from here at all — that store is on the box that is not
    // answering — and settling it `off` anyway told the owner their agents were back while the
    // firewall, once it returned, went on blocking every request and re-stopping OpenClaw.
    const held = targets.filter((a) => states.get(a.id)?.enforcement === "cloud_firewall");
    const onTheFirewall = targets.length - held.length;
    if (held.length === 0) {
      throw new ORPCError("BAD_REQUEST", {
        message: "These agents are cut off by your firewall, and only your firewall can let them back out. They stay stopped until it is reporting in again.",
      });
    }
    const { changeId } = await startChange(organizationId, actor, { kind: "release", scope, agent, agents, box: null, now });
    let failed = 0;
    for (const a of held) {
      try {
        await applyCloudFirewallLockdown(a, false);
        await upsertAgentState(organizationId, a.id, { state: "off", enforcement: null, openclawStopped: false, releasedAt: now, releasedByUserId: actor.userId, lastError: null });
      } catch (error) {
        failed++;
        await upsertAgentState(organizationId, a.id, { state: "failed", lastError: fallbackFailure(a, error, "let back out") });
      }
    }
    // The org row only comes off when nothing is left holding an agent.
    if (scope === "org" && failed === 0 && onTheFirewall === 0) {
      await db.update(killSwitch).set({ engaged: false, releasedAt: now, releasedByUserId: actor.userId }).where(eq(killSwitch.organizationId, organizationId));
    }
    await db
      .update(killSwitchChange)
      .set({
        status: failed === held.length ? "failed" : "applied",
        tofu: true,
        error: failed > 0 ? `${failed} of ${held.length} could not be let back out; they are still cut off.` : onTheFirewall > 0 ? `${onTheFirewall} more are cut off by your firewall and stay stopped until it is back.` : null,
      })
      .where(eq(killSwitchChange.id, changeId));
    await emit({ type: "kill_switch.released", organizationId, actorUserId: actor.userId, payload: { changeId, scope, vmId: agent?.id ?? null, tofu: true, released: held.length - failed, failed, stillOnTheFirewall: onTheFirewall } });
    return { changeId };
  }

  for (const a of targets) await upsertAgentState(organizationId, a.id, { state: "releasing", lastError: null });
  return startChange(organizationId, actor, { kind: "release", scope, agent, agents, box, now });
}

export async function runConfirmKill(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.killSwitchChange.findFirst({ where: and(eq(killSwitchChange.id, changeId), eq(killSwitchChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That change is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That change isn’t waiting for a code." });
  const box = await firewallReachable(organizationId, now);
  if (!box) throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t check the code right now." });
  // The firewall is the one checking the code; a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "kill.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "kill.confirm",
    payload: { changeId, scope: live.scope, ...(live.vmId ? { vmId: live.vmId } : {}) },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelKill(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.killSwitchChange.findFirst({ where: and(eq(killSwitchChange.id, changeId), eq(killSwitchChange.organizationId, organizationId)) });
  if (!row || !OPEN_STATUSES.includes(row.status)) return { ok: true };
  await db.update(killSwitchChange).set({ status: "cancelled" }).where(eq(killSwitchChange.id, changeId));
  // A cancelled release leaves the agents where they were: stopped.
  await db
    .update(agentKillSwitch)
    .set({ state: "on" })
    .where(and(eq(agentKillSwitch.organizationId, organizationId), eq(agentKillSwitch.state, "releasing")));
  const box = await firewallReachable(organizationId, now);
  if (box) {
    await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: "kill.cancel",
      payload: { changeId, scope: row.scope, ...(row.vmId ? { vmId: row.vmId } : {}) },
      requestedByUserId: actor.userId,
      now,
    }).catch(() => undefined);
  }
  return { ok: true };
}

// ---- the firewall answering ------------------------------------------------

type BoxOutcome = { vmId?: unknown; name?: unknown; stopped?: unknown; error?: unknown };

/**
 * Write what the boxes actually did, so the console never claims a stop the box did not confirm.
 *
 * Every id is checked against the organisation's own agents first. `agent_kill_switch` is unique on
 * `vm_id` alone, so an upsert keyed on an id off the wire would happily land on ANOTHER
 * organisation's row — a firewall box is untrusted by design (`docs/security-design.md`), and one
 * that reported somebody else's vm id could have flipped their stopped agent back to `off` and taken
 * the banner off their console with it.
 */
async function recordOutcomes(organizationId: string, data: Record<string, unknown>, set: Partial<typeof agentKillSwitch.$inferInsert>): Promise<void> {
  const outcomes = Array.isArray(data.agents) ? (data.agents as BoxOutcome[]) : [];
  if (outcomes.length === 0) return;
  const mine = new Set((await orgAgents(organizationId)).map((a) => a.id));
  for (const o of outcomes) {
    const vmId = str(o.vmId);
    if (!vmId) continue;
    if (!mine.has(vmId)) {
      console.warn("[kill-switch] a firewall reported an agent that is not its organization's; ignoring it", { organizationId, vmId });
      continue;
    }
    await upsertAgentState(organizationId, vmId, {
      ...set,
      openclawStopped: o.stopped === true,
      lastError: str(o.error),
    });
  }
}

export async function onKillCommandResult(box: VmRow, row: FirewallCommandRow, now: Date = new Date()): Promise<void> {
  const result = (row.result ?? {}) as { ok?: boolean; status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command payload, not the result: a handler that threw reports no data at all.
  const changeId = str(row.payload.changeId);
  if (!changeId) return;
  const change = await db.query.killSwitchChange.findFirst({ where: eq(killSwitchChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;
  if (!OPEN_STATUSES.includes(change.status) && result.status !== "applied") return;

  const organizationId = box.organizationId;
  const set: Partial<typeof killSwitchChange.$inferInsert> = { summary: str(data.summary) ?? change.summary };

  switch (result.status) {
    case "applied": {
      set.status = "applied";
      set.tofu = data.tofu === true;
      set.error = null;
      if (change.kind === "engage") {
        await recordOutcomes(organizationId, data, { state: "on", enforcement: "firewall" });
      } else {
        await recordOutcomes(organizationId, data, { state: "off", enforcement: null, releasedAt: now, releasedByUserId: change.requestedByUserId });
        // Anything the firewall did not name is still cut off, and has to stop saying "Starting
        // again…". It skips an agent that is under its own stop as well as the org-wide one, which
        // is right — and left that agent spinning for ever before this line existed.
        await db
          .update(agentKillSwitch)
          .set({ state: "on" })
          .where(and(eq(agentKillSwitch.organizationId, organizationId), eq(agentKillSwitch.state, "releasing")));
        if (change.scope === "org") {
          await db.update(killSwitch).set({ engaged: false, releasedAt: now, releasedByUserId: change.requestedByUserId }).where(eq(killSwitch.organizationId, organizationId));
        }
      }
      await emit({
        type: change.kind === "engage" ? "kill_switch.engaged" : "kill_switch.released",
        organizationId,
        actorUserId: change.requestedByUserId,
        payload: { changeId: change.id, scope: change.scope, vmId: change.vmId, summary: set.summary, tofu: data.tofu === true, confirmed: true },
      });
      break;
    }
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
      set.error = result.message || "Your firewall couldn’t apply this change";
  }

  // A release that did not land leaves the agents stopped, which is the safe side of the line and
  // also the truth: the firewall never took the lockdown off.
  if (set.status && set.status !== "applied" && set.status !== "awaiting_code" && change.kind === "release") {
    await db
      .update(agentKillSwitch)
      .set({ state: "on", lastError: set.error ?? null })
      .where(and(eq(agentKillSwitch.organizationId, organizationId), eq(agentKillSwitch.state, "releasing")));
  }
  // An engage that did not land is the one failure worth shouting about: the console must not go
  // on saying "stopping…" over an organisation that is still fully online.
  if (set.status === "failed" && change.kind === "engage") {
    await db
      .update(agentKillSwitch)
      .set({ state: "failed", lastError: set.error ?? null })
      .where(and(eq(agentKillSwitch.organizationId, organizationId), eq(agentKillSwitch.state, "engaging")));
  }

  await db.update(killSwitchChange).set(set).where(eq(killSwitchChange.id, change.id));
}

/**
 * What the firewall says it is holding, against what the console says it asked for.
 *
 * The one case this exists for: a firewall that was rebuilt, or put back from a backup taken
 * before the stop, comes back with an empty kill store and lets every agent straight out. Its beat
 * says so, and this sends the stop again rather than waiting for somebody to notice.
 *
 * Only ever in the direction of stopping. A firewall reporting a lockdown the control plane does
 * not know about is NOT undone from here — the firewall is the authority on its own store, and a
 * control plane that could clear a lockdown by forgetting about it is the attack this feature is
 * supposed to survive. It is surfaced instead, on the agents it names.
 */
export async function reconcileKillFromBeat(box: VmRow, reported: { org?: unknown; agents?: unknown } | undefined, now: Date = new Date()): Promise<void> {
  if (!reported) return; // a firewall too old for the feature
  const organizationId = box.organizationId;
  const [orgRow, states] = await Promise.all([
    db.query.killSwitch.findFirst({ where: eq(killSwitch.organizationId, organizationId) }),
    agentStates(organizationId),
  ]);
  const wantOrg = orgRow?.engaged === true;
  const hasOrg = reported.org != null;
  const reportedAgents = new Set(
    (Array.isArray(reported.agents) ? (reported.agents as Array<{ vmId?: unknown }>) : []).map((a) => str(a.vmId)).filter((v): v is string => !!v),
  );
  const wantAgents = [...states.values()].filter((s) => s.state === "on" && s.source === "agent").map((s) => s.vmId);

  // ONE direction only, and the asymmetry is the whole point. `wantOrg && !hasOrg` is a firewall
  // that has forgotten a stop, and it is sent again. The other way round — the firewall holding a
  // lockdown the control plane has no row for — is NOT acted on: the firewall is the authority on
  // its own store, and a control plane that could clear a lockdown by forgetting about it is the
  // attack this feature exists to survive. It also cannot be fixed by sending an engage, which is
  // what this used to do: nothing here moves the org row, so the next beat queued another one, and
  // the one after that, for ever.
  const missing = wantOrg && !hasOrg ? "org" : wantAgents.find((id) => !reportedAgents.has(id) && !hasOrg);
  if (!missing) {
    if (!wantOrg && hasOrg) console.warn("[kill-switch] this firewall holds an org-wide stop the console has no row for; leaving it alone", { organizationId, boxId: box.id });
    return;
  }
  if (await openChange(organizationId, now)) return; // something is already in flight

  const agents = await orgAgents(organizationId);
  const agent = missing === "org" ? null : (agents.find((a) => a.id === missing) ?? null);
  if (missing !== "org" && !agent) return;
  console.warn("[kill-switch] the firewall has forgotten an emergency stop; sending it again", { organizationId, scope: missing === "org" ? "org" : "agent" });
  await startChange(organizationId, { userId: orgRow?.engagedByUserId ?? "", memberRole: "owner" }, {
    kind: "engage",
    scope: missing === "org" ? "org" : "agent",
    agent,
    agents,
    box,
    now,
  });
}

/**
 * A stopped box that has just come back up. Called from `/ready`.
 *
 * The firewall's own reconcile does this too, every minute, and does not need the control plane to
 * be reachable or correct — that is the one that matters. This is the fast path: `/ready` is the
 * first thing a box does after a reboot, so the window where OpenClaw is running is seconds rather
 * than up to a minute. Its egress was already dead before either of them ran.
 */
export async function enforceKillOnReady(agent: VmRow): Promise<void> {
  const row = await db.query.agentKillSwitch.findFirst({ where: eq(agentKillSwitch.vmId, agent.id), columns: { state: true } });
  if (!row || !STOPPED_STATES.includes(row.state)) return;
  try {
    await stopVm(agent);
    await upsertAgentState(agent.organizationId, agent.id, { openclawStopped: true });
    console.warn("[kill-switch] a stopped agent came back up and was stopped again", { vmId: agent.id });
  } catch (error) {
    console.error("[kill-switch] a stopped agent came back up and OpenClaw would not stop", { vmId: agent.id, error });
    await upsertAgentState(agent.organizationId, agent.id, {
      openclawStopped: false,
      lastError: "This agent came back up and OpenClaw would not stop. It can still reach nothing, and your firewall keeps trying.",
    });
  }
}

