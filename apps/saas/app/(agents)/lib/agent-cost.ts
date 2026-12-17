import { z } from "zod";

/**
 * What new agents add to the bill (client-safe). Read by the agent request card, and by
 * `agents_create` / `agents_create_several` before they act (docs/plans/mcp-parity.md).
 */

/**
 * `extra`: how many of the new agents are beyond the agents the plan's price includes, each billed
 * on top; `perAgent`: that price a month, at the monthly rate, null when it could not be read.
 */
export const agentCostSchema = z.object({ extra: z.number(), perAgent: z.number().nullable(), currency: z.string() });
export type AgentCost = z.infer<typeof agentCostSchema>;

export const agentCreateCostInputSchema = z.object({ adds: z.number().int().min(1).max(500) });
export const agentCreateCostSchema = z.object({
  planLabel: z.string(),
  /** Null when the plan has no limit. */
  remaining: z.number().nullable(),
  canCreate: z.boolean(),
  /** Null for a plan with no listed price (custom, none). */
  cost: agentCostSchema.nullable(),
  /** The cost in one sentence, or what stops the create. */
  line: z.string(),
});
export type AgentCreateCost = z.infer<typeof agentCreateCostSchema>;

/**
 * How many of `adds` new agents are beyond the agents the plan's price includes, given how many
 * the organization has. Those are billed one by one on top (the subscription's quantity follows
 * the agent count, whatever allowance an operator set).
 */
export function billedOnTop(planIncluded: number, used: number, adds: number): number {
  return Math.max(0, used + adds - planIncluded) - Math.max(0, used - planIncluded);
}

/** "2 of them are billed on top of your Team plan: $20 more a month ($10 each), plus each one's server." */
export function costLine(cost: AgentCost, adds: number, planLabel: string): string {
  if (!cost.extra) return `No extra charge: ${adds === 1 ? "it is" : "they are"} within the agents your ${planLabel} plan's price includes.`;
  const which = adds === 1 ? "It is" : cost.extra === adds ? (adds === 2 ? "Both are" : `All ${adds} are`) : `${cost.extra} of them ${cost.extra === 1 ? "is" : "are"}`;
  if (cost.perAgent === null) return `${which} billed on top of your ${planLabel} plan. The price for each is on the Billing page.`;
  const money = (n: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: cost.currency, maximumFractionDigits: 0 }).format(n);
  return `${which} billed on top of your ${planLabel} plan: ${money(cost.extra * cost.perAgent)} more a month${cost.extra > 1 ? ` (${money(cost.perAgent)} each)` : ""}, plus ${cost.extra > 1 ? "each one's" : "its"} server at the provider's price × 1.3.`;
}
