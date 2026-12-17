import { z } from "zod";
import { RULE_METRIC_RANGES } from "./rule-metrics";

/** What the per-rule counts are read over (docs/plans/rule-metrics.md). */
export const ruleActivityInputSchema = z.object({
  range: z.enum(RULE_METRIC_RANGES).default("7d").describe("How far back: 24h, 7d or 30d."),
  agentId: z.string().min(1).max(64).optional().describe("Only this agent's matches. Omit for every agent's."),
});
export type RuleActivityInput = z.infer<typeof ruleActivityInputSchema>;

/** The agents' MCP: their own matches only, so no agent field. */
export const agentRuleActivityInputSchema = ruleActivityInputSchema.pick({ range: true });

/** The Firewall page's "Most used rules" and "Security rules" (T-183): every agent, 24h or 7 days. */
export const ruleOverviewInputSchema = z.object({ range: z.enum(["24h", "7d"]).default("24h") });

/** The firewall's rules for those two (T-183): Integrations always, Messages only when one matched. */
export const overviewFirewallRulesInputSchema = z.object({ messages: z.boolean().default(false) });
