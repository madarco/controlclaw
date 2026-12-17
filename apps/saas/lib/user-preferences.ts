import "server-only";
import { db } from "@/lib/db";
import { user } from "@/lib/db/schema/auth";
import { eq } from "drizzle-orm";
import type { TourState } from "@/app/(tour)/lib/tour.schema";

/**
 * Per-user settings kept as JSON on `user.preferences`. Same read–merge–write shape as the org's
 * `lib/onboarding.ts`, so a new key can be added without a migration and without clobbering the
 * others. Nothing here is security-relevant — it is UI state that follows the user across
 * browsers.
 */
export type UserPreferences = {
  tour?: TourState;
  [key: string]: unknown;
};

function parsePreferences(raw: unknown): UserPreferences {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as UserPreferences)
    : {};
}

export async function getUserPreferences(
  userId: string,
): Promise<UserPreferences> {
  const row = await db.query.user.findFirst({
    where: eq(user.id, userId),
    columns: { preferences: true },
  });
  return parsePreferences(row?.preferences);
}

/** Shallow-merges `partial` onto the current preferences, preserving every other key. */
export async function setUserPreferences(
  userId: string,
  partial: Partial<UserPreferences>,
): Promise<UserPreferences> {
  const current = await getUserPreferences(userId);
  const next: UserPreferences = { ...current, ...partial };
  await db.update(user).set({ preferences: next }).where(eq(user.id, userId));
  return next;
}
