import "server-only";
import { runGetAgentQuota } from "@/app/(agents)/lib/agent-quota.server";
import { billing, type PlanSlug } from "@/lib/billing/server";
import { billingRules } from "@/lib/billing/rules";
import type { AgentQuota } from "./agents.schema";
import { billedOnTop, costLine, type AgentCost, type AgentCreateCost } from "./agent-cost";

/** What creating `adds` agents adds to the bill. Null for a plan with no listed price (custom, none). */
export async function agentCreateCost(organizationId: string, adds: number, prices: typeof billing.planPrices = billing.planPrices, loaded?: AgentQuota): Promise<AgentCost | null> {
  const quota = loaded ?? (await runGetAgentQuota(organizationId));
  const listed = quota.plan ? billingRules.listedPlan(quota.plan as PlanSlug) : undefined;
  const included = quota.plan ? billingRules.includedAgents(quota.plan as PlanSlug) : null;
  if (!listed || included === null) return null;
  const extra = billedOnTop(included, quota.used, adds);
  if (!extra) return { extra: 0, perAgent: null, currency: "USD" };
  const [price] = await prices([listed]).catch(() => []);
  return { extra, perAgent: price?.monthlyPerAgent ?? null, currency: price?.currency ?? "USD" };
}

/** The plan's room and the cost of `adds` new agents, in words, for a tool to tell the person before it creates them. */
export async function runAgentCreateCost(organizationId: string, adds: number, prices: typeof billing.planPrices = billing.planPrices): Promise<AgentCreateCost> {
  const quota = await runGetAgentQuota(organizationId);
  const fits = quota.canCreate && (quota.remaining === null || quota.remaining >= adds);
  if (!fits) {
    const line = quota.holdMessage
      ? quota.holdMessage
      : quota.reason === "no_subscription"
        ? "This organization has no plan yet, so it can’t have agents. An owner chooses a plan on the Billing page."
        : !quota.canCreate
          ? `Your ${quota.planLabel} plan has no room for another agent. An owner can change the plan on the Billing page.`
          : `Your ${quota.planLabel} plan has room for ${quota.remaining} more ${quota.remaining === 1 ? "agent" : "agents"}, not ${adds}.`;
    return { planLabel: quota.planLabel, remaining: quota.remaining, canCreate: false, cost: null, line };
  }
  const cost = await agentCreateCost(organizationId, adds, prices, quota);
  return {
    planLabel: quota.planLabel,
    remaining: quota.remaining,
    canCreate: true,
    cost,
    line: cost ? costLine(cost, adds, quota.planLabel) : `The price is the one on your ${quota.planLabel} plan; see the Billing page.`,
  };
}
