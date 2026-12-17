import { orgUpdateRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { runUpdateBatch } from "../update-all.server";

/**
 * The durable half of updating a whole organization (T-100).
 *
 * Nothing here beyond the wiring: every step lives in `update-all.server.ts` so the DB-backed test
 * can drive the identical sequence with a plain `await` in place of `step.run`, the way
 * `inngest/resize.ts` does.
 *
 * **`retries: 0` on purpose.** The function owns its own recovery — a box that would not start, or
 * a run that did not finish in time, settles its own row and the rest of the batch carries on — so
 * an Inngest retry would find settled rows and start nothing, or worse, ask the firewall to spend
 * its grant on a box that is already installing. Batches whose invocation went away entirely are
 * the sweep's job below, not a retry's.
 *
 * **`concurrency` by organization.** A batch's steps hold open for tens of minutes while boxes
 * install, and two batches for one organization must never overlap: they would both ask the same
 * firewall to update itself. The one-at-a-time rule in `openBatch` is the real guard; this is the
 * second one, at the level that can see across invocations.
 */
export const updateOrgBoxes = defineJob(
  {
    id: "update-org-boxes",
    name: "Update every box in an organization",
    retries: 0,
    // Keyed on the organisation, not global: two organisations updating at once is normal, two
    // batches for ONE organisation is not — they would both ask the same firewall to update itself.
    // `openBatch` is a read-then-write with no constraint behind it, so two tabs (or the Overview
    // island and the Firewall panel) can both pass it; this is the guard that sees across
    // invocations. `limit: 1` queues the second rather than dropping it, and it then finds a batch
    // that is no longer `running` and returns having started nothing.
    concurrency: { key: "event.data.organizationId", limit: 1 },
  },
  orgUpdateRequested,
  async ({ event, step }) =>
    runUpdateBatch(
      event.data.batchId,
      (name, fn) => step.run(name, fn) as ReturnType<typeof fn>,
      async (name, ms) => {
        await step.sleep(name, `${Math.round(ms / 1000)}s`);
      },
    ),
);

// Batches nobody finished: `updateOrgBoxes` has no retries and settles its own row, so an
// `org_update_batch` row stays `running` only when the invocation went away (a deploy, a step that
// timed out, an Inngest outage, a confirm whose `inngest.send` never landed). That would block every
// future batch for the organization. `finishStuckUpdateBatches` settles them every half hour against
// `BATCH_STALE_MS`, as the `update-batch-sweep` Vercel Cron job (docs/ops/cron.md).
