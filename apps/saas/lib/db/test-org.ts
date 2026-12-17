import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";

/**
 * A throwaway organization for the DB-backed e2e scripts. The seeded Test Organization already
 * owns a proxy (mitm) box and the schema allows one per org, so tests that create their own
 * mitm row need an org of their own. Deleting it cascades to vm, permission, rule, store and
 * activity rows (events have no FK and simply keep the id).
 */
export async function createThrowawayOrg(prefix = "e2e"): Promise<string> {
  const id = `test-org-${prefix}-${cuid().slice(0, 8)}`;
  await db.insert(organization).values({ id, name: `E2E ${prefix}`, slug: id });
  return id;
}

export async function deleteThrowawayOrg(id: string): Promise<void> {
  await db.delete(organization).where(eq(organization.id, id));
}
