import "server-only";
import { cuid, db } from "@/lib/db";
import { adminAudit } from "@/lib/db/schema/admin";
import type { SystemRole } from "@/lib/system-role";

/**
 * The admin panel's write log. Every action in `admin.rpc.ts` writes exactly one row, whether
 * the product did the thing or refused it — a refusal is as much a record of who tried as a
 * success is.
 *
 * Nothing secret goes in `before` / `after`: they hold the same values the panel puts on screen.
 */

export type AdminAuditEntry = {
  /** The role is named `systemRole` by the admin RPC's actor and `role` by the rescue key's. */
  actor: { userId: string; email: string | null } & ({ systemRole: SystemRole } | { role: SystemRole });
  action: string;
  organization?: { id: string; name: string | null } | null;
  vm?: { id: string; name: string | null } | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  result: "ok" | "refused";
  detail: string;
  note?: string | null;
};

/** Never throws: a failed audit write must not swallow an action that already happened. */
export async function recordAdminAudit(entry: AdminAuditEntry): Promise<void> {
  try {
    await db.insert(adminAudit).values({
      id: cuid(),
      actorUserId: entry.actor.userId,
      actorEmail: entry.actor.email,
      actorRole: "systemRole" in entry.actor ? entry.actor.systemRole : entry.actor.role,
      action: entry.action,
      organizationId: entry.organization?.id ?? null,
      organizationName: entry.organization?.name ?? null,
      vmId: entry.vm?.id ?? null,
      vmName: entry.vm?.name ?? null,
      before: entry.before ?? null,
      after: entry.after ?? null,
      result: entry.result,
      detail: entry.detail,
      note: entry.note ?? null,
    });
  } catch (error) {
    console.error("[admin] audit row not written", { action: entry.action, error });
  }
}
