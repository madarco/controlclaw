import { z } from "zod";
import type { UpdateBatchItemState, UpdateBatchStatus } from "@/lib/db/schema/update-all";
import type { ReleaseChanges } from "./releases";
import { sameCommit, type UpdateAvailableView } from "./update-available";

/** Updating a whole organization in one go. See `docs/features/agent-updates.md` (T-100). */

/** A queued batch the firewall never picked up within this window is shown as stuck. */
export const UPDATE_BATCH_STUCK_MS = 2 * 60_000;

export const startUpdateAllSchema = z.object({
  /**
   * Which boxes to put in the batch. Absent means "every box that has something to install", which
   * is what "Update all" sends; the modal's per-row Update sends one id.
   *
   * The server still plans the batch itself — it decides what is skippable and what is current —
   * so this only ever narrows the set, never widens it past what the org actually holds.
   */
  vmIds: z.array(z.string().min(1)).max(50).optional(),
});
export const updateBatchIdSchema = z.object({ batchId: z.string().min(1) });
export const confirmUpdateAllSchema = z.object({
  batchId: z.string().min(1),
  code: z.string().trim().min(4).max(16),
});

/**
 * Why a box is in the list but will not be touched.
 *
 * Listed rather than dropped, because a list that silently omits a box is how an owner comes to
 * believe it was updated. Each one is a state the owner can act on somewhere else in the console,
 * which is why the reason is specific rather than "not eligible".
 */
export type UpdateSkipReason =
  | "locked"
  | "killed"
  | "stopped"
  | "resizing"
  | "unsupported"
  | "busy"
  // The four below are set by the nightly automatic update only (`auto-update-guard.ts`).
  | "auto_same"
  | "auto_newer"
  | "auto_waiting"
  | "auto_unknown";

export const SKIP_REASON_TEXT: Record<UpdateSkipReason, string> = {
  locked: "Its disk is locked. Open it first.",
  killed: "It is under an emergency stop.",
  stopped: "It is stopped. Start it first.",
  resizing: "Its machine size is being changed.",
  unsupported: "It was created before in-place updates and has to be rebuilt.",
  busy: "It already has an update of its own in progress.",
  auto_same: "Already on the release this update would install.",
  auto_newer: "Already on a newer release.",
  auto_waiting: "Waiting for a release that has been public for a day.",
  auto_unknown: "The console could not check which release this update would install. It waits for the next night.",
};

/** Shaped for `useFirewallChange`, so the modal reuses the consent UI unchanged. */
export type UpdateBatchView = {
  id: string;
  summary: string;
  status: UpdateBatchStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  stuck: boolean;
  items: UpdateBatchItemView[];
};

export type UpdateBatchItemView = {
  id: string;
  vmId: string;
  role: "mitm" | "openclaw" | "gbrain";
  name: string;
  position: number;
  state: UpdateBatchItemState;
  /** The sentence under the row when `state` is `skipped`. */
  skipReason: string | null;
  error: string | null;
  fromCommit: string | null;
  toCommit: string | null;
  /** The two above as people read them. Fall back to the commit on rows from before versions. */
  fromVersion: string | null;
  toVersion: string | null;
  startedAt: string | null;
  finishedAt: string | null;
};

/**
 * One row of the modal before anything has been proposed: what the box is on, what it would get,
 * and whether it can be done at all.
 *
 * A plan is a read. It is recomputed every time the modal opens rather than stored, because every
 * input to it — the box's status, its disk, its kill state, what GitHub offers — moves on its own.
 */
export type UpdatePlanRow = {
  vmId: string;
  role: "mitm" | "openclaw" | "gbrain";
  name: string;
  /** What the box says it is running now. */
  installedCommit: string | null;
  installedDate: string | null;
  /** What the box runs, as people read it: "1.2.0", "before 1.0.0", "1 Oct build". */
  installedVersion: string | null;
  available: UpdateAvailableView;
  /** Null when this box would be updated. */
  skip: UpdateSkipReason | null;
  skipText: string | null;
};

/**
 * The one changelog the Update everything dialog shows above its rows: the widest one on offer,
 * from the box furthest behind. Boxes in one organisation update from the same branch, so the
 * others' lists are the top of this one. Null when no row has a newer version to describe.
 */
export function planReleaseNotes(rows: readonly UpdatePlanRow[]): { from: string | null; to: string | null; changes: ReleaseChanges } | null {
  let best: UpdatePlanRow | null = null;
  const size = (r: UpdatePlanRow) => r.available.changes.lines.length + r.available.changes.more;
  for (const row of rows) {
    if (row.skip || row.available.state !== "available") continue;
    if (!best || size(row) > size(best)) best = row;
  }
  if (!best) return null;
  return { from: best.installedVersion, to: best.available.toVersion, changes: best.available.changes };
}

/**
 * Whether "Update all" would do this row.
 *
 * `unknown` counts, and that is deliberate. The console not being able to reach GitHub says nothing
 * about the box: its Update button still works, and what gets installed is decided on the box from
 * a pin we never send. Skipping it would make the batch STRICTER than pressing Update on that box's
 * own page, which is the one thing these two controls must not disagree about — and it would mean a
 * GitHub outage, or a box updating from somewhere we cannot see (a dev-secured pair), silently
 * updates nothing while saying everything is fine.
 *
 * The cost is that on an outage "Update all" reinstalls boxes that may already be current. That is
 * harmless — an update of a box that is current reinstalls the same commit — and the row says
 * "Could not check" rather than pretending otherwise.
 */
export function wouldUpdate(row: Pick<UpdatePlanRow, "skip" | "available">): boolean {
  return !row.skip && row.available.state !== "current";
}

/**
 * Whether to draw the "Update everything" button: any box with something to install, or a batch
 * already in flight whose progress it shows. It used to wait for two boxes, on the grounds that one
 * box's own Update button does the job; since the button sits in the console header, it is the one
 * place every page can say "something is waiting", and one box is enough to say it.
 */
export function offerUpdateEverything(plan: Pick<UpdatePlanView, "supported" | "newer"> | null | undefined, batch: unknown): boolean {
  return (plan?.supported ?? false) && ((plan?.newer ?? 0) > 0 || !!batch);
}

/**
 * Rows with newer software the console actually found, as opposed to `updatable`, which also counts
 * the ones it could not check. The header and the Overview say "N boxes have newer software" from
 * this: on a GitHub outage every row is `unknown`, and lighting the header on every page to say so
 * would be a claim the console cannot make.
 */
export function countNewer(rows: readonly Pick<UpdatePlanRow, "skip" | "available">[]): number {
  return rows.filter((r) => wouldUpdate(r) && r.available.state === "available").length;
}

export type UpdatePlanView = {
  /** False when this org has no firewall, or its firewall is too old to hold a batch. */
  supported: boolean;
  /** Why not, when `supported` is false. */
  unsupportedReason: string | null;
  /** The firewall first, then the agents, in the order the batch would run them. */
  rows: UpdatePlanRow[];
  /** How many rows would actually be updated. The button says nothing else when this is 0. */
  updatable: number;
  /** How many of those are known to have newer software (`countNewer`). */
  newer: number;
  /** A batch already in flight, whose progress the modal shows instead of a fresh plan. */
  batch: UpdateBatchView | null;
  /**
   * Nobody gets confirmation codes, and the firewall's build applies a batch on first use: the batch
   * starts with no code. False (or absent) when a code will be asked for, or the firewall is older.
   */
  firstUse?: boolean;
  /**
   * When the console last asked GitHub what these boxes could install (ISO). The answer is cached
   * for minutes, so this is older than the plan itself; the Overview's "All up to date" says it.
   */
  checkedAt: string | null;
};

/**
 * The batch item's commits: what the box ran when the batch was planned, and what it should run
 * after. Both short, both nullable (a box that never reported a release has no `fromCommit`, and
 * `toCommit` is null when GitHub could not be read).
 */
export type SettleTarget = { fromCommit: string | null; toCommit: string | null };

/**
 * Whether a `done` is this run's, going by the commit the box now reports.
 *
 * The second way past the `sawRunning` rule, needed since the firewall's update got fast: it
 * finishes in under two minutes and does not beat while it runs, so no beat ever carries a running
 * phase, and a gate that only trusted `sawRunning` waited out its whole budget on a run that had
 * finished (prod, 2026-09-30).
 *
 * A leftover `done` belongs to the run that installed `fromCommit`. If the box now reports
 * `toCommit`, and that is a different commit, a run since the batch was planned moved it there,
 * and that run is this one. Both commits have to be known and different, or this answers no and
 * the caller falls back to waiting to see the run.
 */
export function landedOnTarget(reportedCommit: string | null | undefined, target: SettleTarget): boolean {
  if (!target.toCommit || !target.fromCommit) return false;
  if (sameCommit(target.fromCommit, target.toCommit)) return false;
  return sameCommit(reportedCommit, target.toCommit);
}
