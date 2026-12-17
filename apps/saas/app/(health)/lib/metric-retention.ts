import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentMetric } from "@/lib/db/schema/metrics";
import { HOUR_MS, METRIC_HOUR_KEEP_MS, METRIC_MINUTE_KEEP_MS } from "./metrics";

/**
 * The nightly steps for `agent_metric` (in `PRUNE_STATS_STEPS`, app/(activity)/lib/retention.server.ts).
 */

/** Hours rolled up per run, so a backlog (missed nights, many agents) is worked off over runs. */
const MAX_HOURS_PER_RUN = 14 * 24;

/**
 * Minute rows from hours that ended more than 48 hours ago become one hour row per agent and hour:
 * the average of each share, the highest disk share, and the volume of the newest minute. Then the
 * minute rows go. One statement per hour, oldest first, so each is small and a failed run leaves
 * every hour either rolled up or untouched; an hour row already there (a minute row that arrived
 * after its hour was rolled up) is merged as the larger disk share and otherwise kept.
 */
export async function rollupAgentMetrics(now = new Date()): Promise<{ hours: number; minutes: number }> {
  // Whole hours only: the cutoff is the start of an hour.
  const cutoff = Math.floor((now.getTime() - METRIC_MINUTE_KEEP_MS) / HOUR_MS) * HOUR_MS;
  const [oldest] = await db
    .select({ bucket: sql<Date>`min(${agentMetric.bucket})`.mapWith(agentMetric.bucket) })
    .from(agentMetric)
    .where(and(eq(agentMetric.resolution, "minute"), lt(agentMetric.bucket, new Date(cutoff))));
  let hours = 0;
  let minutes = 0;
  if (!oldest?.bucket) return { hours, minutes };
  const first = Math.floor(oldest.bucket.getTime() / HOUR_MS) * HOUR_MS;
  for (let h = first, n = 0; h < cutoff && n < MAX_HOURS_PER_RUN; h += HOUR_MS, n++) {
    const r = await rollupHour(new Date(h));
    hours += r.hours;
    minutes += r.minutes;
  }
  return { hours, minutes };
}

async function rollupHour(start: Date): Promise<{ hours: number; minutes: number }> {
  const from = start.toISOString();
  const to = new Date(start.getTime() + HOUR_MS).toISOString();
  const result = await db.execute<{ hours: number; minutes: number }>(sql`
    with gone as (
      delete from ${agentMetric}
      where ${agentMetric.resolution} = 'minute' and ${agentMetric.bucket} >= ${from}::timestamp and ${agentMetric.bucket} < ${to}::timestamp
      returning *
    ), hours as (
      insert into ${agentMetric} (id, organization_id, vm_id, bucket, resolution, cpu_pct, mem_pct, disk_pct, disk_volume, load1)
      select
        gen_random_uuid()::text,
        (array_agg(organization_id))[1],
        vm_id,
        ${from}::timestamp,
        'hour',
        round(avg(cpu_pct)::numeric, 1),
        round(avg(mem_pct)::numeric, 1),
        max(disk_pct),
        (array_agg(disk_volume order by bucket desc) filter (where disk_volume is not null))[1],
        round(avg(load1)::numeric, 2)
      from gone
      group by vm_id
      on conflict (vm_id, resolution, bucket) do update
        set disk_pct = greatest(${agentMetric}.disk_pct, excluded.disk_pct)
      returning 1
    )
    select (select count(*) from hours)::int as hours, (select count(*) from gone)::int as minutes
  `);
  const row = result.rows[0] ?? { hours: 0, minutes: 0 };
  return { hours: Number(row.hours), minutes: Number(row.minutes) };
}

/** Hour rows older than 90 days. */
export async function pruneAgentMetricHours(now = new Date()): Promise<{ deleted: number }> {
  const cutoff = new Date(now.getTime() - METRIC_HOUR_KEEP_MS);
  const gone = await db
    .delete(agentMetric)
    .where(and(eq(agentMetric.resolution, "hour"), lt(agentMetric.bucket, cutoff)))
    .returning({ id: agentMetric.id });
  return { deleted: gone.length };
}
