import "server-only";
import { ORPCError } from "@orpc/server";
import { isOrgSuspended, suspendedActionMessage } from "@/lib/org-suspension.server";
import type { BillingServer } from "./contract";

/**
 * Billing for a build without `app/(payments)` (docs/plans/oss-fleet-seam.md): one plan with no
 * limits, never stopped for an unpaid plan, nothing to buy. A suspended organization is still refused,
 * as in the cloud.
 */

const NOT_SOLD = "Payments aren’t set up on this ControlClaw.";

export const billing: BillingServer = {
  async planState() {
    return { plan: "unlimited", trialing: false, complimentary: false, canBillExtras: false, newPricing: false, hold: null };
  },
  async currentSubscription() {
    return null;
  },
  async planBanner() {
    return null;
  },
  async isStopped() {
    return false;
  },
  async assertNotStopped(organizationId) {
    if (await isOrgSuspended(organizationId)) throw new ORPCError("FORBIDDEN", { message: suspendedActionMessage() });
  },
  async assertNoProvisionHold() {},
  async syncAgentBilling() {},
  async adoptedAgentPrice() {
    return null;
  },
  async planPrices() {
    return [];
  },
  async resizeDeltaUsd() {
    return {};
  },
  async couponZone() {
    return null;
  },
  async assertCouponZone() {},
  draftBrainBox(_size, firewall, now = new Date()) {
    return { id: "draft-brain", role: "gbrain", ramGb: 0, location: firewall.location, zone: firewall.zone, createdAt: now };
  },
  async previewTrialEnd() {
    return null;
  },
  async endTrialNow() {
    return "not-trialing";
  },
  onboardingPaymentRequired() {
    return false;
  },
  async trialOffered() {
    return false;
  },
  async firstInvoice() {
    return null;
  },
  async recordLocalPlan() {
    return false;
  },
  async startOnboardingCheckout() {
    return { url: null, error: NOT_SOLD };
  },
  async aiTopupConfigured() {
    return false;
  },
  async startAiTopupCheckout() {
    throw new ORPCError("BAD_REQUEST", { message: NOT_SOLD });
  },
  async exitCreditConfigured() {
    return false;
  },
  async startExitCreditCheckout() {
    throw new ORPCError("BAD_REQUEST", { message: NOT_SOLD });
  },
};
