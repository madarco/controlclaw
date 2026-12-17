import { pgTable, text, timestamp, real, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";

/**
 * CPU, memory and disk of an agent over time (docs/plans/agent-stats.md, step 2): the vm-agent
 * samples itself once a minute and ships the samples with its activity log (`metric` sink,
 * `app/(health)/lib/metric-sink.ts`). Minute rows are averaged into hour rows after 48 hours, and
 * hour rows go after 90 days (`app/(health)/lib/metric-retention.ts`).
 *
 * Numbers only. Every value is nullable: a reading the box could not take is null, and a gap in
 * the rows (the box was off) is a gap, never a zero.
 */
export const agentMetric = pgTable(
  "agent_metric",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The agent. No FK: rows outlive a deleted box like activity rows do, and the prune removes them. */
    vmId: text("vm_id").notNull(),
    /** The start of the minute or the hour, UTC. */
    bucket: timestamp("bucket").notNull(),
    /** `minute` | `hour` */
    resolution: text("resolution").notNull(),
    cpuPct: real("cpu_pct"),
    memPct: real("mem_pct"),
    diskPct: real("disk_pct"),
    /** `system` | `data`: which volume `disk_pct` is about (the fuller one). */
    diskVolume: text("disk_volume"),
    load1: real("load1"),
  },
  (t) => [
    uniqueIndex("agent_metric_vm_resolution_bucket").on(t.vmId, t.resolution, t.bucket),
    index("agent_metric_org_vm_bucket_idx").on(t.organizationId, t.vmId, t.bucket),
    // The nightly rollup and prune: every agent's rows of one resolution before a time.
    index("agent_metric_resolution_bucket_idx").on(t.resolution, t.bucket),
  ],
);

export type AgentMetric = typeof agentMetric.$inferSelect;
