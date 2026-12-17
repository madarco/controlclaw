import "server-only";
import { billing, type PlanSlug } from "@/lib/billing/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, count, eq, ne } from "drizzle-orm";
import { getOrgLimit } from "@/lib/org-limits.server";
import { computeAgentQuota, resolvePlanSlug } from "./agent-quota";
import type { AgentQuota } from "./agents.schema";
import { consoleSetupMissing } from "./console-setup.server";

/**
 * Current agent quota for an org. Counts the same rows `billing.syncAgentBilling` bills for
 * (`app/(payments)/lib/billing.ts`), so the number in the modal always matches the Stripe
 * subscription quantity.
 *
 * Pass `knownPlan` when the caller already has `subscription.plan` in hand (the dashboard layout
 * does) to skip the second query; pass `undefined` to have it looked up.
 *
 * This is the only place the agent allowance is decided, so the console's counter, the
 * create-agent gate and the create-agent modal always show the same number — including when a
 * system owner has overridden it for this organization.
 */
export async function runGetAgentQuota(organizationId: string, _knownPlan?: string | null): Promise<AgentQuota> {
  // `_knownPlan` is no longer used: the plan depends on more than the subscription row (free months,
  // the Stripe mode, a trial), and `billing.planState` is the one place that reads all of it.
  const [usedRow, state, includedOverride] = await Promise.all([
    db
      .select({ value: count() })
      .from(vm)
      .where(and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting"))),
    billing.planState(organizationId),
    getOrgLimit(organizationId, "includedAgents"),
  ]);

  const used = usedRow[0]?.value ?? 0;
  const quota = computeAgentQuota({ plan: state.plan, used, includedOverride, extrasAllowed: state.canBillExtras, hold: state.hold });
  // A self-hosted console missing a setting every create needs says which one here, before anybody
  // presses Create (docs/features/self-hosted.md). Never set in the cloud.
  const missing = quota.canCreate ? consoleSetupMissing() : null;
  return missing ? { ...quota, canCreate: false, reason: "console_setup", holdMessage: missing } : quota;
}

/**
 * This organisation's normalised plan slug, or null when it has no live subscription and no free
 * months.
 *
 * Split out of `runGetAgentQuota` because the placement entitlement needs the plan and nothing else —
 * the onboarding provisioning job has no session and no quota view to read it from.
 */
export async function resolvePlanForOrg(organizationId: string): Promise<PlanSlug | null> {
  return (await billing.planState(organizationId)).plan;
}
