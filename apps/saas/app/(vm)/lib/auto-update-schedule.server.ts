import "server-only";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { orgUpdateSettings } from "@/lib/db/schema/auto-updates";
import { member } from "@/lib/db/schema/auth";
import { autoUpdateDue, updateWindowEndsAt } from "@/lib/update-window";
import { runStartUpdateAll } from "./update-all.server";
export async function dueAutoUpdateOrganizations(now: Date): Promise<string[]> {
  const rows = await db.query.orgUpdateSettings.findMany({
    where: eq(orgUpdateSettings.autoUpdate, true),
  });
  return rows.filter((r) => autoUpdateDue(r, now)).map((r) => r.organizationId);
}
export async function runScheduledAutoUpdate(
  organizationId: string,
  now: Date,
) {
  const settings = await db.query.orgUpdateSettings.findFirst({
    where: eq(orgUpdateSettings.organizationId, organizationId),
  });
  if (!settings?.autoUpdate || !autoUpdateDue(settings, now))
    return { skipped: true };
  const windowEndsAt = updateWindowEndsAt(settings, now);
  if (!windowEndsAt) return { skipped: true };
  const owner = await db.query.member.findFirst({
    where: and(
      eq(member.organizationId, organizationId),
      eq(member.role, "owner"),
    ),
  });
  if (!owner) return { skipped: true };
  // Compare-and-set makes repeated ticks and concurrent scheduler calls harmless.
  const claimed = await db
    .update(orgUpdateSettings)
    .set({ lastAutoRunAt: now, lastAutoBatchId: null })
    .where(
      and(
        eq(orgUpdateSettings.organizationId, organizationId),
        eq(orgUpdateSettings.autoUpdate, true),
        or(
          isNull(orgUpdateSettings.lastAutoRunAt),
          lt(
            orgUpdateSettings.lastAutoRunAt,
            new Date(now.getTime() - 20 * 60 * 60_000),
          ),
        ),
      ),
    )
    .returning();
  if (!claimed.length) return { skipped: true };
  try {
    const { batchId } = await runStartUpdateAll(
      organizationId,
      { userId: owner.userId, memberRole: "owner" },
      { automatic: { windowEndsAt } },
      now,
    );
    await db
      .update(orgUpdateSettings)
      .set({ lastAutoBatchId: batchId })
      .where(eq(orgUpdateSettings.organizationId, organizationId));
    return { batchId };
  } catch (error) {
    // Keep the claim for this night: a failed firewall must not be hammered by retries.
    console.error("[auto-update] could not start batch", {
      organizationId,
      error: (error as Error).message,
    });
    return { skipped: true };
  }
}
