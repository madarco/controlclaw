import "server-only";
import { emit } from "@/lib/events";

/**
 * A stand-in audit trail for writes made from the admin panel.
 *
 * The admin panel is read-only today, so there is nowhere to write this yet: a parallel branch is
 * adding an `admin_audit` table with org and agent detail pages. Until that lands, an admin write
 * records itself as an `admin.*` row in the existing `event` table — the same place every other
 * ControlClaw action is recorded, and already visible to operators.
 *
 * Deliberately one function with one argument shape, so swapping it for the real table is editing
 * this file and nothing else. Never let an audit failure fail the action it describes: `emit`
 * already swallows its own errors.
 */
export type AdminAuditEntry = {
  /** Dotted action name, e.g. `vm.snapshot.create`. Prefixed with `admin.` in the event type. */
  action: string;
  /** The sysadmin who did it. */
  actorUserId: string;
  /** Their system role at the time, so a later role change does not rewrite history. */
  actorRole: string;
  /** The organization the target belongs to, when there is one. */
  organizationId?: string | null;
  /** What was acted on: `{ kind: "vm_snapshot", id }`, `{ kind: "vm", id }`. */
  target?: { kind: string; id: string } | null;
  /** Anything worth reading back later. Must not carry secrets. */
  detail?: Record<string, unknown>;
};

export async function recordAdminAction(entry: AdminAuditEntry): Promise<void> {
  await emit({
    type: `admin.${entry.action}`,
    organizationId: entry.organizationId ?? null,
    actorUserId: entry.actorUserId,
    payload: {
      actorRole: entry.actorRole,
      targetKind: entry.target?.kind ?? null,
      targetId: entry.target?.id ?? null,
      ...(entry.detail ?? {}),
    },
  });
}
