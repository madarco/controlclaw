import "server-only";
import { and, eq, lt } from "drizzle-orm";
import { db } from "@/lib/db";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { runResolvePermissionRequest } from "./permission-request.server";

/**
 * Marks pending requests past their deadline as `expired`. The queue already hides them from the
 * moment the deadline passes; this sweep settles the row, writes the event and tells open tabs.
 * OpenClaw approvals carry a 30-minute deadline; console requests usually have none. Run every
 * quarter hour by the `permission-requests-expire` Vercel Cron job (docs/ops/cron.md), together
 * with the template drafts and proposals sweeps.
 */
export async function expirePermissionRequests(now = new Date()): Promise<{ expired: number }> {
  const due = await db
    .select({
      id: permissionRequest.id,
      organizationId: permissionRequest.organizationId,
    })
    .from(permissionRequest)
    .where(and(eq(permissionRequest.status, "pending"), lt(permissionRequest.expiresAt, now)))
    .limit(500);
  let expired = 0;
  for (const row of due) {
    const done = await runResolvePermissionRequest(row.organizationId, { id: row.id }, "expired", {
      resolvedBy: "system",
    });
    if (done) expired++;
  }
  return { expired };
}
