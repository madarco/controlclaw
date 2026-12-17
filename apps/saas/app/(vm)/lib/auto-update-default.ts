import { db } from "@/lib/db";
import { orgUpdateSettings } from "@/lib/db/schema/auto-updates";

/**
 * Automatic updates are on by default for an organization created from now on
 * (docs/features/auto-updates.md#on-by-default). Called once, when the organization is made
 * (`organizationHooks.afterCreateOrganization` in `lib/auth.ts`). It only records the default:
 * the firewall's code is still what turns updates on (`proposeDefaultAutoUpdate`).
 *
 * Kept free of `server-only` and of the rest of the update code, because `lib/auth.ts` imports it.
 */
export async function createDefaultUpdateSettings(organizationId: string): Promise<void> {
  await db.insert(orgUpdateSettings).values({ organizationId, autoUpdateDefault: true }).onConflictDoNothing();
}
