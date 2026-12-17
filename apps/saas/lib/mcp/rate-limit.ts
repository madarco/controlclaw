import "server-only";
import { and, count, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";

/** Calls per minute per connection (docs/plans/controlplane-mcp.md §8). */
export const CALLS_PER_MINUTE = 60;
/** `change_confirm` per minute per connection, on top of the firewall's own 5 attempts per code. */
export const CONFIRMS_PER_MINUTE = 10;
/** The tools that pass a confirmation code on. They share the one count: a code tried through one is a try through all. */
export const CONFIRM_TOOLS: string[] = ["change_confirm", "change_apply_without_code", "template_apply_confirm", "skill_install_confirm"];
/**
 * Tools with their own, lower cap per minute per connection: each call costs the organization
 * something (`content_rules_try` asks the AI review's model).
 */
export const TOOL_CAPS: Record<string, number> = { content_rules_try: 5 };

/**
 * Counts this connection's calls in the last minute from the audit rows the calls already write
 * (each one is recorded as `started` before it runs), so there is no second store to keep. One
 * indexed query: `(organization_id, source, occurred_at)`.
 */
export async function overMcpRateLimit(input: {
  organizationId: string;
  principal: string;
  clientId: string | null;
  tool: string;
  /**
   * Count refused calls too. For the template runner's tools: there a refusal still costs a grant
   * lookup, so a caller that loops on them is cut off like any other.
   */
  countRefused?: boolean;
  /** Rows already there that are allowed; `CALLS_PER_MINUTE` when the call being checked is one of them. */
  allowed?: number;
  now?: Date;
}): Promise<boolean> {
  const since = new Date((input.now ?? new Date()).getTime() - 60_000);
  const scope = and(
    eq(agentActivity.organizationId, input.organizationId),
    eq(agentActivity.source, "mcp_call"),
    gt(agentActivity.occurredAt, since),
    // A refusal is not a call: counting it would keep a client that retries locked out for good.
    input.countRefused ? undefined : sql`${agentActivity.status} <> 'blocked'`,
    sql`${agentActivity.detail}->>'principal' = ${input.principal}`,
    input.clientId ? sql`${agentActivity.detail}->>'clientId' = ${input.clientId}` : undefined,
  );
  const [all] = await db.select({ n: count() }).from(agentActivity).where(scope);
  // The call being checked is already one of the rows.
  if ((all?.n ?? 0) > (input.allowed ?? CALLS_PER_MINUTE)) return true;
  const cap = TOOL_CAPS[input.tool];
  if (cap !== undefined) {
    const [own] = await db.select({ n: count() }).from(agentActivity).where(and(scope, sql`${agentActivity.detail}->>'tool' = ${input.tool}`));
    if ((own?.n ?? 0) > cap) return true;
  }
  if (!CONFIRM_TOOLS.includes(input.tool)) return false;
  const [confirms] = await db
    .select({ n: count() })
    .from(agentActivity)
    .where(and(scope, inArray(sql<string>`${agentActivity.detail}->>'tool'`, CONFIRM_TOOLS)));
  return (confirms?.n ?? 0) > CONFIRMS_PER_MINUTE;
}
