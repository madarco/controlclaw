import "server-only";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, type vm, type VmUpdateState } from "@/lib/db/schema/vm";
type VmRow = typeof vm.$inferSelect;
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import {
  OPEN_STATUSES,
  RUNNING_CANNOT_CANCEL,
  codeBeingChecked,
  changeView,
  expireIfDue,
  openChange,
  requireFirewall,
  type Actor,
} from "@/app/(agents)/lib/agent-update.server";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand } from "./firewall-commands.server";
import { FIREWALL_REACHABLE_MS } from "./firewall.schema";
import type { FirewallHeartbeat } from "./firewall.schema";
import { snapshotBeforeUpdate } from "@/app/(vm)/lib/snapshot-hooks";
import { updateAvailableFor } from "@/app/(vm)/lib/update-available.server";
import { isRunningPhase } from "@/app/(vm)/lib/update-lines";
import type { FirewallUpdateChangeView, FirewallUpdateView } from "./firewall-update.schema";

/**
 * Updating the org firewall in place, control-plane side (`docs/features/firewall.md`).
 *
 * The same round trip as an agent update — propose, code, confirm — pointed at the one box that
 * could previously only be replaced. Rebuilding the firewall nulls `vmPublicKey`/`mitmCaCert`
 * (`provisioning.ts`), which breaks the TOFU pin of every agent in the org, so being able to fix
 * it in place is what keeps that operation off the table.
 *
 * Bookkeeping is `(agents)/lib/agent-update.server.ts` reused, not copied: the firewall has a `vm`
 * row like any box, so `agent_update_change` fits with no migration and no new table. Three things
 * differ and all three live here:
 *
 *   - the commands are `firewall-update.*`, which MUST stay distinct from `update.*` so the
 *     firewall applies to itself rather than trying to reach an agent;
 *   - the permission is `manageFirewall`, not `manageAgents`;
 *   - progress arrives on the heartbeat instead of `getVmUpdate` — `callVmAgent` builds
 *     `https://${agentHostname(vm)}` and a firewall box has no hostname.
 *
 * The queue entry is deliberately NOT exclusive: a self-update takes minutes, and locking out
 * Start/Stop/Restart for that whole time would take away the controls someone needs if it goes
 * wrong.
 */

/**
 * How long an applied update that has reported nothing still counts as running. Short on purpose:
 * this is the window in which the console refuses to reboot the box, and a launch that never
 * became a run leaves no other trace here. The box's own agent reports `failed` after two minutes
 * of silence (`self-update.ts`), so this only has to cover the gap until the first beat lands.
 */
const FIRST_REPORT_GRACE_MS = 5 * 60_000;

/** A run that has stopped reporting for this long is not still running, whatever it last said. */
const REPORT_STALE_MS = 45 * 60_000;

/**
 * Past this much silence a run is no longer having a normal quiet window. It still counts as in
 * flight — the box has not said it finished — but the console stops withholding the rebuild,
 * because a half-applied role is now the likelier problem than an update that needs patience.
 */
const UPDATE_STALL_MS = 15 * 60_000;

/**
 * How far back an `applied` change is still taken to describe a run. Nothing legitimate reports
 * for anything like this long; the bound keeps an ancient row from making a box that happens to
 * report a running phase look like it is mid-update.
 */
const RUN_LOOKBACK_MS = 24 * 60 * 60_000;

function requireManage(actor: Actor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageFirewall")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to update the firewall." });
  }
}

const SUMMARY = "Update the software on your firewall";

async function requireBox(organizationId: string) {
  const box = await findOrgMitmBox(organizationId);
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no firewall box." });
  return box;
}

/**
 * True while this firewall has an update in flight. `firewall.rpc.ts` uses it to stop the recovery
 * button offering a reboot: the box stops beating 30s into every run, and rebooting a box in the
 * middle of its own Ansible run is the worst thing this feature could cause.
 */
export async function firewallUpdateInFlight(box: { id: string; updateState?: VmUpdateState | null }, now: Date): Promise<boolean> {
  return (await firewallRunState(box, now)).updating;
}

/**
 * Whether a run is happening, and whether the stored progress belongs to it. The second half
 * matters for the same reason as the first: `update.json` keeps the previous run's `done` until
 * the new run overwrites it, so a page showing it unfiltered would say "Up to date." in the
 * middle of an update.
 */
export async function firewallRunState(
  box: { id: string; updateState?: VmUpdateState | null },
  now: Date,
): Promise<{ updating: boolean; progressIsCurrent: boolean; stalled: boolean; startedAt: string | null }> {
  // A run exists only once a change was APPLIED. A change merely proposed or waiting for a code
  // has started nothing, and treating it as a run would withhold recovery for the code's whole
  // ten-minute life while the box sat there doing nothing.
  const applied = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.vmId, box.id),
      eq(agentUpdateChange.purpose, "update"),
      eq(agentUpdateChange.status, "applied"),
      gte(agentUpdateChange.createdAt, new Date(now.getTime() - RUN_LOOKBACK_MS)),
    ),
    orderBy: [desc(agentUpdateChange.createdAt)],
  });
  if (!applied) return { updating: false, progressIsCurrent: true, stalled: false, startedAt: null };
  const began = applied.updatedAt ?? applied.createdAt;
  const startedAt = began.getTime();

  // `updateState.at` is stamped HERE, on the same clock as the change, and within a single beat
  // the results loop (which marks the change applied) runs before the update field is stored. So
  // "did this beat land after the run started" is an exact question with an exact answer —
  // unlike comparing the box's own `progress.at`, which is written before the beat is even sent
  // and on a machine whose clock is not ours. That comparison made the FIRST report of every run
  // look like it predated the run, which hid the progress line and quietly handed the guard over
  // to a five-minute timer while ansible-pull was still going.
  //
  // What this leans on is that the box does not report a previous run's outcome once it has
  // launched a new one — see `SelfUpdateService.status()`, which answers `resolving` from the
  // moment of launch until the state file catches up.
  const stored = box.updateState ?? null;
  const storedAt = stored?.at ? Date.parse(stored.at) : NaN;
  const progress = stored?.progress ?? null;
  const forThisRun = Number.isFinite(storedAt) && storedAt >= startedAt;
  const fresh = Number.isFinite(storedAt) && now.getTime() - storedAt < REPORT_STALE_MS;

  if (forThisRun && progress) {
    if (isRunningPhase(progress.phase)) {
      // A box that died mid-run leaves `running` in the database forever; without the age-out the
      // console would refuse every recovery action for good, with "give it time to report in".
      return {
        updating: fresh,
        progressIsCurrent: fresh,
        stalled: fresh && now.getTime() - storedAt > UPDATE_STALL_MS,
        startedAt: began.toISOString(),
      };
    }
    return { updating: false, progressIsCurrent: true, stalled: false, startedAt: null };
  }
  // Nothing reported for this run yet: the first beat has not landed, or the box went quiet at
  // once. Cover the gap, briefly — it is shorter than UPDATE_STALL_MS, so nothing is ever both
  // in flight and stalled on this path.
  const inGrace = now.getTime() - startedAt < FIRST_REPORT_GRACE_MS;
  return { updating: inGrace, progressIsCurrent: false, stalled: false, startedAt: inGrace ? began.toISOString() : null };
}

// ---- reads ----

export async function runGetFirewallUpdate(organizationId: string, actor: Actor): Promise<FirewallUpdateView> {
  // A read, but not a harmless one: `sentVia` names the channel and the person the confirmation
  // code was sent to. Same gate as the page it feeds.
  requireManage(actor);
  const now = new Date();
  const box = await findOrgMitmBox(organizationId);
  if (!box) {
    return { supported: false, reachable: false, updating: false, progress: null, startedAt: null, available: null, pending: null, recent: [] };
  }

  const pending = await openChange(box.id, now);
  const recent = await db.query.agentUpdateChange.findMany({
    where: and(eq(agentUpdateChange.vmId, box.id), eq(agentUpdateChange.purpose, "update")),
    orderBy: [desc(agentUpdateChange.createdAt)],
    limit: 5,
  });

  // `reachable` is separate from `supported` on purpose, for the same reason it is on an agent:
  // the box goes quiet in the middle of every update, and collapsing that to "unsupported" would
  // make the button and the progress line vanish at the moment someone is watching them.
  const state = box.updateState ?? null;
  const reachable = !!box.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS;
  // One source of truth for "a run is happening", shared with the recovery guard — the console
  // must not think an update is over while the server refuses to reboot the box, or the reverse.
  const run = await firewallRunState(box, now);

  // Asks GitHub rather than the box, and cached per branch — so this is the same lookup the agent
  // pages make and usually costs nothing.
  const available = await updateAvailableFor(box, now);

  // A firewall the organization runs updates through its host's unit, on its own code: without the
  // unit, or on a release that cannot send the code, there is no Update.
  if (box.provider === "adopted") {
    const { billing } = await import("@/lib/billing/server");
    const supported = box.adoption?.updater === true && adoptedUpdateCode(box) && !(await billing.isStopped(organizationId));
    const { adoptedReleaseVersion } = await import("@/app/(vm)/lib/adopted-release.server");
    const adoptedAvail = adoptedAvailable(supported ? await adoptedReleaseVersion() : null, firewallRelease(box.adoption), { reported: firewallReportsRelease(box.adoption) });
    return {
      supported,
      reachable,
      updating: !!pending,
      progress: null,
      startedAt: null,
      available: supported ? adoptedAvail : null,
      pending: pending ? changeView(pending, now) : null,
      recent: recent.map((r) => changeView(r, now)),
      // The host's answer, or a later refusal that never reached it (F2).
      outcome: pending ? null : adoptedOutcomeWithChange(box.adoption?.lastUpdate, recent[0]),
      newerOnly: true,
    };
  }
  return {
    supported: state?.supported === true,
    reachable,
    updating: run.updating,
    progress: run.progressIsCurrent ? (state?.progress ?? null) : null,
    startedAt: run.updating ? run.startedAt : null,
    available,
    pending: pending ? changeView(pending, now) : null,
    recent: recent.map((r) => changeView(r, now)),
  };
}

/**
 * Agent updates and firewall updates share `agent_update_change`, so every lookup here has to say
 * which box it means. Without the `vmId` clause an agent's changeId handed to `firewallUpdate.*`
 * would reach the firewall, whose self-update scope does not hold that proposal, and the answer
 * would settle the AGENT's in-flight update as expired — or cancel it outright.
 */
async function findFirewallChange(organizationId: string, changeId: string) {
  const box = await findOrgMitmBox(organizationId);
  if (!box) return null;
  const row = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.purpose, "update"),
      eq(agentUpdateChange.id, changeId),
      eq(agentUpdateChange.organizationId, organizationId),
      eq(agentUpdateChange.vmId, box.id),
    ),
  });
  return row ? { box, row } : null;
}

export async function runGetFirewallUpdateChange(organizationId: string, actor: Actor, changeId: string): Promise<FirewallUpdateChangeView> {
  requireManage(actor);
  const now = new Date();
  const found = await findFirewallChange(organizationId, changeId);
  if (!found) throw new ORPCError("NOT_FOUND", { message: "That update is gone." });
  return changeView(await expireIfDue(found.row, now), now);
}

// ---- writes ----

export async function runStartFirewallUpdate(organizationId: string, actor: Actor): Promise<{ changeId: string }> {
  requireManage(actor);
  const now = new Date();
  const box = await requireBox(organizationId);
  if (await openChange(box.id, now)) {
    throw new ORPCError("CONFLICT", { message: "Your firewall already has an update in progress. Finish or cancel it first." });
  }
  // A firewall the organization runs: on the firewall's code, it asks its host's update unit for the
  // release the console names (`adopted-update.propose {version}`, byoc.md).
  if (box.provider === "adopted") return startAdoptedFirewallUpdate(organizationId, actor, box, now);
  // Same reason as on an agent: a batch running this box leaves an `applied` row, which `openChange`
  // does not see (T-100).
  const { assertNotInLiveBatch } = await import("@/app/(vm)/lib/update-all.server");
  await assertNotInLiveBatch(organizationId, box.id, now);
  await requireFirewall(organizationId, now);

  // Same hook as an agent update, on the firewall's own box. Off by default; see
  // `(vm)/lib/snapshot-hooks.ts`.
  await snapshotBeforeUpdate(box.id, actor.userId);

  const id = cuid();
  await db.insert(agentUpdateChange).values({
    id,
    organizationId,
    vmId: box.id,
    summary: SUMMARY,
    status: "queued",
    requestedByUserId: actor.userId,
    createdAt: now,
  });

  // The payload names nothing but the change. There is no box to point at — the firewall applies
  // this to itself — and no repo or ref, which it reads off its own disk.
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "firewall-update.propose",
    payload: { changeId: id },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(agentUpdateChange).set({ commandId: command.id }).where(eq(agentUpdateChange.id, id));
  await emit({
    type: "firewall.update.proposed",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId: id, vmId: box.id, summary: SUMMARY },
  });
  return { changeId: id };
}

/** The host's update unit missing (the beat's `adopted.updater` false): why Update is off. */
import { ADOPTED_NO_UPDATER_LINE, ADOPTED_UPDATE_NEEDS_FIREWALL_LINE, ADOPTED_UPDATE_UNPAID_LINE, adoptedAvailable, adoptedOutcomeWithChange, adoptedUpdateCode, adoptedUpdateOutcome, ALREADY_CURRENT_MARK, alreadyCurrentLine, firewallRelease, firewallReportsRelease, releaseVersionOf, updateOutcomeOf, updateReason } from "@/app/(vm)/lib/adopted";
export const ADOPTED_NO_UPDATER = ADOPTED_NO_UPDATER_LINE;

async function startAdoptedFirewallUpdate(organizationId: string, actor: Actor, box: VmRow, now: Date): Promise<{ changeId: string }> {
  if (box.adoption?.updater !== true) throw new ORPCError("PRECONDITION_FAILED", { message: ADOPTED_NO_UPDATER });
  // An older firewall (Rust 1.10.0 and before) would take `adopted.update` with no code; this console never sends it.
  if (!adoptedUpdateCode(box)) throw new ORPCError("PRECONDITION_FAILED", { message: ADOPTED_UPDATE_NEEDS_FIREWALL_LINE });
  // After paid time the firewall is handed only `agent.call` (byoc.md §12): the propose would wait unseen.
  const { billing } = await import("@/lib/billing/server");
  if (await billing.isStopped(organizationId)) throw new ORPCError("PRECONDITION_FAILED", { message: ADOPTED_UPDATE_UNPAID_LINE });
  const { assertNotInLiveBatch } = await import("@/app/(vm)/lib/update-all.server");
  await assertNotInLiveBatch(organizationId, box.id, now);
  await requireFirewall(organizationId, now);
  const { adoptedReleaseVersion } = await import("@/app/(vm)/lib/adopted-release.server");
  const version = await adoptedReleaseVersion();
  if (!version) throw new ORPCError("PRECONDITION_FAILED", { message: "No release to update to could be read just now. Try again in a minute." });
  // Never an older release, nor the one it runs: the code would be spent on nothing (byoc.md).
  // Refused only on the firewall's own word (its beat): a release an older answer named may be stale.
  const installed = firewallReportsRelease(box.adoption) ? firewallRelease(box.adoption) : null;
  if (installed && adoptedAvailable(version, installed).state === "current") {
    throw new ORPCError("PRECONDITION_FAILED", { message: alreadyCurrentLine("firewall", installed), data: { confirm: ALREADY_CURRENT_MARK } });
  }
  const id = cuid();
  // The firewall writes the same summary into the code's message (`adopted_update.rs`).
  const summary = `Update to ${version}: the software on your firewall`;
  await db.insert(agentUpdateChange).values({ id, organizationId, vmId: box.id, summary, status: "queued", requestedByUserId: actor.userId, createdAt: now });
  const command = await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "adopted-update.propose", payload: { changeId: id, version }, requestedByUserId: actor.userId, now });
  await db.update(agentUpdateChange).set({ commandId: command.id }).where(eq(agentUpdateChange.id, id));
  await emit({ type: "firewall.update.proposed", organizationId, actorUserId: actor.userId, payload: { changeId: id, vmId: box.id, summary } });
  return { changeId: id };
}

/**
 * An adopted firewall's update as an older firewall (Rust 1.10.0 and before) answered `adopted.update` (a command queued before
 * this console): `running` (its host took it) or a refusal. The outcome comes later as
 * `adopted.updated:<version>`, applied or failed, after either kind of command.
 */
export async function onAdoptedUpdateResult(
  box: VmRow,
  result: { command_id: string; ok: boolean; status: string; message?: string; data?: Record<string, unknown> | null },
  row: { payload: Record<string, unknown> } | null,
): Promise<void> {
  const { settleAdoptedUpdate } = await import("@/app/(agents)/lib/agent-update.server");
  if (row) {
    // The command's own answer: `running` leaves the change open for the outcome.
    if (result.ok && result.status === "running") return;
    if (typeof row.payload.changeId === "string") await settleAdoptedUpdate(box.organizationId, row.payload.changeId, false, result.message ?? null);
    return;
  }
  // Only an adopted firewall has a host update unit that answers: a created one never gets an
  // `adoption` record, whatever a result names (REVIEW-890 #3).
  if (box.provider !== "adopted") return;
  const ok = result.ok && result.status === "applied";
  const message = result.message ?? null;
  // The host's answer, whatever change it settles (one written by hand on the machine too): the
  // Firewall page shows it, "Already on 0.15.0" included (byoc.md).
  const { patchAdoption } = await import("@/app/(vm)/lib/adopt.server");
  // `data.outcome` from a firewall on 0.15.1 or later (PR 888); absent before, and then read from `ok`.
  const answered = releaseVersionOf(result.command_id.slice("adopted.updated:".length));
  const outcome = updateOutcomeOf(result.data?.outcome);
  await patchAdoption(box.id, {
    lastUpdate: { version: answered, ok, message: updateReason(message), at: new Date().toISOString(), ...(outcome ? { outcome } : {}) },
    // The release a successful answer named, kept when a later update fails (REVIEW-890 #6).
    ...(ok && answered ? { answeredRelease: answered } : {}),
  });
  // `adopted.updated:<version>` names the change the firewall wrote the request for, after its code
  // or on first use. That change is settled whatever the console last heard: the `running` answer is
  // lost when the host restarts the firewall before the next beat, and the code's expiry may have
  // passed meanwhile. A request written by hand on the machine names no change.
  const changeId = typeof result.data?.changeId === "string" ? result.data.changeId : null;
  if (changeId) {
    const change = await db.query.agentUpdateChange.findFirst({
      where: and(eq(agentUpdateChange.id, changeId), eq(agentUpdateChange.vmId, box.id), eq(agentUpdateChange.purpose, "update")),
      columns: { id: true },
    });
    if (change) await settleAdoptedUpdate(box.organizationId, change.id, ok, message, { fromHost: true });
    return;
  }
  const version = result.command_id.slice("adopted.updated:".length);
  // An update a console before the code queued (`adopted.update`, the old summary): its own command
  // went to the firewall, so the host's answer for that release is its outcome, whichever beat brings
  // it (the first beat after the restart still reads this firewall as one without the code) and even
  // after it ran past the command's two minutes. One-time, while such changes are at most a day old.
  const legacy = await db.query.agentUpdateChange.findFirst({
    where: and(
      eq(agentUpdateChange.vmId, box.id),
      eq(agentUpdateChange.purpose, "update"),
      inArray(agentUpdateChange.status, ["queued", "expired"]),
      eq(agentUpdateChange.summary, `Update your firewall to ${version}`),
      gte(agentUpdateChange.createdAt, new Date(Date.now() - LEGACY_LOOKBACK_MS)),
    ),
    orderBy: [desc(agentUpdateChange.createdAt)],
  });
  if (legacy?.commandId) {
    const command = await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.id, legacy.commandId), eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "adopted.update")),
      columns: { id: true },
    });
    if (command) {
      await settleAdoptedUpdate(box.organizationId, legacy.id, ok, message, { fromHost: true });
      return;
    }
  }
  // Anything else names no change: a request written by hand on the machine. Nothing to settle. (An
  // older firewall never takes `adopted-update.*`, so it has no other change to settle.)
}

/** How old a change queued as `adopted.update`, before the code, may be and still be settled. */
const LEGACY_LOOKBACK_MS = 24 * 60 * 60_000;

export async function runConfirmFirewallUpdate(organizationId: string, actor: Actor, changeId: string, code: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const found = await findFirewallChange(organizationId, changeId);
  if (!found) throw new ORPCError("NOT_FOUND", { message: "That update is gone." });
  const live = await expireIfDue(found.row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That update isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);
  const action = box.provider === "adopted" ? "adopted-update.confirm" : "firewall-update.confirm";

  // The firewall is the one checking the code; sending a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === action && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }

  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action,
    payload: { changeId },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelFirewallUpdate(organizationId: string, actor: Actor, changeId: string): Promise<{ ok: true }> {
  requireManage(actor);
  const now = new Date();
  const found = await findFirewallChange(organizationId, changeId);
  if (!found) return { ok: true };
  const row = found.row;
  if (row.status === "running" || (found.box.provider === "adopted" && (await codeBeingChecked(organizationId, changeId, now)))) throw new ORPCError("BAD_REQUEST", { message: RUNNING_CANNOT_CANCEL });
  if (OPEN_STATUSES.includes(row.status)) {
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.id, changeId));
    // Best effort: the firewall drops its pending code, but the change is cancelled either way.
    const box = await findOrgMitmBox(organizationId);
    if (box) {
      await queueFirewallCommand({
        organizationId,
        mitmVmId: box.id,
        action: box.provider === "adopted" ? "adopted-update.cancel" : "firewall-update.cancel",
        payload: { changeId },
        requestedByUserId: actor.userId,
        now,
      }).catch(() => undefined);
    }
  }
  return { ok: true };
}

// ---- the box reporting back ----

/**
 * What the last beat said about self-updating, or null when the box said nothing about it (an
 * agent build older than this feature). Folded into the beat's existing `vm` write, so it costs
 * no extra query.
 *
 * `supported` is taken from the feature flag rather than inferred: the box only advertises
 * `self_update` when the pin is actually on its disk, so this means "the Update button will work".
 */
export function updateStateFromBeat(beat: FirewallHeartbeat, now: Date): VmUpdateState | null {
  if (!beat.features && !beat.update) return null;
  return {
    supported: beat.features?.includes("self_update") === true,
    updateAll: beat.features?.includes("update_all") === true,
    autoUpdate: beat.features?.includes("auto_update") === true,
    applyCode: beat.features?.includes("templates_code") === true,
    skillsApply: beat.features?.includes("skills_apply") === true,
    notesApply: beat.features?.includes("notes_apply") === true,
    applyOverwrite: beat.features?.includes("apply_overwrite") === true,
    templateCheck: beat.features?.includes("template_check_v1") === true,
    boundTokens: beat.features?.includes("bound_tokens") === true,
    updateTofu: beat.features?.includes("update_tofu") === true,
    adoptedUpdateCode: beat.features?.includes("adopted_update_code") === true,
    autoApprove: beat.features?.includes("auto_approve") === true,
    tailnetServe: beat.features?.includes("tailnet_serve") === true,
    autoApproveRules: beat.auto_approve ?? null,
    autoUpdateConfirmedAt: beat.auto_update?.confirmedAt ?? null,
    progress: beat.update ?? null,
    at: now.toISOString(),
  };
}
