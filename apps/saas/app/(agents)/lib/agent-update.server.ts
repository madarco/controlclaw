import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, gte, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { agentUpdateChange, type AgentUpdateChangeStatus, type AgentUpdateProgress } from "@/lib/db/schema/agent-updates";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { getVmUpdate } from "@/app/(vm)/lib/vm-command";
import type { BoxRead, BoxReadOptions } from "@/app/(vm)/lib/box-read";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { backupBeforeUpdate } from "@/app/(backups)/lib/backups.server";
import { snapshotBeforeUpdate } from "@/app/(vm)/lib/snapshot-hooks";
import { updateAvailableFor } from "@/app/(vm)/lib/update-available.server";
import { isRunningPhase } from "@/app/(vm)/lib/update-lines";
import { UPDATE_CHANGE_STUCK_MS, type AgentUpdateChangeView, type AgentUpdateView } from "./agent-update.schema";
import { ADOPTED_UNPAIRED_UPDATE_LINE, ADOPTED_UPDATE_NEEDS_FIREWALL_LINE, ADOPTED_UPDATE_UNPAID_LINE, updateBlockOf, adoptedAvailable, adoptedOutcomeWithChange, adoptedUpdateCode, ALREADY_CURRENT_MARK, alreadyCurrentLine } from "@/app/(vm)/lib/adopted";

/**
 * Updating an agent box in place, control-plane side (docs/features/agent-updates.md).
 *
 * The console proposes; the org firewall sends a 6-digit code over the agent's own channel; the
 * person types it back and only then does the box start pulling. This file is the bookkeeping for
 * that round trip. It deliberately never says *what* to pull — the box reads the repo and branch
 * it was provisioned with off its own disk, so a compromised control plane can ask for an update
 * but cannot point a running box at its own code.
 *
 * Mirrors `(channels)/lib/channels.server.ts` closely. The three copies of this shape want folding
 * into one helper; doing that while adding the third is how you break all three.
 *
 * The firewall updating *itself* reuses this file rather than adding a fourth copy: same table
 * (the firewall has a `vm` row, so the FK holds), same statuses, same expiry rules. The pieces it
 * needs are exported below and `(mitm)/lib/firewall-update.server.ts` drives them; only the
 * command names, the permission and the activity wording differ. `onUpdateCommandResult` settles
 * both kinds, which is why `firewall.rpc.ts` must route `firewall-update.` to it too — it looks a
 * change up by id and returns silently when there is none, so a mis-routed result vanishes.
 */

type ChangeRow = typeof agentUpdateChange.$inferSelect;
type VmRow = typeof vm.$inferSelect;

/** The human name, which lives in the agent's config relation rather than a column. */
type AgentRow = VmRow & { config?: { metadata: unknown } | null };
function agentLabel(row: AgentRow): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

export const OPEN_STATUSES: AgentUpdateChangeStatus[] = ["queued", "awaiting_code", "running"];

/** How long a machine the organization runs has to say how its update went, before it is let go. */
export const ADOPTED_RUN_MAX_MS = 60 * 60_000;

export type Actor = { userId: string; memberRole: string };

function requireManage(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to update agents." });
  }
}

export function changeView(row: ChangeRow, now: Date): AgentUpdateChangeView {
  return {
    id: row.id,
    vmId: row.vmId,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > UPDATE_CHANGE_STUCK_MS,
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

/** Read-driven expiry, no cron: a code that ran out or a command nobody took. */
export async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) {
    if (await codeReachedFirewall(row.id)) {
      const moved = await db
        .update(agentUpdateChange)
        .set({ status: "running", error: null })
        .where(and(eq(agentUpdateChange.id, row.id), eq(agentUpdateChange.status, "awaiting_code")))
        .returning({ id: agentUpdateChange.id });
      return moved.length ? { ...row, status: "running", error: null } : row;
    }
    error = "The code expired";
  }
  else if (row.status === "running" && now.getTime() - row.updatedAt.getTime() > ADOPTED_RUN_MAX_MS) {
    error = "Your machine never said how the update went. Its update unit's log on the machine says why.";
  }
  else if (row.status === "queued") error = await staleCommandError(row, now);
  if (!error) return row;
  // Only from the status read: a beat may have settled it meanwhile.
  await db.update(agentUpdateChange).set({ status: "expired", error }).where(and(eq(agentUpdateChange.id, row.id), eq(agentUpdateChange.status, row.status)));
  return { ...row, status: "expired", error };
}

/** The update still in flight for this box, if any. Scoped per box: two agents can update at once. */
export async function openChange(vmId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.agentUpdateChange.findMany({
    where: and(eq(agentUpdateChange.purpose, "update"), eq(agentUpdateChange.vmId, vmId), inArray(agentUpdateChange.status, OPEN_STATUSES)),
    orderBy: [desc(agentUpdateChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

export async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet. Updates go through it, so it can ask you to confirm." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take an update right now." });
  }
  return box;
}

/**
 * Refuse a single agent's update while the firewall itself has newer software waiting.
 *
 * The agent's update installs the current role, and the current role can need something the firewall
 * only gets from its own update: the hosts it may download from during the run (`agent_update_hosts`)
 * are written onto the firewall, so an org with block rules has an agent fail on its first new host
 * (T-updfail). Update everything runs the firewall first; this is the per-box button, and the message
 * names the Firewall page because a firewall this old cannot run Update everything yet.
 * A firewall the console could not check is not refused: that is every box during a GitHub outage.
 */
export async function requireFirewallCurrent(box: VmRow, now: Date): Promise<void> {
  const available = await updateAvailableFor(box, now);
  if (available.state !== "available") return;
  throw new ORPCError("BAD_REQUEST", {
    message:
      "Update your firewall first, from the Firewall page. It runs older software than this update needs, so updating the agent alone can fail.",
  });
}

async function requireAgent(organizationId: string, vmId: string): Promise<AgentRow> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    with: { config: { columns: { metadata: true } } },
  });
  // The organization's brain updates the same way (docs/plans/gbrain.md §10): cc-reprovision re-runs
  // the role, a new GBrain pin and its schema migrations included, after a backup.
  if (!row || (row.role !== "openclaw" && row.role !== "gbrain")) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  if (row.status !== "running") throw new ORPCError("BAD_REQUEST", { message: row.role === "gbrain" ? "Start the brain before updating it." : "Start the agent before updating it." });
  return row;
}

/**
 * How far back a confirmed change is still taken to describe the run on the box now. Nothing
 * legitimate runs for anything like this long; the bound stops an ancient `applied` row from
 * stamping a start time on a run somebody else started today. Matches the firewall's own lookback.
 */
const RUN_LOOKBACK_MS = 24 * 60 * 60_000;

/**
 * When the run currently on the box began, as our side recorded it.
 *
 * `updatedAt` rather than `createdAt`: the row is created when the console proposes, and then sits
 * waiting for a code — which can be ten minutes. It becomes `applied` at the moment the box was
 * actually told to start, which is the time somebody watching wants to see.
 *
 * Its own query, filtering on `applied` in SQL, rather than a scan of the five rows the page
 * already has: five proposals that expired waiting for a code push the applied row out of that
 * window, and "started HH:MM" would then vanish from a run that is genuinely in flight.
 */
async function runStartedAt(vmId: string, now: Date): Promise<string | null> {
  const applied = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.vmId, vmId),
      eq(agentUpdateChange.purpose, "update"),
      eq(agentUpdateChange.status, "applied"),
      gte(agentUpdateChange.createdAt, new Date(now.getTime() - RUN_LOOKBACK_MS)),
    ),
    orderBy: [desc(agentUpdateChange.createdAt)],
    columns: { createdAt: true, updatedAt: true },
  });
  if (!applied) return null;
  return (applied.updatedAt ?? applied.createdAt).toISOString();
}

/**
 * How long after the code was accepted a run still counts as in flight with nothing reported.
 * Only covers the gap until the box's first answer — `getVmUpdate` is a live call, so that gap is
 * seconds, and past it the box's own phase is the better answer either way.
 */
const FIRST_REPORT_GRACE_MS = 2 * 60_000;

/**
 * Whether an agent's run is in flight: the box's own phase when it gave one, our record of the
 * confirmed change when it has not answered yet. Never the other way round: once the box says
 * `done` or `failed`, a change row still inside its grace window must not drag it back to
 * "updating".
 */
function agentRunInFlight(progress: AgentUpdateProgress | null, startedAt: string | null, now: Date): boolean {
  const freshlyStarted = !!startedAt && !progress && now.getTime() - Date.parse(startedAt) < FIRST_REPORT_GRACE_MS;
  return isRunningPhase(progress?.phase) || freshlyStarted;
}

/**
 * The same answer the agent's Software section gives, for a caller that only needs yes or no: the
 * "Update everything" plan (T-108).
 *
 * `applied` is where a confirmed change stays for good, so "has an applied row in the last day" does
 * not mean "is updating": the run behind it may have finished hours ago. This asks the box, and only
 * when there is a recent applied row, so a box nobody updated today costs no call.
 */
export async function agentUpdateInFlight(agent: VmRow, now: Date): Promise<boolean> {
  const startedAt = await runStartedAt(agent.id, now);
  if (!startedAt) return false;
  let progress: AgentUpdateProgress | null = null;
  if (agent.status === "running") {
    try {
      const live = await getVmUpdate(agent);
      progress = { phase: live.phase, detail: live.detail, ref: live.ref, at: live.at, reboot: live.reboot };
    } catch {
      // Unreachable: the grace window decides, as it does on the agent's page.
    }
  }
  return agentRunInFlight(progress, startedAt, now);
}

// ---- reads ----

export async function runGetAgentUpdate(
  organizationId: string,
  vmId: string,
  { readBox = true }: BoxReadOptions = {},
): Promise<AgentUpdateView> {
  const now = new Date();
  const agent = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)) });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });

  // Neither read needs the other's answer.
  const [pending, recent] = await Promise.all([
    openChange(vmId, now),
    db.query.agentUpdateChange.findMany({
      where: and(eq(agentUpdateChange.vmId, vmId), eq(agentUpdateChange.purpose, "update")),
      orderBy: [desc(agentUpdateChange.createdAt)],
      limit: 5,
    }),
  ]);

  // An agent the organization runs: there is no run to read on it (`getVmUpdate`), and Update needs
  // a firewall that sends the code for it. Its change rows carry how it went.
  if (agent.provider === "adopted") {
    const code = adoptedUpdateCode(await findOrgMitmBox(organizationId));
    const { billing } = await import("@/lib/billing/server");
    const unpaid = await billing.isStopped(organizationId);
    // Not while it waits for its pairing code (`creating`) or is stopped, nor after paid time: the
    // firewall would refuse it.
    // Nor once its firewall no longer lists it (F3): it would answer "no agent paired under that id".
    const unpaired = !!agent.adoption?.unpairedAt;
    const supported = code && !unpaid && agent.status === "running" && !unpaired;
    const { adoptedReleaseVersion } = await import("@/app/(vm)/lib/adopted-release.server");
    return {
      supported,
      boxRead: "ok",
      progress: null,
      updating: !!pending,
      startedAt: null,
      // Against the release the machine last reported: never one older, nor the same (byoc.md).
      available: supported ? adoptedAvailable(await adoptedReleaseVersion(), agent.adoption?.version) : null,
      pending: pending ? changeView(pending, now) : null,
      recent: recent.map((r) => changeView(r, now)),
      offReason: !code ? ADOPTED_UPDATE_NEEDS_FIREWALL_LINE : unpaid ? ADOPTED_UPDATE_UNPAID_LINE : unpaired ? ADOPTED_UNPAIRED_UPDATE_LINE : null,
      // The machine's answer, or a refusal before it reached the machine (the firewall, the
      // vm-agent), whichever is newer (F2): a failed change is said, not only Update again.
      outcome: pending ? null : adoptedOutcomeWithChange(agent.adoption?.lastUpdate, recent[0]),
      newerOnly: true,
    };
  }

  // A box that predates in-place updates has no pin and can only be rebuilt; say so rather than
  // offering a button that will fail.
  //
  // `boxRead` is separate from `supported` on purpose. The box goes quiet in the middle of every
  // update — the run restarts the agent — and collapsing that to "unsupported" would make the
  // button and the progress line vanish at exactly the moment someone is watching them.
  let supported = false;
  // Nothing answers on a box that is not running, so that is an answer, not a deferral.
  let boxRead: BoxRead = agent.status === "running" && !readBox ? "deferred" : "unreachable";
  let progress: AgentUpdateProgress | null = null;
  if (agent.status === "running" && readBox) {
    try {
      const live = await getVmUpdate(agent);
      boxRead = "ok";
      supported = live.pinned === true;
      progress = { phase: live.phase, detail: live.detail, ref: live.ref, at: live.at, reboot: live.reboot };
    } catch {
      // Leave it unreachable; the client keeps whatever it last knew.
    }
  }

  // Not gated on `readBox`: this asks GitHub, not the box, and the answer is cached per branch, so
  // the "Update available" line can be on the page from the first paint rather than after a poll.
  const available = await updateAvailableFor(agent, now);

  const startedAt = await runStartedAt(vmId, now);
  const updating = agentRunInFlight(progress, startedAt, now);

  return {
    supported,
    boxRead,
    progress,
    updating,
    // Only while something is running. A start time next to a finished run would read as though it
    // were still going.
    startedAt: updating ? startedAt : null,
    available,
    pending: pending ? changeView(pending, now) : null,
    recent: recent.map((r) => changeView(r, now)),
  };
}

export async function runGetUpdateChange(organizationId: string, changeId: string): Promise<AgentUpdateChangeView> {
  const now = new Date();
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(eq(agentUpdateChange.purpose, "update"), eq(agentUpdateChange.id, changeId), eq(agentUpdateChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That update is gone." });
  return changeView(await expireIfDue(row, now), now);
}

// ---- writes ----

export async function runStartUpdate(organizationId: string, actor: Actor, vmId: string): Promise<{ changeId: string }> {
  requireManage(actor);
  const now = new Date();
  const agent = await requireAgent(organizationId, vmId);
  if (await openChange(vmId, now)) {
    throw new ORPCError("CONFLICT", { message: "This agent already has an update in progress. Finish or cancel it first." });
  }
  // A batch's rows are `applied`, so `openChange` does not see them; without this the per-box button
  // would start a second Ansible run on a box a batch is already installing (T-100).
  const { assertNotInLiveBatch } = await import("@/app/(vm)/lib/update-all.server");
  await assertNotInLiveBatch(organizationId, vmId, now);
  // An agent the organization runs: on the firewall's code, its firewall asks it to replace its
  // vm-agent with the release the console names (`adopted-update.propose`). OpenClaw itself is not
  // touched; it is updated the way it was installed (byoc.md). No backup and no snapshot: there are
  // none here.
  if (agent.provider === "adopted") return startAdoptedUpdate(organizationId, actor, agent, now);
  const box = await requireFirewall(organizationId, now);
  await requireFirewallCurrent(box, now);

  // An update is the one routine operation that runs new code as root on a box, so take a backup
  // first when the organisation has backups on. Best effort on purpose: an organisation whose
  // firewall cannot take one right now must still be able to patch its agents, and a failed backup
  // is logged rather than blocking. See `backupBeforeUpdate`.
  await backupBeforeUpdate(organizationId, agent, now);
  // Operators can ask for a whole-server snapshot before a box pulls new software (off by default —
  // `(vm)/lib/snapshot-hooks.ts`). Taken here, before the change row exists, so the image is of the
  // disk as it is now and so the guard against acting on a busy box does not trip over this change.
  await snapshotBeforeUpdate(vmId, actor.userId);

  const summary = `Update the software on ${agentLabel(agent)}`;
  const id = cuid();
  await db.insert(agentUpdateChange).values({
    id,
    organizationId,
    vmId,
    summary,
    status: "queued",
    requestedByUserId: actor.userId,
    createdAt: now,
  });

  // The payload names the box and nothing else. The firewall keeps no registry of the org's
  // agents, so it has to be told where to go — but never what to pull.
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "update.propose",
    payload: { changeId: id, agent: { vmId: agent.id, name: agentLabel(agent), hostname: agentHostname(agent) } },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(agentUpdateChange).set({ commandId: command.id }).where(eq(agentUpdateChange.id, id));
  await emit({
    type: "agent.update.proposed",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId: id, vmId, summary },
  });
  return { changeId: id };
}

async function startAdoptedUpdate(organizationId: string, actor: Actor, agent: AgentRow, now: Date): Promise<{ changeId: string }> {
  const box = await requireFirewall(organizationId, now);
  // An older firewall (Rust 1.10.0 and before) would call the agent's update with no code; this console never asks it to.
  if (!adoptedUpdateCode(box)) throw new ORPCError("PRECONDITION_FAILED", { message: ADOPTED_UPDATE_NEEDS_FIREWALL_LINE });
  // After paid time the firewall is handed only `agent.call` (byoc.md §12): the propose would wait unseen.
  const { billing } = await import("@/lib/billing/server");
  if (await billing.isStopped(organizationId)) throw new ORPCError("PRECONDITION_FAILED", { message: ADOPTED_UPDATE_UNPAID_LINE });
  const { adoptedReleaseVersion } = await import("@/app/(vm)/lib/adopted-release.server");
  const version = await adoptedReleaseVersion();
  if (!version) throw new ORPCError("PRECONDITION_FAILED", { message: "No release to update to could be read just now. Try again in a minute." });
  // Never an older release, nor the one it runs: the code would be spent on nothing (byoc.md).
  const installed = agent.adoption?.version ?? null;
  if (installed && adoptedAvailable(version, installed).state === "current") {
    throw new ORPCError("PRECONDITION_FAILED", { message: alreadyCurrentLine("agent", installed), data: { confirm: ALREADY_CURRENT_MARK } });
  }
  // Until the firewall answers with its own summary (`adopted_update.rs`), which names the agent as
  // its pairing record has it: the console's name is not sent.
  const summary = `Update to ${version}: ControlClaw's agent on ${agentLabel(agent)}`;
  const id = cuid();
  await db.insert(agentUpdateChange).values({ id, organizationId, vmId: agent.id, summary, status: "queued", requestedByUserId: actor.userId, createdAt: now });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "adopted-update.propose",
    payload: { changeId: id, version, agent: { vmId: agent.id } },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(agentUpdateChange).set({ commandId: command.id }).where(eq(agentUpdateChange.id, id));
  await emit({ type: "agent.update.proposed", organizationId, actorUserId: actor.userId, payload: { changeId: id, vmId: agent.id, summary } });
  return { changeId: id };
}

/**
 * The answer to an adopted box's update (`agent.call update` from an older firewall, for an agent;
 * `adopted.updated:<v>` for the firewall): settles its open change as applied or failed. `fromHost`:
 * the firewall named this change as the one it wrote the host's request for, so the change ran even
 * if the console last saw it waiting for its code, or let it expire meanwhile.
 */
export async function settleAdoptedUpdate(organizationId: string, changeId: string, ok: boolean, message: string | null, { fromHost = false } = {}): Promise<void> {
  const change = await db.query.agentUpdateChange.findFirst({ where: and(eq(agentUpdateChange.id, changeId), eq(agentUpdateChange.organizationId, organizationId)) });
  if (!change || change.purpose !== "update") return;
  // The firewall says its host ran this change: that holds over what the console last thought, a
  // cancel that came too late included.
  const from: AgentUpdateChangeStatus[] = fromHost ? [...OPEN_STATUSES, "expired", "cancelled"] : OPEN_STATUSES;
  if (!from.includes(change.status)) return;
  const status = ok ? "applied" : "failed";
  // Two beats can carry answers for one change: only the first to settle it writes and emits.
  const settled = await db
    .update(agentUpdateChange)
    .set({ status, error: ok ? null : message || "The update failed on the machine." })
    .where(and(eq(agentUpdateChange.id, change.id), inArray(agentUpdateChange.status, from)))
    .returning({ id: agentUpdateChange.id });
  if (settled.length === 0) return;
  const target = await db.query.vm.findFirst({ where: eq(vm.id, change.vmId), columns: { role: true } });
  await emit({
    type: `${target?.role === "mitm" ? "firewall" : "agent"}.update.${ok ? "started" : "failed"}`,
    organizationId,
    actorUserId: change.requestedByUserId,
    payload: { changeId: change.id, vmId: change.vmId, summary: change.summary, sentVia: change.sentVia, tofu: change.tofu, error: ok ? null : message },
  });
}

export async function runConfirmUpdate(organizationId: string, actor: Actor, changeId: string, code: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(eq(agentUpdateChange.purpose, "update"), eq(agentUpdateChange.id, changeId), eq(agentUpdateChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That update is gone." });
  const live = await expireIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That update isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);
  const action = (await isAdoptedVm(live.vmId)) ? "adopted-update.confirm" : "update.confirm";

  // The firewall is the one checking the code; sending a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === action && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }

  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action,
    payload: { changeId, vmId: live.vmId },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelUpdate(organizationId: string, actor: Actor, changeId: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(eq(agentUpdateChange.purpose, "update"), eq(agentUpdateChange.id, changeId), eq(agentUpdateChange.organizationId, organizationId)),
  });
  if (!row) return { ok: true };
  const adopted = await isAdoptedVm(row.vmId);
  if (row.status === "running" || (adopted && (await codeBeingChecked(organizationId, changeId, now)))) throw new ORPCError("BAD_REQUEST", { message: RUNNING_CANNOT_CANCEL });
  if (OPEN_STATUSES.includes(row.status)) {
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.id, changeId));
    // Best effort: the firewall drops its pending code, but the change is cancelled either way.
    const box = await findOrgMitmBox(organizationId);
    if (box) {
      await queueFirewallCommand({
        organizationId,
        mitmVmId: box.id,
        action: adopted ? "adopted-update.cancel" : "update.cancel",
        payload: { changeId, vmId: row.vmId },
        requestedByUserId: actor.userId,
        now,
      }).catch(() => undefined);
    }
  }
  return { ok: true };
}

/** Cancel on an update its machine is already installing, or whose code is being checked. */
export const RUNNING_CANNOT_CANCEL = "Your machine is already installing this update, or your code is being checked. It cannot be stopped from here.";

/**
 * An adopted box's update whose code went to the firewall and has no answer yet (`adopted-update.confirm`
 * queued or sent): a right code starts the update before a cancel could reach the firewall.
 */
export async function codeBeingChecked(organizationId: string, changeId: string, now: Date): Promise<boolean> {
  const box = await findOrgMitmBox(organizationId);
  if (!box) return false;
  // `listOpenCommands` lets a command the firewall never answered go first (two minutes).
  const open = await listOpenCommands(box.id, now);
  return open.some((c) => c.action === "adopted-update.confirm" && c.payload.changeId === changeId);
}

/**
 * Whether an adopted box's code went to the firewall and no answer came back (`adopted-update.confirm`
 * handed out, with no result): the firewall may have started the update and restarted before it could
 * say so. Such a change is not let go when its code's time runs out: it waits for the host's answer.
 */
async function codeReachedFirewall(changeId: string): Promise<boolean> {
  const confirm = await db.query.firewallCommand.findFirst({
    where: and(
      eq(firewallCommand.action, "adopted-update.confirm"),
      isNotNull(firewallCommand.sentAt),
      isNull(firewallCommand.result),
      sql`${firewallCommand.payload}->>'changeId' = ${changeId}`,
    ),
    columns: { id: true },
  });
  return !!confirm;
}

// ---- the firewall reporting back ----

/** Whether `vmId` is a machine the organization runs (BYOC). */
async function isAdoptedVm(vmId: string): Promise<boolean> {
  const row = await db.query.vm.findFirst({ where: eq(vm.id, vmId), columns: { provider: true } });
  return row?.provider === "adopted";
}

/**
 * Which box a command's answer is about has to match the change it settles. Agent updates and
 * firewall updates share one table, so without this a `firewall-update.` result could settle an
 * agent's update and an `update.` result the firewall's: a mis-route, or a command whose changeId
 * was tampered with, would land on the wrong box's change. An `adopted-update.` command names its
 * agent (`agent.vmId` on propose, `vmId` on confirm and cancel); with none it is the firewall's.
 */
export function resultIsFor(row: Pick<FirewallCommandRow, "action" | "payload">, changeVmId: string, firewallId: string): boolean {
  if (row.action.startsWith("adopted-update.")) {
    const agent = row.payload.agent as { vmId?: unknown } | undefined;
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : typeof agent?.vmId === "string" ? agent.vmId : null;
    return (vmId ?? firewallId) === changeVmId;
  }
  return row.action.startsWith("firewall-update.") === (changeVmId === firewallId);
}

export async function onUpdateCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = (row.result ?? {}) as { status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command payload, not the result: a handler that threw reports no data at all, and
  // reading it from there would silently drop the failure and leave the change hanging.
  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;

  const change = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) });
  if (!change || change.organizationId !== box.organizationId) return;
  // Which box the change is about has to match which command answered (`resultIsFor`).
  if (change.purpose !== "update") return;
  if (!resultIsFor(row, change.vmId, box.id)) return;
  if (!OPEN_STATUSES.includes(change.status)) return; // cancelled meanwhile

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof agentUpdateChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | null = null;

  switch (result.status) {
    // An adopted firewall's host took the update after the code (`adopted-update.confirm`). Open
    // until its outcome comes as `adopted.updated:<version>` (`onAdoptedUpdateResult`), which emits.
    case "running":
      if (!row.action.startsWith("adopted-update.")) {
        set.status = "failed";
        set.error = result.message || "The firewall couldn’t start the update";
        outcome = "failed";
        break;
      }
      set.status = "running";
      set.tofu = data.tofu === true;
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : change.sentVia;
      set.error = null;
      break;
    case "applied":
      set.status = "applied";
      set.tofu = data.tofu === true;
      set.error = null;
      outcome = "applied";
      break;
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
        set.error = "Too many wrong codes. Start the update again.";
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
      set.error = result.message || "The firewall couldn’t start the update";
      outcome = "failed";
  }
  // Only while still open: another beat (the host's answer) may have settled it since it was read.
  const written = await db
    .update(agentUpdateChange)
    .set(set)
    .where(and(eq(agentUpdateChange.id, change.id), inArray(agentUpdateChange.status, OPEN_STATUSES)))
    .returning({ id: agentUpdateChange.id });
  if (written.length === 0) return;
  if (outcome !== "applied" && outcome !== "failed") return;
  // An agent you run whose vm-agent refused for want of its update unit: its page says how to set
  // it up (F1), from now on and not only next to this failure.
  const block = outcome === "failed" && change.vmId !== box.id ? updateBlockOf(set.error) : null;
  if (block) {
    const { patchAdoption } = await import("@/app/(vm)/lib/adopt.server");
    await patchAdoption(change.vmId, { updateBlocked: block }, { where: eq(vm.provider, "adopted") });
  }

  // Same table, same round trip, but an org reading its activity feed wants to see the difference
  // between one agent restarting and its whole firewall going down. The role of the box being
  // updated is the only thing that differs — `box` here is the firewall in both cases.
  const target = await db.query.vm.findFirst({ where: eq(vm.id, change.vmId), columns: { role: true } });
  const kind = target?.role === "mitm" ? "firewall" : "agent";

  await emit({
    type: `${kind}.update.${outcome === "applied" ? "started" : "failed"}`,
    organizationId: box.organizationId,
    actorUserId: change.requestedByUserId,
    payload: {
      changeId: change.id,
      vmId: change.vmId,
      summary,
      sentVia: set.sentVia ?? change.sentVia,
      tofu: set.tofu ?? false,
      error: set.error ?? null,
    },
  });
}
