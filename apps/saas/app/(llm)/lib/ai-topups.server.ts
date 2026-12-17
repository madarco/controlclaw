import "server-only";
import { desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { aiTopupPurchase } from "@/lib/db/schema/ai-usage";

/**
 * The organization's AI credit top-ups, newest first, for the usage page. Selling them is the billing
 * seam's (`billing.startAiTopupCheckout`, `app/(payments)/lib/ai-topup.server.ts` in the cloud).
 */
export async function listTopups(organizationId: string, limit = 12) {
  return db.query.aiTopupPurchase.findMany({
    where: eq(aiTopupPurchase.organizationId, organizationId),
    orderBy: [desc(aiTopupPurchase.createdAt)],
    limit,
    columns: { id: true, creditUsd: true, amountCents: true, currency: true, createdAt: true },
  });
}
