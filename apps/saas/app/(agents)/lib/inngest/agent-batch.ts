import { agentBatchRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { runAgentBatch } from "../agent-batch.server";

/**
 * The durable half of creating several agents at once. Nothing here beyond the wiring: every step
 * is in `agent-batch.server.ts`, so the DB-backed test drives the same sequence.
 *
 * **`retries: 0` on purpose.** A row that cannot be created settles itself as `failed` and the
 * next one starts; a retry of the function would find nothing queued. A run that goes away
 * entirely is the `agent-batch-sweep` Vercel Cron job's work (`finishStuckAgentBatches`, every ten
 * minutes against a twenty-minute threshold, docs/ops/cron.md).
 *
 * **`concurrency` by organization, limit 1.** One batch at a time for an organization, and inside
 * it one row at a time: the plan's limit is read with no other create of the batch in flight, and
 * the first row builds the firewall before anything needs it.
 */
export const createAgentBatch = defineJob(
  {
    id: "create-agent-batch",
    name: "Create several agents from a template",
    retries: 0,
    concurrency: { key: "event.data.organizationId", limit: 1 },
  },
  agentBatchRequested,
  async ({ event, step }) => runAgentBatch(event.data.batchId, (name, fn) => step.run(name, fn) as ReturnType<typeof fn>),
);
