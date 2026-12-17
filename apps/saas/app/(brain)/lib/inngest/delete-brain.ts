import { brainDeleteRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { runFinishBrainDelete } from "../brain.server";

/**
 * The durable half of deleting the organization's brain: wait for its final backup, then delete it
 * (docs/plans/gbrain.md §10). Every step is in `brain.server.ts`, so the DB test drives the same
 * sequence with plain awaits.
 *
 * `retries: 0`: the function settles the brain either way (deleted, or kept and back to running),
 * and a retry after a delete that half ran would find the row gone and stop.
 */
export const deleteBrainAfterBackup = defineJob(
  { id: "delete-brain-after-backup", name: "Delete the brain after its final backup", retries: 0 },
  brainDeleteRequested,
  async ({ event, step }) =>
    runFinishBrainDelete(event.data.brainId, event.data.backupId, {
      run: (name, fn) => step.run(name, fn) as ReturnType<typeof fn>,
      sleep: async (name, ms) => {
        await step.sleep(name, `${Math.round(ms / 1000)}s`);
      },
    }),
);
