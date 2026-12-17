import "server-only";
import { redirect } from "next/navigation";
import { getSession, type AppSession } from "@/lib/auth";
import { hasPermission, type Permission } from "@/lib/permissions";

/**
 * Server-component guard for a whole page: a role without `permission` is sent back to the
 * console instead of seeing a page it cannot use. The nav hides those entries too; this is what
 * stops someone typing the URL.
 *
 * It is a redirect, not a 403: every mutation behind the page is checked again in its own
 * procedure, so this is about not showing a dead end.
 */
export async function requirePagePermission(permission: Permission, fallback = "/dashboard"): Promise<AppSession> {
  const session = await getSession();
  if (!hasPermission(session.memberRole, permission)) {
    redirect(fallback);
  }
  return session;
}
