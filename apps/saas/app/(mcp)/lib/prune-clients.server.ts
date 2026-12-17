import "server-only";
import { and, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { oauthClient, oauthConsent } from "@/lib/db/schema/oauth";

/** A registered client nobody connected within this long is removed. */
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Removes MCP clients that registered (DCR) or were discovered (CIMD) and never got a consent
 * within a day (docs/plans/controlplane-mcp.md §2.6). Registration needs no sign-in, so without this
 * anyone could fill the table. A client that is removed and comes back simply registers again.
 * Run nightly by the `prune-oauth-clients` Vercel Cron job (docs/ops/cron.md).
 */
export async function pruneUnusedOAuthClients(now = new Date()): Promise<{ deleted: number }> {
  const cutoff = new Date(now.getTime() - UNUSED_CLIENT_TTL_MS);
  const deleted = await db
    .delete(oauthClient)
    .where(
      and(
        lt(oauthClient.createdAt, cutoff),
        isNull(oauthClient.userId),
        sql`not exists (select 1 from ${oauthConsent} where ${oauthConsent.clientId} = ${oauthClient.clientId})`,
      ),
    )
    .returning({ id: oauthClient.id });
  return { deleted: deleted.length };
}
