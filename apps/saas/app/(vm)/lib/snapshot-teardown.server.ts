import "server-only";
import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { vmSnapshot } from "@/lib/db/schema/vm-snapshot";
import { teardownAgentVm } from "./vm-teardown";

/**
 * Take apart a box that is still sitting in `deleting`. Idempotent: a row that has already gone is a
 * success, which is what makes an Inngest retry (`inngest/snapshot.ts`) and the nightly
 * `prune-vm-snapshots` cron job safe to run over each other.
 */
export async function finishDeferredTeardown(
  vmId: string,
  actorUserId: string | null,
  opts: { keepFirewall?: boolean } = {},
): Promise<{ torn: boolean }> {
  const row = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
  if (!row) return { torn: false };
  if (row.status !== "deleting") {
    // Somebody (or something) changed their mind. Leave the box alone.
    console.warn("deferred teardown skipped: the box is no longer deleting", { vmId, status: row.status });
    return { torn: false };
  }
  await teardownAgentVm(row, actorUserId, opts);
  return { torn: true };
}

/** How long a box may sit in `deleting` before the sweep finishes the job itself. */
const STUCK_DELETING_MS = 60 * 60 * 1000;

/**
 * Boxes whose pre-delete snapshot settled but whose teardown never ran — an Inngest event that never
 * arrived, or a function that gave up. Without this a failure between the two would leave a customer
 * paying for a server they deleted. Run nightly by the `prune-vm-snapshots` cron job.
 */
export async function finishStuckTeardowns(now = new Date()): Promise<{ torn: number }> {
  const stuck = await db
    .select({ vmId: vm.id, createdBy: vmSnapshot.createdBy })
    .from(vm)
    .innerJoin(vmSnapshot, eq(vmSnapshot.vmId, vm.id))
    .where(
      and(
        eq(vm.status, "deleting"),
        eq(vmSnapshot.reason, "pre_delete"),
        // Not `creating`: an image still being copied locks the server, so the delete would fail.
        inArray(vmSnapshot.status, ["ready", "failed", "deleted", "expired"]),
        lt(vm.updatedAt, new Date(now.getTime() - STUCK_DELETING_MS)),
      ),
    )
    .limit(50);

  let torn = 0;
  for (const row of stuck) {
    try {
      const done = await finishDeferredTeardown(row.vmId, row.createdBy);
      if (done.torn) torn++;
    } catch (error) {
      console.error("stuck teardown failed", { vmId: row.vmId, error });
    }
  }
  return { torn };
}
