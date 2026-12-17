"use server";

import { getSession, type AppSession } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { getOnboardingState, setOnboardingState } from "@/lib/onboarding";
import { billing, type OnboardingCheckoutResult } from "@/lib/billing/server";
import { recordSignupStep } from "@/lib/admin/server";
import { provisionOnboardingAgent } from "@/app/(vm)/lib/onboarding-provision";
import { ProvisioningError } from "@/app/(vm)/lib/provisioning";
import { emit } from "@/lib/events";

export type { OnboardingCheckoutResult } from "@/lib/billing/types";

/**
 * The plan step's last button. With payments on it opens the checkout for the chosen plan
 * (`startOnboardingCheckout` in the billing seam: Stripe Checkout in the cloud), and the agent is
 * provisioned once the payment webhook fires. With payments off (`ONBOARDING_SKIP_PAYMENT=true`, or a
 * build with no billing) the agent is created here.
 *
 * `code` is a promotion code typed on the plan step: it replaces the trial.
 */
export async function createOnboardingCheckout(code?: string): Promise<OnboardingCheckoutResult> {
  const session = await getSession();
  if (!hasPermission(session.memberRole, "manageBilling") || !hasPermission(session.memberRole, "manageAgents")) {
    return { url: null, error: "Only owners and admins can complete onboarding" };
  }
  if (!billing.onboardingPaymentRequired()) {
    return completeOnboardingWithoutPayment(session);
  }
  return billing.startOnboardingCheckout(session, code);
}

/**
 * The no-payment path: record the chosen plan as a local subscription row (with billing), mark the
 * org paid and provision the agent in this request, then send the browser to the provisioning page,
 * which polls until the state is `completed`. The plan chosen in the wizard still decides the agent
 * allowance in the cloud (Starter 1, Team 5); nothing is charged.
 */
async function completeOnboardingWithoutPayment(session: AppSession): Promise<OnboardingCheckoutResult> {
  const orgId = session.organizationId;
  const state = await getOnboardingState(orgId);
  if (!state?.plan) {
    return { url: null, error: "Choose a plan to continue." };
  }
  if (state.status === "completed") {
    return { url: "/onboarding/provisioning" };
  }

  // The same write the plan page makes with payments off. An org that already has a Stripe
  // subscription keeps it.
  await billing.recordLocalPlan(orgId, state.plan.name.toLowerCase(), state.plan.quantity);
  await setOnboardingState(orgId, { status: "paid" });
  await recordSignupStep("checkout_completed", { userId: session.userId, organizationId: orgId, detail: { plan: state.plan.name, payment: false } });
  await recordSignupStep("agent_requested", { organizationId: orgId, once: true });

  try {
    const result = await provisionOnboardingAgent(orgId);
    if ("vmId" in result && result.vmId) {
      await emit({
        type: "vm.create",
        organizationId: orgId,
        actorUserId: session.userId,
        payload: { vmId: result.vmId, name: state.agent?.slug ?? null, displayName: state.agent?.name ?? null, onboarding: true },
      });
    }
  } catch (error) {
    console.error("Onboarding provisioning failed (no-payment path)", orgId, error);
    // Back to the plan step so the person can retry instead of polling a page that never completes.
    await setOnboardingState(orgId, { status: "plan_selected" });
    const message = error instanceof ProvisioningError ? error.message : "Couldn’t create your agent. Try again.";
    return { url: null, error: message };
  }
  return { url: "/onboarding/provisioning" };
}
