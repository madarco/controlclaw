import { billingRules } from "@/lib/billing/rules";
import { billingFlags } from "@/lib/billing/flags";
import type { PlanSlug, ProvisionHold } from "@/lib/billing/types";
import type { AgentQuota } from "./agents.schema";

/**
 * Pure agent-quota logic — no DB, no `server-only`, so it is unit-testable and safe to import from
 * client components. The DB-backed entry point lives in `agent-quota.server.ts`.
 */

/** Where the modal points people when they are out of included agents. */
export const UPGRADE_HREF = billingFlags.upgradeHref;

/**
 * Unknown plan slugs fail CLOSED to the smallest plan's allowance rather than granting unlimited
 * agents — a typo or a legacy slug must never become a free pass.
 */
export const DEFAULT_INCLUDED_AGENTS = 1;

/** The slugs this build knows: the cloud's four, or `unlimited` alone with no billing (`BillingFlags`). */
const KNOWN_SLUGS: readonly PlanSlug[] = billingFlags.planSlugs;

/**
 * `subscription.plan` is written from Stripe as a PRICE ID in production
 * (`app/(payments)/lib/payments.ts`) but as a plain slug in seeds and older rows. Normalize both.
 * Mirrors the workaround already used by `app/(metering)/lib/metering.rpc.ts`.
 */
export function resolvePlanSlug(planValue: string | null | undefined): PlanSlug | null {
  if (!planValue) return null;
  const byPrice = billingRules.planOfPriceId(planValue);
  if (byPrice) return byPrice;
  const lower = planValue.toLowerCase();
  return (KNOWN_SLUGS as readonly string[]).includes(lower) ? (lower as PlanSlug) : null;
}

/**
 * Pure quota maths — unit-tested in `agent-quota.test.ts`.
 *
 * `includedOverride` is the organization's per-org agent override from the system admin panel
 * (`app/(admin)/lib/limits.ts`), read by `agent-quota.server.ts` and passed in so this stays
 * pure. When it is set it decides the allowance outright — plan included, no plan included: an
 * operator comping an organization is the whole point. It does not change what Stripe charges;
 * the subscription quantity keeps following the real agent count.
 */
export function computeAgentQuota({
  plan,
  used,
  includedOverride,
  extrasAllowed = false,
  hold = null,
}: {
  plan: PlanSlug | null;
  used: number;
  includedOverride?: number | null;
  /**
   * The organization has a paying subscription, so an agent past the included ones is billed as an
   * extra (Solo $5, Team $10, plus its server; `app/(payments)/lib/pricing.ts`) instead of refused.
   * False in a trial, on free months and on local plans: there is nothing to bill the extra on.
   */
  extrasAllowed?: boolean;
  /**
   * The free trial's card check holds the organization back (`provisionHold`). Nothing can be created
   * while it does, whatever the plan or an override says: it is the anti-scam gate.
   */
  hold?: ProvisionHold | null;
}): AgentQuota {
  const overridden = includedOverride !== null && includedOverride !== undefined;

  if (hold) {
    const planLabel = plan ? planLabelOf(plan) : "No plan yet";
    return {
      plan,
      planLabel,
      used,
      included: 0,
      remaining: 0,
      canCreate: false,
      reason: hold.kind,
      upgradeHref: UPGRADE_HREF,
      overridden,
      holdMessage: billingRules.holdMessage(hold),
    };
  }

  if (!plan && !overridden) {
    return {
      plan: null,
      planLabel: "No plan yet",
      used,
      included: 0,
      remaining: 0,
      canCreate: false,
      reason: "no_subscription",
      upgradeHref: UPGRADE_HREF,
      overridden: false,
    };
  }

  const planLabel = plan ? planLabelOf(plan) : "No plan yet";

  if (overridden) {
    const included = Math.max(0, includedOverride!);
    const remaining = Math.max(0, included - used);
    return {
      plan,
      planLabel,
      used,
      included,
      remaining,
      canCreate: remaining > 0,
      reason: remaining > 0 ? "ok" : "quota_reached",
      upgradeHref: UPGRADE_HREF,
      overridden: true,
    };
  }

  if (billingRules.unlimitedAgents(plan!)) {
    return { plan, planLabel, used, included: null, remaining: null, canCreate: true, reason: "ok", upgradeHref: UPGRADE_HREF, overridden: false };
  }

  const resolved = billingRules.includedAgents(plan!);
  let included = resolved;
  if (included === null) {
    console.warn(`[agent-quota] unknown plan slug "${plan}" — failing closed to ${DEFAULT_INCLUDED_AGENTS} agent(s)`);
    included = DEFAULT_INCLUDED_AGENTS;
  }

  const remaining = Math.max(0, included - used);
  const canCreate = remaining > 0 || extrasAllowed;
  return {
    plan,
    planLabel,
    used,
    included,
    remaining,
    canCreate,
    reason: canCreate ? "ok" : "quota_reached",
    upgradeHref: UPGRADE_HREF,
    overridden: false,
  };
}

/** What a plan is called in the console. The slug `starter` predates the name Solo. */
export function planLabelOf(plan: PlanSlug): string {
  if (plan === "starter") return "Solo";
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}
