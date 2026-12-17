import { vmResizeRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { runResize } from "../resize.server";

/**
 * The durable half of changing an agent's size.
 *
 * Nothing here beyond the wiring: every step lives in `resize.server.ts` so the DB-backed test can
 * drive the identical sequence with a plain `await` in place of `step.run`, the way
 * `inngest/snapshot.ts` does.
 *
 * **`retries: 0` on purpose.** The function owns its own recovery — a failure rolls the box back
 * onto its old type and settles the row — so an Inngest retry would find a settled row and skip
 * (`runResize` returns `skipped`), or, worse, start a second shutdown on a box that is already
 * back. Retrying a half-finished machine migration is not something to do automatically.
 */
export const resizeVmBox = defineJob(
  { id: "resize-vm-box", name: "Change an agent's machine size", retries: 0 },
  vmResizeRequested,
  async ({ event, step }) =>
    runResize(
      event.data.resizeId,
      (name, fn) => step.run(name, fn) as ReturnType<typeof fn>,
      async (name, ms) => {
        await step.sleep(name, `${Math.round(ms / 1000)}s`);
      },
    ),
);

// Resizes nobody finished: `resizeVmBox` has no retries and settles its own row, so a `vm_resize`
// row stays `running` only when the invocation itself went away (a deploy, a step that timed out,
// an Inngest outage). `finishStuckResizes` settles those every quarter of an hour against a
// 45-minute threshold, as the `resize-sweep` Vercel Cron job (docs/ops/cron.md).
