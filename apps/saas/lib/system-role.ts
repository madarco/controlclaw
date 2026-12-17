/**
 * The global (system-wide) role on `user.role`, separate from the per-organization member role.
 * It is the better-auth admin plugin's column. `null` is a regular customer.
 *
 * - `owner`: ControlClaw operators with full control of the platform.
 * - `admin`: operators who can see every organization. Same read access as an owner today; write
 *   actions added to the admin panel later are for owners only.
 */
export const SYSTEM_ROLES = ["owner", "admin"] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

export function toSystemRole(
  role: string | null | undefined,
): SystemRole | null {
  return (SYSTEM_ROLES as readonly string[]).includes(role ?? "")
    ? (role as SystemRole)
    : null;
}

export function isSysadmin(role: string | null | undefined): boolean {
  return toSystemRole(role) !== null;
}
