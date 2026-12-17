import "server-only";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { and, inArray, lt, sql, type SQL } from "drizzle-orm";
import { ACTIVITY_RETENTION_DAYS, ROUTINE_ACTIVITY_RETENTION_DAYS } from "./activity-ingest.schema";
import { pruneEgressHourly, reconcileEgressHourlyDay, RECONCILE_DAYS } from "@/app/(mitm)/lib/firewall-stats.server";
import { pruneRuleHourly } from "@/app/(security)/lib/rule-metrics.server";
import { pruneTeamChatStats } from "@/app/(mitm)/lib/team-chat-stats.sink";
import { pruneBrainStats } from "@/app/(brain)/lib/brain-stats.server";
import { pruneAgentSessions } from "@/app/(health)/lib/session-sink";
import { pruneAgentMetricHours, rollupAgentMetrics } from "@/app/(health)/lib/metric-retention";
import { pruneAiUsage } from "@/app/(llm)/lib/ai-quota-samples.server";

const BATCH = 5000;
const MAX_BATCHES = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A routine network row (`isRoutineRecord`, flagged at ingest). Written out as literals, not bound
 * parameters, so the planner matches it to the partial index `agent_activity_routine_occurred_idx`,
 * which holds only these rows.
 */
const ROUTINE_EGRESS = sql`(${agentActivity.source} = 'egress' and ${agentActivity.detail} ? 'routine')`;

/** Deletes the rows `where` matches in bounded batches, so a busy month never turns into one long lock. */
async function deleteInBatches(where: SQL | undefined): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const stale = db.select({ id: agentActivity.id }).from(agentActivity).where(where).limit(BATCH);
    const gone = await db
      .delete(agentActivity)
      .where(inArray(agentActivity.id, sql`(${stale})`))
      .returning({ id: agentActivity.id });
    deleted += gone.length;
    if (gone.length < BATCH) break;
  }
  return deleted;
}

/**
 * Nightly prune of `agent_activity` (the per-request network log): every row past
 * ACTIVITY_RETENTION_DAYS, then routine network rows past ROUTINE_ACTIVITY_RETENTION_DAYS. The
 * counts keep the routine rows: `egress_hourly` and `rule_hourly` were bumped when they came in,
 * and the nightly reconcile only recounts hours whose routine rows are all still stored
 * (`RECONCILE_DAYS`). Exported so the e2e test can run a pass directly.
 */
export async function pruneAgentActivity(
  now = new Date(),
): Promise<{ deleted: number; cutoff: string; routineDeleted: number; routineCutoff: string }> {
  const cutoff = new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS);
  const deleted = await deleteInBatches(lt(agentActivity.occurredAt, cutoff));
  const routineCutoff = new Date(now.getTime() - ROUTINE_ACTIVITY_RETENTION_DAYS * DAY_MS);
  const routineDeleted = await deleteInBatches(and(ROUTINE_EGRESS, lt(agentActivity.occurredAt, routineCutoff)));
  return { deleted, cutoff: cutoff.toISOString(), routineDeleted, routineCutoff: routineCutoff.toISOString() };
}

/**
 * The nightly prunes run as three Vercel Cron jobs, fifteen minutes apart so each has finished (or
 * been stopped at its 800-second limit) before the next starts (`app/(cron)/lib/jobs.ts`,
 * docs/ops/cron.md): `prune-activity` (the function above), then the two lists below. A list runs
 * in order inside one job; a step that fails is logged, the next one still runs, and the list runs
 * again the next night. A step not reached before the job's time runs out is reported as such. A
 * table with its own retention (a rollup, resource samples) adds its step to the list it belongs
 * with. The result goes into the job's JSON response.
 */
export type PruneStep = { id: string; run: (now: Date) => Promise<unknown> };

/**
 * The Firewall Overview's hourly counts: kept 13 months, then set from the raw rows for the days
 * those still fully cover, one step per day, the most recent first. Prune comes first so a slow
 * reconcile never holds it up; a reconcile step logs an organization that fails and carries on.
 */
export const PRUNE_EGRESS_STEPS: readonly PruneStep[] = [
  { id: "prune-egress-hourly", run: pruneEgressHourly },
  ...Array.from({ length: RECONCILE_DAYS }, (_, day): PruneStep => ({ id: `reconcile-egress-hourly-d${day}`, run: (now) => reconcileEgressHourlyDay(day, now) })),
];

export const PRUNE_STATS_STEPS: readonly PruneStep[] = [
  // Matches per Security rule (docs/plans/rule-metrics.md): 13 months, like the Overview's counts.
  { id: "prune-rule-hourly", run: pruneRuleHourly },
  { id: "prune-team-chat-stats", run: pruneTeamChatStats },
  { id: "prune-brain-stats", run: pruneBrainStats },
  { id: "prune-sessions", run: pruneAgentSessions },
  // Agent resource history (agent-stats step 2): minute rows into hours, then old hours out.
  { id: "agent-metric-rollup", run: rollupAgentMetrics },
  { id: "agent-metric-prune", run: pruneAgentMetricHours },
  // AI usage (docs/features/ai-usage.md): hourly tokens 13 months, the forecast's samples 62 days.
  { id: "prune-ai-usage", run: pruneAiUsage },
];
