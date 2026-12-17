import "server-only";
import { writeToSupport } from "./sign-in-refusals";
import { supportAddress } from "./support-address";
import { and, eq, inArray, notInArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, session } from "@/lib/db/schema/auth";
import { organizationSuspension } from "@/lib/db/schema/admin";

/**
 * Suspended organizations (apps/saas/docs/features/admin-panel.md, "Suspend"). A system owner suspends
 * one from the admin panel; while it is suspended:
 *
 * - its boxes stay powered off (the billing stop, `billing-expiry.server.ts`), and starting or creating
 *   agents is refused;
 * - its members cannot sign in to it. A member who also belongs to an organization that is not
 *   suspended still signs in, and lands there: the suspended one is skipped when a session picks its
 *   organization, and a session pointed at it is moved off it (`lib/auth.ts`).
 *
 * This file is in `lib/` because the sign-in hooks read it.
 */

export { SUSPENDED_SIGN_IN_CODE } from "./sign-in-refusals";

/** Shown when someone tries to start or create an agent. */
export function suspendedActionMessage(): string {
  return `This organization is suspended.${writeToSupport(supportAddress())}`;
}

export async function isOrgSuspended(organizationId: string): Promise<boolean> {
  const row = await db.query.organizationSuspension.findFirst({
    where: eq(organizationSuspension.organizationId, organizationId),
    columns: { organizationId: true },
  });
  return !!row;
}

export async function suspendedAmong(organizationIds: readonly string[]): Promise<Set<string>> {
  if (organizationIds.length === 0) return new Set();
  const rows = await db
    .select({ id: organizationSuspension.organizationId })
    .from(organizationSuspension)
    .where(inArray(organizationSuspension.organizationId, [...organizationIds]));
  return new Set(rows.map((r) => r.id));
}

/**
 * True when the user belongs to at least one organization and every one of them is suspended: they have
 * nowhere to sign in to. A user with no membership at all is not refused here (sign-up gives them one).
 */
export async function signInBlockedBySuspension(userId: string): Promise<boolean> {
  const rows = await db.select({ organizationId: member.organizationId }).from(member).where(eq(member.userId, userId));
  if (rows.length === 0) return false;
  const suspended = await suspendedAmong(rows.map((r) => r.organizationId));
  return rows.every((r) => suspended.has(r.organizationId));
}

/**
 * Sign the organization's members out: every session that points at it, and every session of a member
 * who has no other organization to be in. A member of another organization keeps their other sessions.
 * The session cookie cache can keep a signed-out browser working for up to five minutes.
 */
export async function endSessionsForSuspendedOrg(organizationId: string): Promise<number> {
  const members = await db.select({ userId: member.userId }).from(member).where(eq(member.organizationId, organizationId));
  const blocked: string[] = [];
  for (const m of members) if (await signInBlockedBySuspension(m.userId)) blocked.push(m.userId);
  const pointed = await db.delete(session).where(eq(session.activeOrganizationId, organizationId)).returning({ id: session.id });
  const rest = blocked.length
    ? await db
        .delete(session)
        .where(and(inArray(session.userId, blocked), pointed.length ? notInArray(session.id, pointed.map((p) => p.id)) : undefined))
        .returning({ id: session.id })
    : [];
  return pointed.length + rest.length;
}
