import "server-only";
import { eq } from "drizzle-orm";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { toSystemRole, type SystemRole } from "./system-role";

/**
 * The caller's system role, read from the database. The session cookie caches the user for five
 * minutes, so a role taken from it could outlive a revoke.
 */
export async function getSystemRole(): Promise<SystemRole | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return null;
  return getSystemRoleOf(session.user.id);
}

export async function getSystemRoleOf(
  userId: string,
): Promise<SystemRole | null> {
  const row = await db.query.user.findFirst({
    where: eq(user.id, userId),
    columns: { role: true },
  });
  return toSystemRole(row?.role);
}

/** Guard for the /admin pages. Anyone else gets a 404, so the panel is not advertised. */
export async function requireSysadmin(): Promise<SystemRole> {
  const role = await getSystemRole();
  if (!role) notFound();
  return role;
}
