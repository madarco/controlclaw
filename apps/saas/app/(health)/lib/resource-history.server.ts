import "server-only";
import { and, asc, eq, gte } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { db } from "@/lib/db";
import { agentMetric } from "@/lib/db/schema/metrics";
import { vm } from "@/lib/db/schema/vm";
import { downsample, HOUR_MS, SERIES_HOURS, SERIES_STEP_MS, type ResourceSeries } from "./metrics";

/**
 * An agent's CPU and memory over the last 24 hours, in 15-minute points, from its minute samples
 * (`agent_metric`). At most 1,440 narrow rows, on the (organization_id, vm_id, bucket) index.
 */
export async function resourceSeries(organizationId: string, vmId: string, now: Date = new Date()): Promise<ResourceSeries> {
  const agent = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw")),
    columns: { id: true },
  });
  if (!agent) throw new ORPCError("NOT_FOUND", { message: "Agent not found." });
  // From the start of the oldest slot the line draws.
  const since = new Date(Math.floor(now.getTime() / SERIES_STEP_MS) * SERIES_STEP_MS - SERIES_HOURS * HOUR_MS + SERIES_STEP_MS);
  const rows = await db
    .select({ bucket: agentMetric.bucket, cpuPct: agentMetric.cpuPct, memPct: agentMetric.memPct })
    .from(agentMetric)
    .where(and(eq(agentMetric.organizationId, organizationId), eq(agentMetric.vmId, vmId), eq(agentMetric.resolution, "minute"), gte(agentMetric.bucket, since)))
    .orderBy(asc(agentMetric.bucket));
  return downsample(
    rows.map((r) => ({ at: r.bucket.getTime(), cpuPct: r.cpuPct, memPct: r.memPct })),
    now.getTime(),
  );
}
