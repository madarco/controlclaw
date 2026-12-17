import "server-only";
import { billingRules } from "@/lib/billing/rules";
import { billing } from "@/lib/billing/server";
import { getOrgLimit } from "@/lib/org-limits.server";
import { isSelfHosted } from "@/lib/runtime-env";

/**
 * What a plan includes in AI tokens (docs/features/included-ai-tokens.md).
 *
 * A module of its own so that anything can ask without dragging in the provisioning side.
 * `included-ai.server` re-exports both of these, which is where the rest of the app reads them
 * from; `memory-embeddings.server` needs them too, and it sits under `llm.server`, which
 * `included-ai.server` imports — so importing that would close a cycle.
 */

/**
 * The monthly allowance in weighted tokens; null when the organization gets none.
 *
 * The only place the number is decided — the key's budget, the usage bar, the plan-change sync
 * and the orphan sweep all read it here. A system owner's per-org override (the admin panel)
 * replaces the plan's number, and stands on its own for an organization with no plan at all.
 */
export async function planAiTokens(organizationId: string): Promise<number | null> {
  // Included AI is ControlClaw's own credit: none on a self-hosted console (docs/features/self-hosted.md).
  if (isSelfHosted()) return null;
  const override = await getOrgLimit(organizationId, "includedAiBudget");
  if (override !== null) return override || null;
  return planOnlyAiTokens(organizationId);
}

/** What the plan alone would give, ignoring any override. The admin panel shows both. */
export async function planOnlyAiTokens(organizationId: string): Promise<number | null> {
  // `billing.planState` reads the subscription that counts in this Stripe mode (a canceled one gives
  // nothing) and the free months, the same as every other entitlement.
  const { plan, newPricing } = await billing.planState(organizationId);
  if (!plan) return null;
  return (newPricing ? billingRules.includedAiTokens(plan) : legacyAiTokens(plan)) || null;
}

/**
 * The allowance organizations had before the November 2026 prices: Starter 5M and Team 30M a month.
 * Kept for every organization not yet on a new-price subscription (local rows, legacy sandbox
 * prices, free months) until it subscribes (manager's decision, 2026-11-07; the owner can change it).
 */
export const LEGACY_AI_TOKENS: Record<string, number> = { starter: 5_000_000, team: 30_000_000, enterprise: 30_000_000, admin: 30_000_000 };

function legacyAiTokens(plan: string): number {
  return LEGACY_AI_TOKENS[plan] ?? 0;
}

/**
 * Whether the allowance is given once rather than every month. Solo's $5 is given once, to start
 * (owner, October 2026); Team's $10 comes back on the 1st. An override from the admin panel is a
 * monthly allowance, whatever the plan.
 */
export async function planAiOnce(organizationId: string): Promise<boolean> {
  if ((await getOrgLimit(organizationId, "includedAiBudget")) !== null) return false;
  const { plan, newPricing } = await billing.planState(organizationId);
  return !!plan && newPricing && billingRules.includedAiOnce(plan);
}
