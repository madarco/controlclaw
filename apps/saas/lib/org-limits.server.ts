import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { organizationLimitOverride } from "@/lib/db/schema/admin";
import type { LimitKey, OrgLimitOverride } from "./org-limits";

/**
 * The DB side of the per-organization limit overrides. Everything that needs an effective limit
 * goes through one of these, so the console, the create-agent check and the billing page can
 * never disagree:
 *
 *   agents            → `runGetAgentQuota` (app/(agents)/lib/agent-quota.server.ts)
 *   included AI       → `planAiTokens` (app/(llm)/lib/included-ai.server.ts)
 *   member seats      → `resolveOrgSeats` below
 *
 * Reads only. The writes are in `admin.rpc.ts`, behind the system-owner guard.
 */

export async function getOrgLimitOverride(organizationId: string): Promise<OrgLimitOverride | null> {
  const row = await db.query.organizationLimitOverride.findFirst({
    where: eq(organizationLimitOverride.organizationId, organizationId),
  });
  return row ?? null;
}

/** One limit, for the callers that only care about theirs. Undefined organization ids are safe. */
export async function getOrgLimit(organizationId: string, key: LimitKey): Promise<number | null> {
  const row = await getOrgLimitOverride(organizationId);
  return row?.[key] ?? null;
}

/**
 * Member seats for an organization: the override when there is one, otherwise what the Stripe
 * product's metadata put on the subscription. Null when neither exists.
 *
 * Seats is a number the billing page displays; nothing enforces it today (the Better Auth
 * membership cap is one global `ORG_MEMBERSHIP_LIMIT`). Overriding it changes what the customer
 * is told they have, not what they can do.
 */
export async function resolveOrgSeats(organizationId: string, subscriptionSeats: number | null): Promise<number | null> {
  const override = await getOrgLimit(organizationId, "seats");
  return override ?? subscriptionSeats;
}
