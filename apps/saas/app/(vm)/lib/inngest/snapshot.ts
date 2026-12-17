import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vmSnapshotPreDelete, vmSnapshotRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { vmSnapshot } from "@/lib/db/schema/vm-snapshot";
import { pollSnapshot } from "../snapshots.server";
import { finishDeferredTeardown } from "../snapshot-teardown.server";

/**
 * The background half of whole-server snapshots. A provider copies a disk for minutes, so nothing
 * here belongs in a request:
 *
 * - `watchVmSnapshot` follows one snapshot to `ready` or `failed`.
 * - `snapshotThenDeleteVm` does the same and then finishes the delete the pre-delete hook deferred.
 * - The nightly `prune-vm-snapshots` Vercel Cron job (`app/(cron)/lib/jobs.ts`, docs/ops/cron.md)
 *   deletes expired images and picks up any teardown the two above dropped (`snapshot-teardown.server.ts`).
 */

/** Long enough for a 40 GB box (minutes), short enough that a stuck action is visible the same day. */
const POLL_ATTEMPTS = 40;
const POLL_INTERVAL = "30s";

/** `step.run` / `step.sleep`, passed in as functions the way `provision-agent.ts` does. */
type RunStep = <T>(id: string, fn: () => Promise<T>) => Promise<T>;
type SleepStep = (id: string, duration: string) => Promise<void>;

type Settled = { done: boolean; status: string };

/** Poll until the snapshot settles. Returns the last thing the provider said. */
async function followSnapshot(snapshotId: string, run: RunStep, sleep: SleepStep): Promise<Settled> {
  let last: Settled = { done: false, status: "creating" };
  for (let i = 0; i < POLL_ATTEMPTS; i++) {
    last = await run(`poll-${i}`, () => pollSnapshot(snapshotId));
    if (last.done) return last;
    await sleep(`wait-${i}`, POLL_INTERVAL);
  }
  // Out of patience. The row stays `creating` with its provider image id, so an operator and the
  // nightly sweep can still see it; nothing is deleted on a guess.
  await run("timed-out", async () => {
    await db
      .update(vmSnapshot)
      .set({ error: `The provider was still copying after ${POLL_ATTEMPTS} checks; giving up on watching it` })
      .where(and(eq(vmSnapshot.id, snapshotId), eq(vmSnapshot.status, "creating")));
    return null;
  });
  return last;
}

export const watchVmSnapshot = defineJob(
  { id: "watch-vm-snapshot", name: "Follow a VM snapshot to completion", retries: 2 },
  vmSnapshotRequested,
  async ({ event, step }) =>
    followSnapshot(
      event.data.snapshotId,
      (name, fn) => step.run(name, fn) as ReturnType<typeof fn>,
      async (name, duration) => {
        await step.sleep(name, duration);
      },
    ),
);

/**
 * The deferred half of a delete with the pre-delete hook on: wait for the image, then take the box
 * apart. The teardown runs whether the image succeeded or not — the customer asked for the box to go,
 * and a server nobody wanted must not keep billing because an image failed.
 */
export const snapshotThenDeleteVm = defineJob(
  { id: "snapshot-then-delete-vm", name: "Finish deleting a box once its snapshot is taken", retries: 3 },
  vmSnapshotPreDelete,
  async ({ event, step }) => {
    const { snapshotId, vmId, actorUserId } = event.data;
    const settled = await followSnapshot(
      snapshotId,
      (name, fn) => step.run(name, fn) as ReturnType<typeof fn>,
      async (name, duration) => {
        await step.sleep(name, duration);
      },
    );
    if (!settled.done) {
      // The image is still being copied, which means the provider still has the server locked and
      // `deleteServer` would throw. Retrying that here only burns the function's attempts on a
      // delete that cannot succeed yet. Leave it: the nightly job polls stuck snapshots first and
      // `finishStuckTeardowns` then finishes this box.
      console.warn("pre-delete snapshot has not settled; leaving the teardown to the nightly sweep", { vmId, snapshotId });
      return { snapshot: settled.status, torn: false, deferred: true };
    }
    const result = await step.run("teardown", () => finishDeferredTeardown(vmId, actorUserId ?? null, { keepFirewall: event.data.keepFirewall }));
    return { snapshot: settled.status, ...result, deferred: false };
  },
);
