import "server-only";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { session, user } from "@/lib/db/schema/auth";
import { oauthAccessToken, oauthRefreshToken } from "@/lib/db/schema/oauth";

/**
 * Banned user accounts (apps/saas/docs/features/admin-panel.md, "Ban a user"). The ban is better-auth's
 * own (`user.banned`, `banReason`, `banExpires`, the admin plugin): its session hook refuses every sign-in
 * path that makes a session (password, email link, Google, GitHub, passkey). On top of it:
 *
 * - the email link is not even sent (`lib/auth.ts`);
 * - a session still in the five-minute cookie cache gets no role (`customSession`), so it is signed out
 *   on its next request;
 * - the MCP caller refuses the account (`lib/mcp/caller.ts`).
 *
 * This file is in `lib/` because the sign-in hooks read it.
 */

/** A ban with an end date stops counting at that date, as in better-auth's own check. */
export function banActive(row: { banned: boolean | null; banExpires: Date | null }, now = new Date()): boolean {
  return !!row.banned && (!row.banExpires || row.banExpires.getTime() > now.getTime());
}

export async function isUserBanned(userId: string): Promise<boolean> {
  const row = await db.query.user.findFirst({ where: eq(user.id, userId), columns: { banned: true, banExpires: true } });
  return !!row && banActive(row);
}

/**
 * Sign the user out everywhere: every session, and the MCP tokens issued to them (the OAuth grant itself,
 * the consent, stays: a person who is unbanned connects again without asking). Returns the number of
 * sessions ended.
 */
export async function revokeUserAccess(userIds: readonly string[]): Promise<number> {
  if (userIds.length === 0) return 0;
  const ids = [...userIds];
  const ended = await db.delete(session).where(inArray(session.userId, ids)).returning({ id: session.id });
  await db.delete(oauthAccessToken).where(inArray(oauthAccessToken.userId, ids));
  await db.delete(oauthRefreshToken).where(inArray(oauthRefreshToken.userId, ids));
  return ended.length;
}

/** Ban the accounts and sign them out. `until` null is a ban with no end. Returns the sessions ended. */
export async function banUsers(userIds: readonly string[], reason: string, until: Date | null = null): Promise<number> {
  if (userIds.length === 0) return 0;
  await db.update(user).set({ banned: true, banReason: reason.slice(0, 500), banExpires: until }).where(inArray(user.id, [...userIds]));
  return revokeUserAccess(userIds);
}

export async function unbanUsers(userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  await db.update(user).set({ banned: false, banReason: null, banExpires: null }).where(inArray(user.id, [...userIds]));
}
