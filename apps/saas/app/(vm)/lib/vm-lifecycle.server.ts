import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";

/**
 * Lifecycle transitions a box can be put through from outside its own reports.
 *
 * Kept out of `provisioning.ts`: that file is deliberately importable without `server-only` so
 * its cloud-init builders can be unit-tested under plain Node, and `@/lib/events` is not.
 */

/**
 * Mark a box that never finished provisioning as failed.
 *
 * `POST /api/vm-agent/provision` does this when cloud-init reports a non-zero exit, but a box
 * whose cloud-init died before it could report anything stays `creating` forever, and the
 * console refuses to delete a box that is still coming up. This is the way out: the same
 * transition the provision report makes, so the customer sees the same "provisioning failed"
 * state and can delete the box themselves.
 *
 * Only for a box still bootstrapping — a box that is running, off or already in error is left
 * alone, and `false` comes back.
 */
export async function markProvisioningFailed(
  box: Pick<typeof vm.$inferSelect, "id" | "organizationId" | "name" | "role" | "status">,
  reason: string,
): Promise<boolean> {
  if (box.status !== "creating" && box.status !== "initializing") return false;
  await db.update(vm).set({ status: "error", errorMessage: reason }).where(eq(vm.id, box.id));
  await emit({
    type: "vm.provision_failed",
    organizationId: box.organizationId,
    payload: { vmId: box.id, name: box.name, role: box.role, task: null, rc: null, reason },
  });
  return true;
}
