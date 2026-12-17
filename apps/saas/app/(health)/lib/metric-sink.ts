import "server-only";
import { db, cuid } from "@/lib/db";
import { agentMetric } from "@/lib/db/schema/metrics";
import { vm } from "@/lib/db/schema/vm";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
// Type only: the registry imports this file, so a value import would be a cycle.
import type { ActivitySink } from "@/app/(vm)/lib/activity-sinks";
import { recordSampleProblems } from "@/app/(problems)/lib/problems.server";
import { batchSkewMs, metricRecordSchema, minuteBucket, type MetricRecord } from "./metrics";

/**
 * The `metric` source: an agent's own CPU, memory and disk samples, one a minute, into
 * `agent_metric` as minute rows. Only an agent ships them. Idempotent on (vm_id, resolution,
 * bucket): a batch the box sends again, or two samples in one minute, keep the first row. A box
 * clock ahead of ours moves the whole batch back (`batchSkewMs`), so no queued sample is lost to it.
 */
export const metricSink: ActivitySink<MetricRecord> = {
  source: "metric",
  schema: metricRecordSchema,
  roles: ["openclaw"],
  async write(records, ctx) {
    const rows = new Map<number, typeof agentMetric.$inferInsert>();
    const skew = batchSkewMs(records.map((r) => r.ts), ctx.now);
    for (const r of records) {
      const bucket = minuteBucket(r.ts, ctx.now, skew);
      if (!bucket || rows.has(bucket.getTime())) continue;
      rows.set(bucket.getTime(), {
        id: cuid(),
        organizationId: ctx.organizationId,
        vmId: ctx.vmId,
        bucket,
        resolution: "minute",
        cpuPct: r.cpu_pct ?? null,
        memPct: r.mem_pct ?? null,
        diskPct: r.disk_pct ?? null,
        diskVolume: r.disk_volume ?? null,
        load1: r.load1 ?? null,
      });
    }
    // The newest sample says how the agent is now: its OpenClaw, channels and disk, for the
    // problems list. The agent ships right after it samples, so the newest is the current one.
    const newest = records.reduce<MetricRecord | null>((a, r) => (!a || r.ts > a.ts ? r : a), null);
    if (newest) {
      // When they arrived, by our clock: what "can't reach the internet" reads (problems.server.ts).
      // `updated_at` is kept as it is: it means "the row changed", which several checks read, and a
      // sample every minute would make every agent look just changed.
      // At most every 30 s: the row is wide and read often, and a minute's precision is all it needs.
      const at = new Date(ctx.now);
      await db
        .update(vm)
        .set({ samplesSeenAt: at, updatedAt: sql`${vm.updatedAt}` })
        .where(and(eq(vm.id, ctx.vmId), or(isNull(vm.samplesSeenAt), lt(vm.samplesSeenAt, new Date(at.getTime() - 30_000)))));
      await recordSampleProblems(
        ctx.organizationId,
        ctx.vmId,
        { ts: newest.ts, openclaw: newest.openclaw, channels: newest.channels, diskPct: newest.disk_pct ?? null, diskVolume: newest.disk_volume ?? null },
        new Date(ctx.now),
      );
    }
    if (rows.size === 0) return 0;
    const inserted = await db
      .insert(agentMetric)
      .values([...rows.values()])
      .onConflictDoNothing({ target: [agentMetric.vmId, agentMetric.resolution, agentMetric.bucket] })
      .returning({ id: agentMetric.id });
    return inserted.length;
  },
};
