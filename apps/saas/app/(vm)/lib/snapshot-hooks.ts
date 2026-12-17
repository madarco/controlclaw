import { vmSnapshotPreDelete } from "@/lib/inngest/client";
import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import type { VmSnapshotRow } from "@/lib/db/schema/vm-snapshot";
import { snapshotHookEnabled, type SnapshotHook } from "./snapshot-provider";
import { startSnapshot, tellWatcher, toSnapshotVm } from "./snapshots.server";

/**
 * The two automatic snapshots, and nothing else. Whether either runs at all is `snapshotHookEnabled`
 * in `snapshot-provider.ts` — off unless an operator sets `VM_SNAPSHOT_HOOKS`.
 *
 * Both hooks are best effort by design: a snapshot that cannot be started must never stop an update
 * or a delete. They log and return.
 */

/**
 * Snapshot a box before it starts pulling new software. Called when the update is proposed rather
 * than when the code is confirmed: the image is then of the disk as it is *now*, which is the whole
 * point, and it has the round trip with the customer to finish copying in. An update nobody confirms
 * leaves a snapshot that retention throws away on its own.
 */
export async function snapshotBeforeUpdate(vmId: string, actorUserId: string | null): Promise<VmSnapshotRow | null> {
  if (!snapshotHookEnabled("pre_update")) return null;
  try {
    const row = await db.query.vm.findFirst({ where: eq(vm.id, vmId) });
    if (!row || !row.hetznerServerId) return null;
    return await startSnapshot({ box: toSnapshotVm(row), reason: "pre_update", createdBy: actorUserId });
  } catch (error) {
    // Never block an update on this. The operator sees the failure in the snapshot list.
    console.error("pre-update snapshot failed", { vmId, error });
    return null;
  }
}

/**
 * Snapshot a box before it is deleted, and hand the rest of the teardown to Inngest.
 *
 * A provider images a running server asynchronously and locks it while it does, so the server cannot
 * be deleted until the image is finished. That is why this is the one hook that changes the shape of
 * an operation: with it on, `deleteVm` marks the row `deleting`, starts the image and returns, and
 * `vm/snapshot.pre-delete` finishes the teardown once the image has settled (whether it succeeded or
 * not — an operator would rather lose an image than keep paying for a server nobody wanted).
 *
 * Returns the snapshot row when the caller should defer, and null when it should tear down now.
 */
export async function snapshotBeforeDelete(
  row: typeof vm.$inferSelect,
  actorUserId: string | null,
  /** Carried across the deferral, because the choice is made in the dialog and applied minutes later. */
  opts: { keepFirewall?: boolean } = {},
): Promise<VmSnapshotRow | null> {
  if (!snapshotHookEnabled("pre_delete")) return null;
  if (!row.hetznerServerId) return null;
  let snapshot: VmSnapshotRow;
  try {
    snapshot = await startSnapshot({ box: toSnapshotVm(row), reason: "pre_delete", createdBy: actorUserId });
  } catch (error) {
    // Nothing was started, so nothing locks the server: delete it now, as if the hook were off.
    console.error("pre-delete snapshot failed; deleting the box without one", { vmId: row.id, error });
    return null;
  }
  // The image is already being copied and the server is locked until it finishes, so deleting now
  // would fail whatever happens next. Defer either way: if nobody could be told, the daily sweep
  // picks up a box left `deleting` whose pre-delete snapshot has settled.
  await tellWatcher(vmSnapshotPreDelete.create({ snapshotId: snapshot.id, vmId: row.id, actorUserId, keepFirewall: opts.keepFirewall }));
  return snapshot;
}
