import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission } from "@/lib/permissions";
import type { RuleActivityItem, RuleMetricRange, RuleOverviewItem } from "./rule-metrics";
import { overviewFirewallRulesInputSchema, ruleActivityInputSchema, ruleOverviewInputSchema } from "./rule-metrics.schema";
import { overviewFirewallRules } from "./rule-overview.server";
import type { FirewallRulesView } from "./rule-overview";
import { ruleActivity, ruleOverview } from "./rule-metrics.server";

/**
 * What each Security rule matched over a range (docs/plans/rule-metrics.md): the Firewall page's
 * Most used rules and Security rules section and the line under every rule on Security rules. Owners and admins, as
 * both pages. Counts, times, ids and names only.
 */
const list = authedProcedure.input(ruleActivityInputSchema).handler(async ({ input, context }): Promise<{ range: RuleMetricRange; generatedAt: string; items: RuleActivityItem[] }> => {
  if (!hasPermission(context.session.memberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const now = new Date();
  return { range: input.range, generatedAt: now.toISOString(), items: await ruleActivity(context.session.organizationId, input.range, now, input.agentId) };
});

/**
 * The Firewall page's "Most used rules" and "Security rules" (T-183): the same counts with what each
 * rule does and its sparkline. The MCP tool keeps `list`.
 */
const overview = authedProcedure.input(ruleOverviewInputSchema).handler(async ({ input, context }): Promise<{ range: "24h" | "7d"; generatedAt: string; items: RuleOverviewItem[] }> => {
  if (!hasPermission(context.session.memberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const now = new Date();
  return { range: input.range, generatedAt: now.toISOString(), items: await ruleOverview(context.session.organizationId, input.range, now) };
});

/**
 * The firewall's Integrations rules (and Messages rules, when asked) for the same page: the Apps / MCP
 * tools split, what each rule does, which are gone. Nothing is asked of a stopped firewall; an answer
 * is shared for 30 seconds.
 */
const firewallRules = authedProcedure.input(overviewFirewallRulesInputSchema).handler(async ({ input, context }): Promise<FirewallRulesView> => {
  if (!hasPermission(context.session.memberRole, "manageSecurityRules")) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  return overviewFirewallRules(context.session, input.messages);
});

export const ruleMetricsRouter = { list, overview, firewallRules };
