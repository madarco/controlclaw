import "server-only";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import {
  updateBatch,
  updateBatchItem,
  type UpdateBatch,
  type UpdateBatchItem,
  type UpdateBatchItemState,
  type UpdateBatchStatus,
} from "@/lib/db/schema/update-all";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { agentKillBadges } from "@/app/(kill)/lib/kill-switch.server";
import { backupBeforeUpdate } from "@/app/(backups)/lib/backups.server";
import { snapshotBeforeUpdate } from "@/app/(vm)/lib/snapshot-hooks";
import { agentUpdateInFlight, requireFirewall, type Actor } from "@/app/(agents)/lib/agent-update.server";
import { firewallRunState } from "@/app/(mitm)/lib/firewall-update.server";
import { autoUpdateCandidate, updateAvailableForMany, upstreamCheckedAt } from "./update-available.server";
import { autoSkipFor, type AutoCandidate } from "./auto-update-guard";
import { parseBoxSoftware, releaseLabel, softwareView } from "./software.schema";
import { recordVmSoftware } from "./software.server";
import { getVmStatus } from "./vm-command";
import { isRunningPhase } from "./update-lines";
import { backup } from "@/lib/db/schema/backups";
import { updateSettings } from "./auto-update.server";
import { canStartAutoItem, inUpdateWindow } from "@/lib/update-window";
import { UNKNOWN_AVAILABLE, type UpdateAvailableView } from "./update-available";
import { nobodyGetsCodes } from "@/app/(mitm)/lib/no-recipients";
import {
  SKIP_REASON_TEXT,
  UPDATE_BATCH_STUCK_MS,
  landedOnTarget,
  wouldUpdate,
  countNewer,
  type SettleTarget,
  type UpdateBatchItemView,
  type UpdateBatchView,
  type UpdatePlanRow,
  type UpdatePlanView,
  type UpdateSkipReason,
} from "./update-all.schema";

/**
 * Updating a whole organization in one go, control-plane side (`docs/features/agent-updates.md`).
 *
 * Three parts, in the order they happen:
 *
 *   1. **The plan** (`runGetUpdatePlan`) — a read. Every box in the org, what it runs, what it
 *      would get, and whether it can be done at all. Recomputed each time rather than stored: every
 *      input to it moves on its own.
 *   2. **The consent round trip** (`runStartUpdateAll` / `runConfirmUpdateAll`) — one proposal, one
 *      code, for the whole set. The firewall writes the summary and holds the code, exactly as it
 *      does for one box; what is new is that its summary names every box and its grant covers them
 *      all (`rust/bins/mitm-agent/src/core/update_all.rs` has the zero-trust argument).
 *   3. **The run** (`runUpdateBatchWorkflow`) — durable, because it outlives the request that asked
 *      for it by tens of minutes. The firewall goes first and the agents wait for it, because they
 *      fetch their packages through it. Written with injected `step` functions so the DB-backed
 *      test drives the identical sequence with plain `await`s, the way `resize.server.ts` does.
 *
 * It does not add a fourth copy of the per-box bookkeeping. When the workflow starts a box it
 * writes an ordinary `agent_update_change` row for that box, `applied`, so every existing read —
 * the agent page's "Updating… started 14:32", `firewallRunState`, the guard that withholds a reboot
 * mid-run — works on a batch's runs with no change at all, and the Activity feed gets the per-box
 * lines it already knows how to draw.
 */

type VmRow = typeof vm.$inferSelect;
type AgentRow = VmRow & { config?: { metadata: unknown } | null };

function agentLabel(row: AgentRow): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

export const OPEN_BATCH_STATUSES: UpdateBatchStatus[] = ["queued", "awaiting_code", "running"];

/** The states a row is still moving through. Anything else is settled. */
const LIVE_ITEM_STATES: UpdateBatchItemState[] = ["queued", "backing_up", "updating"];

/**
 * How far back a box's own `applied` update still counts as a run in flight, for the `busy` skip.
 * The same bound `agent-update.server.ts` and `firewall-update.server.ts` use, and for the same
 * reason: nothing legitimate runs this long, and without it one ancient row would make a box
 * permanently unavailable to a batch.
 */
const RUN_LOOKBACK_MS = 24 * 60 * 60_000;

function requireManage(actor: Actor): void {
  // Both permissions, because a batch does both. An admin who may update agents but not the
  // firewall gets the per-box buttons and not this one — rather than a batch that silently leaves
  // the firewall out, which is the box whose version the agents' updates depend on.
  if (!hasPermission(actor.memberRole as MemberRole, "manageAgents") || !hasPermission(actor.memberRole as MemberRole, "manageFirewall")) {
    throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to update this organization’s boxes." });
  }
}

// ---- views ----

export function batchItemView(row: UpdateBatchItem): UpdateBatchItemView {
  return {
    id: row.id,
    vmId: row.vmId,
    role: row.role === "mitm" ? "mitm" : row.role === "gbrain" ? "gbrain" : "openclaw",
    name: row.name,
    position: row.position,
    state: row.state,
    skipReason: row.skipReason,
    error: row.error,
    fromCommit: row.fromCommit,
    toCommit: row.toCommit,
    fromVersion: row.fromVersion ?? row.fromCommit,
    toVersion: row.toVersion ?? row.toCommit,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

export function batchView(row: UpdateBatch, items: UpdateBatchItem[], now: Date): UpdateBatchView {
  return {
    id: row.id,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > UPDATE_BATCH_STUCK_MS,
    items: items.map(batchItemView),
  };
}

async function itemsOf(batchId: string): Promise<UpdateBatchItem[]> {
  return db.query.updateBatchItem.findMany({
    where: eq(updateBatchItem.batchId, batchId),
    orderBy: [asc(updateBatchItem.position), asc(updateBatchItem.createdAt)],
  });
}

/**
 * Read-driven expiry, no cron — the same shape as `agent-update.server.ts`.
 *
 * `running` is deliberately not expired here. A run in flight is settled by the workflow, or by
 * `finishStuckUpdateBatches` (the `update-batch-sweep` cron job) when the workflow itself went away; a read must not decide a batch is
 * over while boxes are still installing.
 */
export async function expireBatchIfDue(row: UpdateBatch, now: Date): Promise<UpdateBatch> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "queued" && now.getTime() - row.createdAt.getTime() > FIREWALL_COMMAND_STALE_MS) {
    error = "Your firewall never picked this up. Try again.";
  }
  if (!error) return row;
  await db.update(updateBatch).set({ status: "expired", error, finishedAt: now }).where(eq(updateBatch.id, row.id));
  // `finishedAt` too: a view built from this return would otherwise say a batch that is over has not
  // finished, and the modal reads that field.
  return { ...row, status: "expired", error, finishedAt: now };
}

/** The batch still in flight for this org, if any. One at a time, as every org-level change is. */
export async function openBatch(organizationId: string, now: Date): Promise<UpdateBatch | null> {
  const rows = await db.query.updateBatch.findMany({
    where: and(eq(updateBatch.organizationId, organizationId), inArray(updateBatch.status, OPEN_BATCH_STATUSES)),
    orderBy: [desc(updateBatch.createdAt)],
  });
  for (const row of rows) {
    const live = await expireBatchIfDue(row, now);
    if (OPEN_BATCH_STATUSES.includes(live.status)) return live;
  }
  return null;
}

/**
 * Refuse a single-box update while a batch is already running that box.
 *
 * The mirror of the `busy` skip, and needed for the same reason from the other side. A batch's
 * per-box rows are written `applied` — there is no proposal and no code of their own to wait for —
 * so `openChange` sees nothing open and the per-box Update button would sail straight past its own
 * conflict check and start a SECOND Ansible run on a box that is already installing.
 *
 * Exported and called from `runStartUpdate` and `runStartFirewallUpdate` rather than folded into
 * `openChange`, because it is a different question: `openChange` asks "is this box waiting for a
 * code", and this asks "is something already running this box".
 */
export async function assertNotInLiveBatch(organizationId: string, vmId: string, now: Date): Promise<void> {
  const batch = await openBatch(organizationId, now);
  if (!batch) return;
  const item = await db.query.updateBatchItem.findFirst({
    where: and(eq(updateBatchItem.batchId, batch.id), eq(updateBatchItem.vmId, vmId)),
  });
  if (!item || !LIVE_ITEM_STATES.includes(item.state)) return;
  throw new ORPCError("CONFLICT", {
    message: "This box is part of an update of your whole organization that is already in progress. Wait for that to finish.",
  });
}

// ---- the plan ----

/**
 * Why this box cannot be updated right now, or null.
 *
 * Every one of these is a state the owner can act on somewhere else in the console, which is why
 * the modal lists the box with its reason rather than leaving it out. A list that silently omits a
 * box is how somebody comes to believe it was updated.
 *
 * Order matters where two are true at once: the disk comes first because a locked box cannot be
 * asked anything at all, and "stopped" comes before "unsupported" because a stopped box never told
 * us whether it has a pin.
 */
export function skipReasonFor(
  box: { status: string; diskState: string; role: string },
  opts: { killed: boolean; supported: boolean; busy: boolean },
): UpdateSkipReason | null {
  if (box.diskState === "locked") return "locked";
  if (opts.killed) return "killed";
  if (box.status === "resizing") return "resizing";
  if (box.status !== "running") return "stopped";
  if (opts.busy) return "busy";
  if (!opts.supported) return "unsupported";
  // A box the console could not check is NOT skipped — see `wouldUpdate`. Its Update button works,
  // and refusing here would make the batch stricter than the per-box control.
  return null;
}

/**
 * The boxes with their own update open or running, which the batch must not start a second time.
 *
 * One query for every box's recent changes, rather than `openChange` per box: a five-agent org would
 * otherwise make six round trips inside a modal open. Bounded by the same lookback the per-box reads
 * use, so a row from last week does not block a box for ever.
 *
 *   - `queued` / `awaiting_code`: a proposal waiting for its code. Busy.
 *   - `applied`: a CONFIRMED change, and where it stays for good — nothing moves it on when the run
 *     ends. So it means "a run was started", not "a run is going". Busy only while the per-box read
 *     says the run is in flight: `firewallRunState` for the firewall (its beat), `agentUpdateInFlight`
 *     for an agent (asks the box). Counting every applied row of the last day, as this once did, hid
 *     "Update everything" for 24 hours after anybody updated a box on its own (T-108).
 */
async function boxesBusy(firewall: VmRow, agents: AgentRow[], organizationId: string, now: Date): Promise<Set<string>> {
  const rows = await db
    .select({ vmId: agentUpdateChange.vmId, status: agentUpdateChange.status })
    .from(agentUpdateChange)
    .where(
      and(
        eq(agentUpdateChange.purpose, "update"),
        eq(agentUpdateChange.organizationId, organizationId),
        inArray(agentUpdateChange.status, ["queued", "awaiting_code", "applied"]),
        gte(agentUpdateChange.createdAt, new Date(now.getTime() - RUN_LOOKBACK_MS)),
      ),
    );
  const busy = new Set(rows.filter((r) => r.status !== "applied").map((r) => r.vmId));
  const ran = new Set(rows.filter((r) => r.status === "applied" && !busy.has(r.vmId)).map((r) => r.vmId));
  const checks = [firewall, ...agents]
    .filter((box) => ran.has(box.id))
    .map(async (box) => {
      const running = box.role === "mitm" ? (await firewallRunState(box, now)).updating : await agentUpdateInFlight(box, now);
      if (running) busy.add(box.id);
    });
  await Promise.all(checks);
  return busy;
}

/** Why Update everything is off for machines the organization runs. */
export const ADOPTED_UPDATE_ONE_BY_ONE =
  "Machines you run are updated one at a time: the firewall from the Firewall page, each agent from its own page. Each update asks for your firewall's code.";

/**
 * What "Update everything" would do, as the modal draws it.
 *
 * The firewall is row one whether or not it has anything to install, because it is the box the
 * agents' updates depend on and its absence from the list would read as "you have no firewall".
 */
export async function runGetUpdatePlan(organizationId: string, actor: Actor, now: Date = new Date()): Promise<UpdatePlanView> {
  requireManage(actor);
  const boxes = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), inArray(vm.role, ["mitm", "openclaw", "gbrain"])),
    with: { config: { columns: { metadata: true } } },
  });
  const firewall = boxes.find((b) => b.role === "mitm") ?? null;
  // The organization's brain is one more row, updated like an agent (docs/plans/gbrain.md §10): the
  // same `/update` on its box and the same backup first, of its own kind.
  const agents = boxes.filter((b) => b.role === "openclaw" || b.role === "gbrain");

  const batch = await openBatch(organizationId, now);
  const batchLive = batch ? batchView(batch, await itemsOf(batch.id), now) : null;

  if (!firewall) {
    return {
      supported: false,
      unsupportedReason: "This organization has no firewall, so there is nothing to coordinate an update through.",
      rows: [],
      updatable: 0,
      newer: 0,
      batch: batchLive,
      checkedAt: null,
    };
  }
  // Machines the organization runs (byoc.md) update one at a time, each from its own page on its
  // own code, to a release the console names: a batch runs the release pinned on boxes ControlClaw
  // created, which these do not have. An organization runs one kind or the other, never both.
  if (firewall.provider === "adopted") {
    return {
      supported: false,
      unsupportedReason: ADOPTED_UPDATE_ONE_BY_ONE,
      rows: [],
      updatable: 0,
      newer: 0,
      batch: batchLive,
      checkedAt: null,
    };
  }
  // Read off the stored beat rather than asked for: the control plane cannot call in to a firewall.
  // A firewall too old to hold a batch still has its own Update button, and each agent still has
  // theirs — so this refusal names what to do instead.
  if (firewall.updateState?.updateAll !== true) {
    return {
      supported: false,
      unsupportedReason:
        "Your firewall’s software is older than this. Update the firewall on its own page first, then everything can go in one go.",
      rows: [],
      updatable: 0,
      newer: 0,
      batch: batchLive,
      checkedAt: null,
    };
  }

  const ordered = [firewall, ...agents];
  const [available, killed] = await Promise.all([updateAvailableForMany(ordered, now), agentKillBadges(organizationId)]);
  const busy = await boxesBusy(firewall, agents, organizationId, now);

  const rows: UpdatePlanRow[] = ordered.map((box) => {
    const view = available.get(box.id) ?? UNKNOWN_AVAILABLE;
    const installed = softwareView(box.software, box.softwareAt ?? null);
    // For the firewall, whether it can update itself is what the beat said. For an agent it is
    // whatever `updateAvailableFor` could work out: an agent with no pin reports no release, which
    // comes back as `unknown` rather than as a claim that it is current.
    const supported = box.role === "mitm" ? firewall.updateState?.supported === true : !!box.ansibleSource;
    const skip = skipReasonFor(box, { killed: killed.has(box.id), supported, busy: busy.has(box.id) });
    return {
      vmId: box.id,
      role: box.role === "mitm" ? "mitm" : box.role === "gbrain" ? "gbrain" : "openclaw",
      name: box.role === "mitm" ? "Your firewall" : box.role === "gbrain" ? "Your brain" : agentLabel(box),
      installedCommit: installed?.release?.shortCommit ?? null,
      installedDate: installed?.release?.commitDate ?? null,
      // The plan's name when GitHub answered (it can map an old commit to its release), else what
      // the box itself says.
      installedVersion: view.fromVersion ?? (installed ? releaseLabel(installed) : null),
      available: view,
      skip,
      skipText: skip ? SKIP_REASON_TEXT[skip] : null,
    };
  });

  return {
    supported: true,
    unsupportedReason: null,
    rows,
    updatable: rows.filter(wouldUpdate).length,
    newer: countNewer(rows),
    batch: batchLive,
    firstUse: firewall.updateState?.updateTofu === true && nobodyGetsCodes(firewall),
    checkedAt: upstreamCheckedAt(ordered)?.toISOString() ?? null,
  };
}

export async function runGetUpdateBatch(organizationId: string, actor: Actor, batchId: string, now: Date = new Date()): Promise<UpdateBatchView> {
  requireManage(actor);
  const row = await db.query.updateBatch.findFirst({
    where: and(eq(updateBatch.id, batchId), eq(updateBatch.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That update is gone." });
  const live = await expireBatchIfDue(row, now);
  return batchView(live, await itemsOf(batchId), now);
}

// ---- the consent round trip ----

/**
 * Propose the batch: one row, one item per box, one command to the firewall.
 *
 * `vmIds` narrows the set (the modal's per-row Update sends one); it never widens it. What goes in
 * the batch is decided here, from the plan, so a payload naming a box in another organisation or a
 * box that cannot be updated is refused rather than passed on to the firewall.
 */
export async function runStartUpdateAll(
  organizationId: string,
  actor: Actor,
  input: { vmIds?: string[]; automatic?: { windowEndsAt: Date } },
  now: Date = new Date(),
): Promise<{ batchId: string }> {
  requireManage(actor);
  if (await openBatch(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "This organization already has an update in progress. Finish or cancel it first." });
  }
  const plan = await runGetUpdatePlan(organizationId, actor, now);
  if (!plan.supported) throw new ORPCError("BAD_REQUEST", { message: plan.unsupportedReason ?? "This organization can’t be updated in one go." });
  // The nightly run never moves a box back, and keeps agents off releases older than the minimum.
  if (input.automatic) plan.rows = await withAutoSkips(plan.rows, now);

  const wanted = input.vmIds?.length ? new Set(input.vmIds) : null;
  // What actually goes in: a row that is not skipped, has something to install, and was asked for.
  // A row the caller named but that cannot be done is dropped here rather than sent — the firewall
  // would name it in the code message, and the person would be asked to confirm something that
  // cannot happen.
  const chosen = plan.rows.filter((r) => (input.automatic ? !r.skip : wouldUpdate(r)) && (!wanted || wanted.has(r.vmId)));
  if (chosen.length === 0) {
    throw new ORPCError("BAD_REQUEST", { message: "There is nothing to update right now." });
  }

  const box = await requireFirewall(organizationId, now);
  const names = await db.query.vm.findMany({
    where: inArray(
      vm.id,
      chosen.map((c) => c.vmId),
    ),
    columns: { id: true, name: true, domainSuffix: true, transportName: true, role: true },
  });
  const hostnameOf = new Map(names.map((n) => [n.id, n.role === "mitm" ? "" : agentHostname(n)] as const));

  const batchId = cuid();
  // The summary this row holds is a placeholder until the firewall answers with its own. The
  // firewall's is the one the person read, and `onUpdateAllCommandResult` overwrites this with it —
  // as the per-box flow does. Writing a plausible sentence here and never replacing it would be the
  // control plane describing a change it is not allowed to describe.
  const provisional = `Update the software on ${chosen.length} ${chosen.length === 1 ? "box" : "boxes"}`;
  await db.insert(updateBatch).values({
    id: batchId,
    organizationId,
    kind: input.automatic ? "auto" : "manual",
    windowEndsAt: input.automatic?.windowEndsAt ?? null,
    summary: provisional,
    status: "queued",
    requestedByUserId: actor.userId,
    createdAt: now,
  });
  await db.insert(updateBatchItem).values(
    chosen.map((r) => ({
      id: cuid(),
      batchId,
      vmId: r.vmId,
      role: r.role,
      name: r.name,
      // The firewall alone at 0; every agent at 1, where they run in parallel.
      position: r.role === "mitm" ? 0 : 1,
      state: "queued" as const,
      fromCommit: r.installedCommit,
      toCommit: input.automatic ? null : r.available.shortCommit,
      fromVersion: r.installedVersion,
      toVersion: input.automatic ? null : r.available.toVersion,
      createdAt: now,
    })),
  );
  // Every row the plan listed but the batch is not doing, kept so the modal can say why. Written
  // once and never touched again by the workflow.
  //
  // The three cases are kept apart deliberately. A box that CANNOT be done is `skipped` with its
  // reason; a box with nothing to install is `current`, which the modal renders as "Up to date". A
  // box that could have been done but was not asked for — which is every other box when the modal's
  // per-row Update sends one id — is `skipped` with that as the reason, NOT `current`. Calling it
  // up to date would be worse than leaving it out: it is an affirmative claim that the box is on the
  // newest version, about a box that is not.
  const rest = plan.rows.filter((r) => !chosen.some((c) => c.vmId === r.vmId));
  if (rest.length > 0) {
    await db.insert(updateBatchItem).values(
      rest.map((r) => {
        const notAsked = wouldUpdate(r);
        return {
          id: cuid(),
          batchId,
          vmId: r.vmId,
          role: r.role,
          name: r.name,
          position: r.role === "mitm" ? 0 : 1,
          state: (r.skip || notAsked ? "skipped" : "current") as UpdateBatchItemState,
          skipReason: r.skipText ?? (notAsked ? "Not part of this update." : null),
          fromCommit: r.installedCommit,
          toCommit: input.automatic ? null : r.available.shortCommit,
          fromVersion: r.installedVersion,
          toVersion: input.automatic ? null : r.available.toVersion,
          createdAt: now,
        };
      }),
    );
  }

  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: input.automatic ? "update-all.auto" : "update-all.propose",
    payload: {
      changeId: batchId,
      ...(input.automatic ? { windowEndsAt: input.automatic.windowEndsAt.toISOString() } : {}),
      // Named, and nothing more: no repo and no ref. Each box reads what to pull off its own disk,
      // which is what stops a compromised control plane pointing a whole organisation at its code.
      boxes: chosen.map((r) => ({ vmId: r.vmId, name: r.name, hostname: hostnameOf.get(r.vmId) ?? "", role: r.role })),
    },
    requestedByUserId: actor.userId,
    now,
  });
  await db.update(updateBatch).set({ commandId: command.id }).where(eq(updateBatch.id, batchId));
  await emit({
    type: "org.update.proposed",
    organizationId,
    actorUserId: actor.userId,
    payload: { batchId, boxes: chosen.length, summary: provisional },
  });
  return { batchId };
}

/**
 * The plan rows with the nightly run's own skips added (`auto-update-guard.ts`): a box already on
 * what the run would install or on something newer, and agents while that is older than the
 * minimum release or could not be found. A row already skipped keeps its reason.
 */
async function withAutoSkips(rows: UpdatePlanRow[], now: Date): Promise<UpdatePlanRow[]> {
  const boxes = await db.query.vm.findMany({
    where: inArray(
      vm.id,
      rows.map((r) => r.vmId),
    ),
    columns: { id: true, ansibleSource: true },
  });
  const sourceOf = new Map(boxes.map((b) => [b.id, b.ansibleSource] as const));
  // One lookup per repo and branch for this run.
  const candidates = new Map<string, Promise<AutoCandidate>>();
  return Promise.all(
    rows.map(async (row) => {
      if (row.skip) return row;
      const source = sourceOf.get(row.vmId);
      let candidate: AutoCandidate = { commit: null, reason: "The console doesn’t know where this box updates from." };
      if (source) {
        const key = `${source.repoUrl}#${source.branch}`;
        if (!candidates.has(key)) candidates.set(key, autoUpdateCandidate(source.repoUrl, source.branch, now));
        candidate = await candidates.get(key)!;
      }
      const skip = autoSkipFor(row, candidate);
      if (skip === "auto_unknown") console.warn("[auto-update] skipping agent, candidate unknown", { vmId: row.vmId, reason: candidate.reason });
      return skip ? { ...row, skip, skipText: SKIP_REASON_TEXT[skip] } : row;
    }),
  );
}

export async function runConfirmUpdateAll(
  organizationId: string,
  actor: Actor,
  batchId: string,
  code: string,
  now: Date = new Date(),
): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.updateBatch.findFirst({
    where: and(eq(updateBatch.id, batchId), eq(updateBatch.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "That update is gone." });
  const live = await expireBatchIfDue(row, now);
  if (live.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "That update isn’t waiting for a code." });
  const box = await requireFirewall(organizationId, now);

  // The firewall is the one checking the code; a second confirm would just burn an attempt.
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "update-all.confirm" && c.payload.changeId === batchId)) {
    throw new ORPCError("CONFLICT", { message: "Your code is already being checked. Give it a moment." });
  }

  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "update-all.confirm",
    payload: { changeId: batchId },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelUpdateAll(organizationId: string, actor: Actor, batchId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const row = await db.query.updateBatch.findFirst({
    where: and(eq(updateBatch.id, batchId), eq(updateBatch.organizationId, organizationId)),
  });
  if (!row) return { ok: true };
  if (!OPEN_BATCH_STATUSES.includes(row.status)) return { ok: true };

  // A batch whose runs have started cannot be called back: the boxes are installing, and there is
  // no "stop" for an Ansible run. Cancelling it means the queue stops, not that anything is undone,
  // and the dialog says so.
  await db
    .update(updateBatchItem)
    .set({ state: "skipped", skipReason: "The batch was cancelled before this box started.", finishedAt: now })
    .where(and(eq(updateBatchItem.batchId, batchId), eq(updateBatchItem.state, "queued")));
  // A box already installing IS left to finish — but its row has to be settled here, because
  // nothing will settle it later: the workflow returns early on a batch that is no longer
  // `running`, and the sweep only looks at `running` batches. Left alone, those rows spun in the
  // modal for ever. `failed` would be a lie about a run that is very likely fine, so they are
  // marked done-as-far-as-we-know with what actually happened.
  await db
    .update(updateBatchItem)
    .set({
      state: "skipped",
      skipReason: "Already installing when the queue was stopped. It finishes on its own. Check this box’s own page.",
      finishedAt: now,
    })
    .where(and(eq(updateBatchItem.batchId, batchId), inArray(updateBatchItem.state, ["backing_up", "updating"])));
  await db.update(updateBatch).set({ status: "cancelled", finishedAt: now }).where(eq(updateBatch.id, batchId));

  const box = await findOrgMitmBox(organizationId);
  if (box) {
    // Best effort: the firewall drops its pending code and its grant, but the batch is cancelled
    // either way. Dropping the grant is what stops a queued `apply` landing after this.
    await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: "update-all.cancel",
      payload: { changeId: batchId },
      requestedByUserId: actor.userId,
      now,
    }).catch(() => undefined);
  }
  await emit({
    type: "org.update.cancelled",
    organizationId,
    actorUserId: actor.userId,
    payload: { batchId, summary: row.summary },
  });
  return { ok: true };
}

// ---- the firewall reporting back ----

/**
 * The firewall's answer to a `update-all.*` command.
 *
 * `propose` and `confirm` settle the batch's consent fields; `apply` settles one item. Returns
 * silently when it finds no batch, as `onUpdateCommandResult` does, so a replayed beat is a no-op.
 *
 * Handing the confirmed batch to the workflow happens HERE and not in `runConfirmUpdateAll`,
 * because "the code was right" is something only the firewall knows, and it says so on a beat that
 * arrives seconds after the console sent the code.
 */
export async function onUpdateAllCommandResult(box: VmRow, row: { action: string; payload: Record<string, unknown>; result: unknown }): Promise<void> {
  const result = (row.result ?? {}) as { status?: string; message?: string; data?: Record<string, unknown> };
  const data = result.data ?? {};
  // From the command payload, not the result: a handler that threw reports no data at all, and
  // reading it from there would silently drop the failure and leave the batch hanging.
  const batchId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!batchId) return;
  const batch = await db.query.updateBatch.findFirst({ where: eq(updateBatch.id, batchId) });
  if (!batch || batch.organizationId !== box.organizationId) return;

  if (row.action === "update-all.apply") {
    await settleApply(batch, row.payload, result);
    return;
  }
  if (row.action === "update-all.cancel") return; // the console already cancelled it
  if (!OPEN_BATCH_STATUSES.includes(batch.status)) return; // cancelled meanwhile

  const summary = typeof data.summary === "string" && data.summary ? data.summary : batch.summary;
  const set: Partial<typeof updateBatch.$inferInsert> = { summary };
  let start = false;

  switch (result.status) {
    case "applied":
      // Confirmed. Either the code was right, or nobody gets codes and the firewall applied the
      // batch on first use (`tofu`): the agents as each would be on its own, and, on a firewall that
      // advertises `update_tofu`, the firewall too.
      set.status = "running";
      set.tofu = data.tofu === true;
      set.error = null;
      set.startedAt = batch.startedAt ?? new Date();
      start = true;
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
        set.finishedAt = new Date();
      }
      break;
    }
    case "expired":
      set.status = "expired";
      set.error = "The code expired";
      set.finishedAt = new Date();
      break;
    case "cancelled":
      set.status = "cancelled";
      set.finishedAt = new Date();
      break;
    default:
      set.status = "failed";
      set.error = result.message || "The firewall couldn’t start the update";
      set.finishedAt = new Date();
  }
  await db.update(updateBatch).set(set).where(eq(updateBatch.id, batchId));

  if (!start) return;
  await emit({
    type: "org.update.started",
    organizationId: batch.organizationId,
    actorUserId: batch.requestedByUserId,
    payload: {
      batchId,
      summary,
      sentVia: set.sentVia ?? batch.sentVia,
      tofu: set.tofu ?? false,
      boxes: (await itemsOf(batchId)).filter((i) => LIVE_ITEM_STATES.includes(i.state)).length,
    },
  });
  await sendUpdateBatchRun(batchId, batch.organizationId);
}

/** One box's `apply` came back. Failures settle the row; successes leave it `updating`. */
async function settleApply(
  batch: UpdateBatch,
  payload: Record<string, unknown>,
  result: { status?: string; message?: string; data?: Record<string, unknown> },
): Promise<void> {
  const vmId = typeof payload.vmId === "string" ? payload.vmId : null;
  if (!vmId) return;
  const item = await db.query.updateBatchItem.findFirst({
    where: and(eq(updateBatchItem.batchId, batch.id), eq(updateBatchItem.vmId, vmId)),
  });
  if (!item || !LIVE_ITEM_STATES.includes(item.state)) return;
  if (result.status === "applied") {
    // The run is going. What happens next is read off the box, not off this result: the box is
    // about to restart its own agent, so nothing further comes back through the command channel.
    await db.update(updateBatchItem).set({ state: "updating", error: null }).where(eq(updateBatchItem.id, item.id));
    return;
  }
  await db
    .update(updateBatchItem)
    .set({ state: "failed", error: result.message || "Your firewall would not start this box.", finishedAt: new Date() })
    .where(eq(updateBatchItem.id, item.id));
}

/**
 * Hand a confirmed batch to Inngest.
 *
 * Its own function, and importing the event lazily, because `onUpdateAllCommandResult` runs inside
 * the heartbeat route: a static import of the Inngest client from there pulls the whole function
 * registry into the hot path of a request that fires every five seconds per organisation.
 */
async function sendUpdateBatchRun(batchId: string, organizationId: string): Promise<void> {
  try {
    const [{ jobs }, { orgUpdateRequested }] = await Promise.all([import("@/lib/jobs"), import("@/lib/inngest/client")]);
    // `organizationId` rides the event because it is the function's concurrency key, which Inngest
    // reads before the handler runs.
    await jobs.send({ id: `org-update:${batchId}`, name: orgUpdateRequested.name, data: { batchId, organizationId } });
  } catch (error) {
    // The sweep picks it up. Said out loud because a batch that never reached Inngest sits at
    // `running` with every row queued, which looks identical to a slow firewall.
    console.error("[update-all] could not hand the batch to Inngest", { batchId, error: (error as Error).message });
  }
}

// ---- the durable run ----

/** How long the workflow waits for the firewall to come back on its new version. */
export const FIREWALL_SETTLE_TIMEOUT_MS = 30 * 60_000;
/** How long it waits for one agent's run to finish. Its own Ansible run plus a margin. */
export const AGENT_SETTLE_TIMEOUT_MS = 45 * 60_000;
/**
 * Past that, an agent still says it is running and its report keeps moving: an OpenClaw migration of
 * a large agent database, which has no time limit on the box but a ceiling of 6 hours, and refreshes
 * the report every 30 seconds (the role's cc-openclaw-migrate, T-oc114). It is waited for up to the
 * box's ceiling plus a margin, polled less often, and given up as soon as the report stops moving.
 */
export const AGENT_MIGRATION_CEILING_MS = 6 * 60 * 60_000 + 30 * 60_000;
/**
 * How long past the budget the box may go without a running report that moved (unchanged, or no
 * answer at all) before the wait ends. The report moves every 30 s only while doctor runs; what the
 * Update does after a long migration (starting the gateway and waiting for /readyz, up to 5 min, the
 * plugins, the rest of the role) does not move it. 30 min covers that, and more than one missed poll.
 */
export const AGENT_REPORT_STALL_MS = 30 * 60_000;
/**
 * The poll past the budget. Every poll and every sleep is a step of the batch's one Inngest run:
 * 5.75 h at five minutes is about 140 steps for an agent, next to up to 270 in the budget.
 */
export const AGENT_SLOW_POLL_MS = 5 * 60_000;
/** How often either is checked. */
export const SETTLE_POLL_MS = 20_000;
/** At most this many agents installing at once, so a ten-agent org does not saturate its firewall. */
export const AGENT_CONCURRENCY = 3;

type StepRun = <T>(name: string, fn: () => Promise<T>) => Promise<T>;
type StepSleep = (name: string, ms: number) => Promise<void>;

/**
 * How the workflow asks whether a box has finished.
 *
 * Injectable for the same reason `step` is: the real probes call out to a box (`agentSettled` asks
 * the agent for its phase) and wait minutes between tries, and the DB-backed test has to drive the
 * identical sequence without a Hetzner pair on the other end. The Inngest function passes nothing
 * and gets the real ones.
 */
export type SettleProbes = {
  firewall: (organizationId: string, runStartedAt: Date, seen: SettleProgress, target: SettleTarget) => Promise<SettleOutcome>;
  agent: (vmId: string, runStartedAt: Date, seen: SettleProgress, target: SettleTarget) => Promise<SettleOutcome>;
  /** Between polls. Zero in a test, so a probe that answers at once costs nothing. */
  pollMs: number;
};

const REAL_PROBES: SettleProbes = { firewall: firewallSettled, agent: agentSettled, pollMs: SETTLE_POLL_MS };

/**
 * Start one box, by asking the firewall to spend its grant on it.
 *
 * Writes the per-box `agent_update_change` row first, `applied`, because that row is what every
 * other page in the console reads to know a run is in flight — and it has to exist before the box
 * starts reporting, not after.
 */
async function startItem(batch: UpdateBatch, item: UpdateBatchItem, now: Date): Promise<boolean> {
  const allowed = async () => {
    const live = await db.query.updateBatch.findFirst({ where: eq(updateBatch.id, batch.id) });
    if (live?.status !== "running") return false;
    if (batch.kind !== "auto") return true;
    const settings = await updateSettings(batch.organizationId);
    const at = new Date();
    return canStartAutoItem(settings.autoUpdate, batch.windowEndsAt, at) && inUpdateWindow(settings, at);
  };
  const skip = async () => {
    await db.update(updateBatchItem).set({ state: "skipped", skipReason: "Automatic updates were disabled or the update window closed. This box will wait for the next night.", finishedAt: new Date() }).where(eq(updateBatchItem.id, item.id));
    return false;
  };
  if (!(await allowed())) return skip();
  const box = await findOrgMitmBox(batch.organizationId);
  if (!box) throw new Error("This organisation has no firewall.");
  const target = await db.query.vm.findFirst({
    where: eq(vm.id, item.vmId),
    with: { config: { columns: { metadata: true } } },
  });
  if (!target) throw new Error("That box is gone.");

  // The same two hooks a single-box update runs, in the same order, for the same reasons: a backup
  // before a box runs new code as root, and an optional whole-server snapshot before that. Both
  // best effort — an organisation whose firewall cannot take a backup right now must still be able
  // to patch its agents (`backupBeforeUpdate`).
  if (item.role === "openclaw" || item.role === "gbrain") {
    await db.update(updateBatchItem).set({ state: "backing_up", startedAt: now }).where(eq(updateBatchItem.id, item.id));
    const recent = batch.kind === "auto" ? await db.query.backup.findFirst({ where: and(eq(backup.organizationId, batch.organizationId), eq(backup.vmId, target.id), eq(backup.status, "complete"), gte(backup.finishedAt, new Date(now.getTime() - 24 * 60 * 60_000))) }) : null;
    if (!recent) await backupBeforeUpdate(batch.organizationId, target, now);
  }
  await snapshotBeforeUpdate(item.vmId, batch.requestedByUserId ?? null);

  if (!(await allowed())) return skip();

  // The per-box row. `applied` from the start: the batch's one code already confirmed this box, so
  // there is no proposal and no code of its own to wait for, and `tofu` carries the batch's answer
  // so the Activity line says which it was.
  const changeId = cuid();
  await db.insert(agentUpdateChange).values({
    id: changeId,
    organizationId: batch.organizationId,
    vmId: item.vmId,
    summary: batch.summary,
    status: "applied",
    tofu: batch.tofu,
    sentVia: batch.sentVia,
    requestedByUserId: batch.requestedByUserId,
    createdAt: now,
  });
  await db
    .update(updateBatchItem)
    .set({ state: "updating", changeId, startedAt: item.startedAt ?? now, error: null })
    .where(eq(updateBatchItem.id, item.id));

  await queueFirewallCommand({
    organizationId: batch.organizationId,
    mitmVmId: box.id,
    action: "update-all.apply",
    payload: {
      changeId: batch.id,
      vmId: item.vmId,
      role: item.role,
      name: item.name,
      hostname: item.role === "mitm" ? "" : agentHostname(target),
    },
    requestedByUserId: batch.requestedByUserId,
    now,
  });

  await emit({
    type: item.role === "mitm" ? "firewall.update.started" : "agent.update.started",
    organizationId: batch.organizationId,
    actorUserId: batch.requestedByUserId,
    payload: {
      changeId,
      vmId: item.vmId,
      batchId: batch.id,
      summary: batch.summary,
      sentVia: batch.sentVia,
      tofu: batch.tofu,
      error: null,
    },
  });
  return true;
}

/**
 * What a poll of one box saw, and whether that settles it.
 *
 * `sawRunning` is the part that carries between polls, and it is the whole correctness of the gate.
 * A box answers from a state file that still holds the PREVIOUS run's `done` until this run
 * overwrites it, so "the box says done" is not "the run finished" — it is "the box says done about
 * some run". The firewall's own `UpdateFirewall.pollWindows` solved this years before this feature
 * by requiring the run to have been SEEN in progress first, and this is that rule.
 *
 * Which matters more here than there, because the thing behind this gate is every agent in the
 * organisation. `runStartedAt` is when the control plane QUEUED `update-all.apply`, and the firewall
 * polls for its commands every five seconds — so there is a window, before the box has been told
 * anything, in which a perfectly ordinary beat carries the last run's `done`. Without `sawRunning`
 * the gate opens in that window and every agent starts against a firewall that has not begun.
 */
export type SettleProgress = { sawRunning: boolean };

export function newSettleProgress(): SettleProgress {
  return { sawRunning: false };
}

/** `progressAt`: the box's own time on a running report, compared only with itself (a report that moves). */
type SettleOutcome = { done: boolean; ok: boolean; why: string; progressAt?: string | null };

/**
 * Whether the firewall has finished its run and is serving again — the gate the agents wait behind.
 *
 * Four things, all of which have to be true:
 *
 *   - it is **beating again**, which it stops doing part way through every run;
 *   - the run was **seen in progress**, or the box now reports the batch's target commit, so a
 *     `done` left over from last time cannot open the gate (see `SettleProgress` and
 *     `landedOnTarget`);
 *   - it now reports **`done`**;
 *   - **its tang answers**, which is T-97: an Ansible re-run used to leave `tangd` down, the box
 *     looked healthy everywhere, and the only symptom was that its partner could no longer be
 *     opened — days later, on a reboot. `diskTangAt` moves only when the box actually served a
 *     thumbprint, so "since the run started" is an exact question.
 *
 * The last is the reason the agents wait for more than a heartbeat. An agent whose update reboots it
 * needs the firewall's tang to open its disk, and a firewall that came back with tang down would
 * leave every agent that follows it locked at its next boot.
 */
export async function firewallSettled(
  organizationId: string,
  runStartedAt: Date,
  seen: SettleProgress,
  target: SettleTarget = { fromCommit: null, toCommit: null },
): Promise<SettleOutcome> {
  const box = await findOrgMitmBox(organizationId);
  // Not `done`: a firewall row that vanished mid-run is not a reason to open the agents' gate.
  if (!box) return { done: false, ok: false, why: "waiting for your firewall" };
  const beating = !!box.lastSeenAt && box.lastSeenAt.getTime() > runStartedAt.getTime();
  if (!beating) return { done: false, ok: false, why: "waiting for your firewall to report in again" };

  const progress = box.updateState?.progress ?? null;
  const reportedAt = box.updateState?.at ? Date.parse(box.updateState.at) : NaN;
  // Stamped by the control plane on the beat that carried it, on the same clock as `runStartedAt`.
  // Necessary but NOT sufficient: it says a beat arrived after the run was queued, which is true of
  // every beat from then on, including the ones still carrying the previous run's state file.
  const reportedSince = Number.isFinite(reportedAt) && reportedAt >= runStartedAt.getTime();
  if (!reportedSince) return { done: false, ok: false, why: "waiting for your firewall’s first report" };

  if (reportedSince && isRunningPhase(progress?.phase)) {
    seen.sawRunning = true;
    return { done: false, ok: false, why: progress?.detail || "your firewall is installing" };
  }
  // A run that finished between two polls, with no beat in between, is never seen running. The
  // commit it installed proves it happened (`landedOnTarget`).
  const landed = progress?.phase === "done" && landedOnTarget(box.software?.release?.commit, target);
  if (!seen.sawRunning && !landed) {
    // Either the run has not started yet, or it is between phases. Both are "keep waiting"; the
    // budget above this is what stops it waiting for ever.
    return { done: false, ok: false, why: "waiting for your firewall to start installing" };
  }
  if (progress?.phase === "failed") return { done: true, ok: false, why: progress.detail || "your firewall’s update stopped" };
  if (progress?.phase !== "done") return { done: false, ok: false, why: "your firewall is still installing" };

  if (progress.reboot) {
    const rebootAt = progress.at ? Date.parse(progress.at) : NaN;
    const bootedAt = box.software?.bootedAt ? Date.parse(box.software.bootedAt) : NaN;
    if (!Number.isFinite(rebootAt) || !Number.isFinite(bootedAt) || bootedAt <= rebootAt || (box.lastSeenAt?.getTime() ?? 0) <= bootedAt || (box.diskState !== "none" && (box.diskTangAt?.getTime() ?? 0) <= bootedAt)) {
      return { done: false, ok: false, why: "waiting for your firewall to reboot and its disk service to answer" };
    }
  }

  // Only asked of a box that actually has an encrypted disk: an unencrypted firewall has no tang to
  // answer and must not be waited on for ever.
  const tangAt = box.diskTangAt?.getTime() ?? 0;
  if (box.diskState !== "none" && tangAt <= runStartedAt.getTime()) {
    return { done: false, ok: false, why: "waiting for your firewall’s disk service to answer again" };
  }
  return { done: true, ok: true, why: "" };
}

/**
 * Whether one agent's run is over, from what the box reports.
 *
 * Read off the box rather than waited for on the command channel: the run restarts the agent daemon,
 * so the firewall's `apply` result is the last thing that comes back through commands.
 *
 * **It does not compare the box's clock with ours.** `progress.at` is written on the agent, before
 * the answer is even sent, on a machine whose clock is not ours — `firewall-update.server.ts` has
 * the note about the day that comparison cost. A box running a minute behind would never satisfy
 * `at >= runStartedAt` and would burn its whole budget on a run that succeeded; a box running ahead
 * would report the previous run's `done` and be called finished at once. `sawRunning` answers the
 * same question without needing the two clocks to agree.
 */
export async function agentSettled(
  vmId: string,
  runStartedAt: Date,
  seen: SettleProgress,
  target: SettleTarget = { fromCommit: null, toCommit: null },
): Promise<SettleOutcome> {
  const { runGetAgentUpdate } = await import("@/app/(agents)/lib/agent-update.server");
  const box = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
  if (!box) return { done: true, ok: false, why: "That box is gone." };
  let view: Awaited<ReturnType<typeof runGetAgentUpdate>>;
  try {
    // The box goes quiet part way through every run — it restarts its own agent — so an unreachable
    // box is "keep waiting", not "failed".
    view = await runGetAgentUpdate(box.organizationId, vmId);
  } catch {
    return { done: false, ok: false, why: "waiting for the box to answer" };
  }
  const progress = view.progress;
  if (!progress) return { done: false, ok: false, why: "waiting for the box to answer" };
  if (isRunningPhase(progress.phase)) {
    seen.sawRunning = true;
    return { done: false, ok: false, why: progress.detail || "installing", progressAt: progress.at ?? null };
  }
  if (progress.phase === "done" && progress.reboot) {
    try {
      const live = await getVmStatus(box);
      const software = parseBoxSoftware(live.software);
      const bootedAt = software?.bootedAt ? Date.parse(software.bootedAt) : NaN;
      const rebootAt = progress.at ? Date.parse(progress.at) : NaN;
      if (!Number.isFinite(bootedAt) || !Number.isFinite(rebootAt) || bootedAt <= rebootAt) return { done: false, ok: false, why: "waiting for the box to reboot" };
    } catch { return { done: false, ok: false, why: "waiting for the box to answer after reboot" }; }
  }
  if (box.role === "gbrain" && progress.phase === "done") {
    // The brain reports ready before Ansible writes release.json, and has no periodic software
    // heartbeat. Read its final release now so the batch and console do not keep the old one.
    try {
      const live = await getVmStatus(box);
      const stored = await recordVmSoftware(box, live.software);
      box.software = stored.software;
    } catch {
      return { done: false, ok: false, why: "waiting for the brain to report its release" };
    }
  }
  // The same second way past `sawRunning` as the firewall's. An agent's run takes minutes, but the
  // box stops answering for part of it (it restarts its own daemon), and a run that finishes while
  // the box is quiet is never seen running either. `ref` is the commit the run installed; the
  // heartbeat's release commit covers a box that did not write one.
  if (progress.phase === "done" && (landedOnTarget(progress.ref, target) || landedOnTarget(box.software?.release?.commit, target))) {
    return { done: true, ok: true, why: "" };
  }
  if (!seen.sawRunning) return { done: false, ok: false, why: "waiting for the box to start installing" };
  if (progress.phase === "done") return { done: true, ok: true, why: "" };
  if (progress.phase === "failed") return { done: true, ok: false, why: progress.detail || "the run stopped" };
  return { done: false, ok: false, why: progress.detail || "installing" };
}

/**
 * Whether this row has already been settled under the workflow's feet, and how.
 *
 * `update-all.apply` answers on the heartbeat, and `settleApply` writes `failed` there and then — a
 * firewall that refused the box (grant gone, box not in the confirmed set, box would not start) is
 * known within seconds. Without this the wait loop would keep asking that box for its phase for the
 * whole 45-minute budget and then write "it did not finish in time" over a row that already said
 * exactly what went wrong. Found driving the real workflow against a real pair.
 */
async function alreadySettled(itemId: string): Promise<SettleOutcome | null> {
  const row = await db.query.updateBatchItem.findFirst({ where: eq(updateBatchItem.id, itemId) });
  if (!row || LIVE_ITEM_STATES.includes(row.state)) return null;
  if (row.state === "done") return { done: true, ok: true, why: "" };
  return { done: true, ok: false, why: row.error ?? row.skipReason ?? "it was settled while the batch was running" };
}

async function failItem(itemId: string, error: string): Promise<void> {
  await db.update(updateBatchItem).set({ state: "failed", error, finishedAt: new Date() }).where(eq(updateBatchItem.id, itemId));
}

async function touchItem(itemId: string): Promise<void> {
  await db.update(updateBatchItem).set({ updatedAt: new Date() }).where(eq(updateBatchItem.id, itemId));
}

async function doneItem(itemId: string): Promise<void> {
  await db.update(updateBatchItem).set({ state: "done", error: null, finishedAt: new Date() }).where(eq(updateBatchItem.id, itemId));
}

/**
 * The batch, start to finish.
 *
 * `step` is injected so the DB-backed test drives the identical sequence with plain `await`s
 * (`resize.server.ts` does the same). Every step is named after what it does to which box, because
 * those names are what the Inngest run history shows an operator.
 *
 * **One failure does not stop the others.** The firewall is the one exception, and only for the
 * boxes after it: an agent cannot fetch its packages through a firewall that is half applied, so a
 * firewall that fails takes the agents' rows to `failed` with that as the reason rather than
 * starting runs that would stall on their first download.
 */
/**
 * Poll for an answer, one `step.run` per poll with a `step.sleep` between.
 *
 * NOT a `while` loop inside one step, which is what this was and what would have taken the feature
 * down in production: the firewall's budget is 30 minutes and an agent's 45, `/api/inngest` sets no
 * `maxDuration`, and Vercel caps a function far below either — so the invocation would be killed mid
 * step, `retries: 0` would not bring it back, and the batch would sit `running` with every row
 * `updating` until the sweep failed them all an hour and three quarters later. `resize.server.ts`
 * has the same helper for the same reason.
 *
 * **The clock is read inside steps.** Inngest replays the function body against memoised step
 * results, so a bare `Date.now()` in the loop condition answers differently on every replay.
 *
 * **`seen` rides each poll's return value, not a closure.** Every poll after a `step.sleep` runs in
 * a new invocation, which replays the earlier polls from their memoised results without running
 * their callbacks. A `sawRunning` set inside poll 3's callback is therefore gone by poll 4, and a
 * gate that needed "seen running, then done" in two different polls could never open. This is the
 * `change_type` bug `resize.server.ts` documents. So each poll returns what it knows, and the loop
 * copies it back from the result, memoised or not.
 */
async function pollUntilSettled(
  opts: {
    id: string;
    budgetMs: number;
    run: StepRun;
    sleep: StepSleep;
    pollMs: number;
    /** Past `budgetMs`, keep waiting up to this while the box's running report keeps moving. */
    ceilingMs?: number;
  },
  check: (seen: SettleProgress) => Promise<SettleOutcome>,
): Promise<{ ok: boolean; why: string }> {
  const startedAt = await opts.run(`${opts.id}-clock`, async () => Date.now());
  const seen = newSettleProgress();
  let why = "waiting";
  const ceilingMs = Math.max(opts.ceilingMs ?? opts.budgetMs, opts.budgetMs);
  const slowPollMs = opts.pollMs > 0 ? Math.max(opts.pollMs, AGENT_SLOW_POLL_MS) : 0;
  // Bounded, so a `budgetMs` that never elapses cannot spin for ever.
  const maxPolls = Math.max(
    1,
    Math.ceil(opts.budgetMs / Math.max(opts.pollMs, 1)) + Math.ceil((ceilingMs - opts.budgetMs) / Math.max(slowPollMs, 1)) + 2,
  );
  // When the box's running report last changed, on our clock (the tick's). Recomputed identically on
  // a replay, since it comes only from the memoised ticks.
  let lastReport: string | null = null;
  let movedAt = startedAt;
  for (let i = 0; i < maxPolls; i++) {
    const tick = await opts.run(`${opts.id}-${i}`, async () => {
      const s = await check(seen);
      return { ...s, at: Date.now(), sawRunning: seen.sawRunning };
    });
    seen.sawRunning = tick.sawRunning;
    // `done` covers both ends: the run finished, or the box said it stopped. A reported failure is
    // acted on at once rather than waited out for the whole budget.
    if (tick.done) return { ok: tick.ok, why: tick.why };
    why = tick.why;
    if (tick.progressAt && tick.progressAt !== lastReport) {
      lastReport = tick.progressAt;
      movedAt = tick.at;
    }
    const elapsed = tick.at - startedAt;
    const past = elapsed >= opts.budgetMs;
    if (past && (elapsed >= ceilingMs || tick.at - movedAt >= AGENT_REPORT_STALL_MS)) break;
    if (opts.pollMs > 0) await opts.sleep(`${opts.id}-wait-${i}`, past ? slowPollMs : opts.pollMs);
  }
  return { ok: false, why: `did not finish in time (${why})` };
}

/**
 * The batch, start to finish.
 *
 * `step` is injected so the DB-backed test drives the identical sequence with plain `await`s
 * (`resize.server.ts` does the same). Every step is named after what it does to which box, because
 * those names are what the Inngest run history shows an operator.
 *
 * **One failure does not stop the others.** The firewall is the one exception, and only for the
 * boxes after it: an agent cannot fetch its packages through a firewall that is half applied, so a
 * firewall that fails takes the agents' rows to `skipped` with that as the reason rather than
 * starting runs that would stall on their first download.
 */
export async function runUpdateBatch(
  batchId: string,
  stepRun: StepRun,
  stepSleep: StepSleep,
  probes: SettleProbes = REAL_PROBES,
): Promise<{ done: number; failed: number; skipped: number }> {
  const batch = await db.query.updateBatch.findFirst({ where: eq(updateBatch.id, batchId) });
  if (!batch) return { done: 0, failed: 0, skipped: 0 };
  if (batch.status !== "running") return { done: 0, failed: 0, skipped: 0 };

  const all = await itemsOf(batchId);
  const firewallItem = all.find((i) => i.role === "mitm" && LIVE_ITEM_STATES.includes(i.state)) ?? null;
  const agentItems = all.filter((i) => i.role !== "mitm" && LIVE_ITEM_STATES.includes(i.state));

  let firewallFailed: string | null = null;

  if (firewallItem) {
    const started = await stepRun(`start-firewall`, async () => {
      try {
        const didStart = await startItem(batch, firewallItem, new Date());
        if (!didStart) return { at: new Date().toISOString(), error: "The update window closed or the batch was stopped." };
        return { at: new Date().toISOString(), error: null as string | null };
      } catch (error) {
        return { at: new Date().toISOString(), error: (error as Error).message || "Your firewall would not start its update." };
      }
    });
    if (started.error) {
      if (!(await alreadySettled(firewallItem.id))) await stepRun("fail-firewall", () => failItem(firewallItem.id, started.error!));
      firewallFailed = started.error;
    } else {
      const runStartedAt = new Date(started.at);
      const outcome = await pollUntilSettled(
        { id: "wait-firewall", budgetMs: FIREWALL_SETTLE_TIMEOUT_MS, run: stepRun, sleep: stepSleep, pollMs: probes.pollMs },
        async (seen) => (await alreadySettled(firewallItem.id)) ?? probes.firewall(batch.organizationId, runStartedAt, seen, firewallItem),
      );
      if (outcome.ok) await stepRun("done-firewall", () => doneItem(firewallItem.id));
      else {
        const why = (await alreadySettled(firewallItem.id))?.why ?? `your firewall ${outcome.why}`;
        if (!(await alreadySettled(firewallItem.id))) await stepRun("fail-firewall-wait", () => failItem(firewallItem.id, why));
        firewallFailed = why;
      }
    }
  }

  if (firewallFailed) {
    // The agents are not attempted. Their own update downloads packages through this firewall, and
    // a firewall that did not finish its own run is the likeliest thing to refuse them — so the
    // honest answer is a row that says why, not a run that stalls on its first `apt-get`.
    for (const item of agentItems) {
      await stepRun(`skip-${item.vmId}`, () =>
        db
          .update(updateBatchItem)
          .set({
            state: "skipped",
            skipReason: `Not started: your firewall’s own update did not finish (${firewallFailed}).`,
            finishedAt: new Date(),
          })
          .where(eq(updateBatchItem.id, item.id)),
      );
    }
  } else {
    // Agents in parallel, a few at a time. Each one is its own set of steps, so a failure settles
    // that row and the others carry on.
    for (let i = 0; i < agentItems.length; i += AGENT_CONCURRENCY) {
      const slice = agentItems.slice(i, i + AGENT_CONCURRENCY);
      await Promise.all(
        slice.map(async (item) => {
          const started = await stepRun(`start-${item.vmId}`, async () => {
            try {
              const didStart = await startItem(batch, item, new Date());
              if (!didStart) return { at: new Date().toISOString(), error: null as string | null, skipped: true };
              return { at: new Date().toISOString(), error: null as string | null };
            } catch (error) {
              return { at: new Date().toISOString(), error: (error as Error).message || "That box would not start its update." };
            }
          });
          if ("skipped" in started && started.skipped) return;
          if (started.error) {
            await stepRun(`fail-${item.vmId}`, () => failItem(item.id, started.error!));
            return;
          }
          const runStartedAt = new Date(started.at);
          const outcome = await pollUntilSettled(
            {
              id: `wait-${item.vmId}`,
              budgetMs: AGENT_SETTLE_TIMEOUT_MS,
              ceilingMs: AGENT_MIGRATION_CEILING_MS,
              run: stepRun,
              sleep: stepSleep,
              pollMs: probes.pollMs,
            },
            async (seen) => {
              const settled = await alreadySettled(item.id);
              if (settled) return settled;
              const outcome = await probes.agent(item.vmId, runStartedAt, seen, item);
              // The row's updatedAt says the wait is alive, which the stuck-batch sweep reads.
              if (!outcome.done && outcome.progressAt) await touchItem(item.id);
              return outcome;
            },
          );
          // A row the apply already settled keeps its own reason; only a row still live gets the
          // wait's verdict written over it.
          if (!(await alreadySettled(item.id))) {
            if (outcome.ok) await stepRun(`done-${item.vmId}`, () => doneItem(item.id));
            else await stepRun(`failed-${item.vmId}`, () => failItem(item.id, `it ${outcome.why}`));
          }
        }),
      );
      // A breath between waves, so the firewall's update window bookkeeping and the proxy resync
      // it triggers are not asked for three more boxes in the same instant.
      if (i + AGENT_CONCURRENCY < agentItems.length) await stepSleep(`between-waves-${i}`, 5_000);
    }
  }

  return stepRun("settle-batch", () => settleBatch(batchId));
}

/**
 * Count the rows and close the batch. Failed if nothing ran, otherwise done with the tally.
 *
 * **It settles nothing that is already settled, and says nothing about a batch it did not close.**
 * A batch the owner cancelled runs through here on the workflow's next step — the invocation is
 * still alive, it just has nothing left to do — and an unconditional `emit` put "Organisation update
 * finished: 0 updated", as an error, in the feed right under "Cancelled: …".
 */
export async function settleBatch(batchId: string): Promise<{ done: number; failed: number; skipped: number }> {
  const batch = await db.query.updateBatch.findFirst({ where: eq(updateBatch.id, batchId) });
  if (!batch) return { done: 0, failed: 0, skipped: 0 };
  const settledHere = OPEN_BATCH_STATUSES.includes(batch.status);
  const items = await itemsOf(batchId);
  const done = items.filter((i) => i.state === "done").length;
  const failed = items.filter((i) => i.state === "failed").length;
  const skipped = items.filter((i) => i.state === "skipped").length;
  if (!settledHere) return { done, failed, skipped };

  // `done` even when some rows failed: the batch did what it could, and the modal shows which rows
  // did not. `failed` is reserved for a batch where nothing at all was updated, which is the case
  // that needs a person.
  const status: UpdateBatchStatus = done > 0 ? "done" : "failed";
  const error = done > 0 ? null : (items.find((i) => i.error)?.error ?? "Nothing could be updated.");
  await db.update(updateBatch).set({ status, error, finishedAt: new Date() }).where(eq(updateBatch.id, batchId));
  await emit({
    type: "org.update.finished",
    organizationId: batch.organizationId,
    actorUserId: batch.requestedByUserId,
    payload: { batchId, summary: batch.summary, done, failed, skipped },
  });
  return { done, failed, skipped };
}

/**
 * Batches nobody finished.
 *
 * `runUpdateBatch` settles its own row, so the only way a batch stays `running` is that the
 * invocation went away — a deploy in the middle of one, a step that timed out, an Inngest outage,
 * or a `confirm` whose `inngest.send` never landed. That leaves a modal that says "updating" for
 * ever and, worse, blocks every future batch on the one-at-a-time rule.
 *
 * The threshold is past the longest a legitimate batch can take: the firewall's own budget plus one
 * wave of agents, plus room for the waves after it.
 */
export const BATCH_STALE_MS = FIREWALL_SETTLE_TIMEOUT_MS + AGENT_SETTLE_TIMEOUT_MS + 30 * 60_000;
/**
 * Past `BATCH_STALE_MS` a batch is left alone while one of its live rows was touched recently: the
 * workflow is waiting on an agent whose migration still reports progress (`touchItem`). Not past
 * `batchMaxMs`, which allows each wave of agents its migration ceiling.
 */
export const BATCH_ITEM_QUIET_MS = 15 * 60_000;
export function batchMaxMs(agents: number): number {
  const waves = Math.max(1, Math.ceil(agents / AGENT_CONCURRENCY));
  return FIREWALL_SETTLE_TIMEOUT_MS + waves * AGENT_MIGRATION_CEILING_MS + 30 * 60_000;
}

export async function finishStuckUpdateBatches(now: Date = new Date()): Promise<number> {
  const rows = await db.query.updateBatch.findMany({
    where: inArray(updateBatch.status, ["running"]),
  });
  let settled = 0;
  for (const row of rows) {
    const since = (row.startedAt ?? row.createdAt).getTime();
    if (now.getTime() - since < BATCH_STALE_MS) continue;
    const items = await itemsOf(row.id);
    const agents = items.filter((i) => i.role !== "mitm").length;
    const quietSince = now.getTime() - BATCH_ITEM_QUIET_MS;
    const busy = items.some((i) => LIVE_ITEM_STATES.includes(i.state) && i.updatedAt.getTime() >= quietSince);
    if (busy && now.getTime() - since < batchMaxMs(agents)) continue;
    await db
      .update(updateBatchItem)
      .set({ state: "failed", error: "Nobody finished this update. Start it again.", finishedAt: now })
      .where(and(eq(updateBatchItem.batchId, row.id), inArray(updateBatchItem.state, LIVE_ITEM_STATES)));
    await settleBatch(row.id);
    settled++;
  }
  return settled;
}
