import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { securityRule } from "@/lib/db/schema/permissions";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { ruleActivity, ruleTotals } from "./rule-metrics.server";

/**
 * How many permission requests each Auto approve rule matched in the last 7 days (allowed, blocked,
 * or handed to a person), keyed by the rule's name as it is now. Counted by the rule's id
 * (`rule_hourly`, docs/plans/rule-metrics.md), so a renamed rule keeps its count; two rules with one
 * name share a key here. Read by the `security_counts` MCP tool. When the firewall keeps the rules,
 * the name is the last one its records carried.
 */
export async function countAutoApproveHits(organizationId: string, now = new Date()): Promise<Record<string, number>> {
  // Kept on the firewall: named by the last name its records carried.
  if (await firewallKeepsAutoApprove(organizationId)) {
    const out: Record<string, number> = {};
    for (const i of await ruleActivity(organizationId, "7d", now)) if (i.type === "auto" && !i.builtin) out[i.name] = (out[i.name] ?? 0) + i.total;
    return out;
  }
  const byId = await ruleTotals(organizationId, "auto", "7d", undefined, now);
  const ids = Object.keys(byId);
  if (ids.length === 0) return {};
  const rules = await db
    .select({ id: securityRule.id, name: securityRule.name })
    .from(securityRule)
    .where(and(eq(securityRule.organizationId, organizationId), inArray(securityRule.id, ids)));
  const out: Record<string, number> = {};
  for (const r of rules) out[r.name] = (out[r.name] ?? 0) + (byId[r.id] ?? 0);
  return out;
}
