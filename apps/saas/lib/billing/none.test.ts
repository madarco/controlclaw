/**
 * The no-billing side of the seam (docs/plans/oss-fleet-seam.md), checked directly, so it is tested in
 * the cloud tree too, where the slots point at Stripe.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { billing } from "./none.server";
import { billingRules } from "./none.rules";

test("one plan with no limits, no trial and no hold", async () => {
  const state = await billing.planState("org");
  assert.deepEqual(state, { plan: "unlimited", trialing: false, complimentary: false, canBillExtras: false, newPricing: false, hold: null });
  assert.equal(billingRules.unlimitedAgents("unlimited"), true);
  assert.equal(billingRules.includedAgents("unlimited"), null);
  assert.equal(billingRules.allowsBrain("unlimited"), true);
  assert.equal(billingRules.includedAiTokens("unlimited"), 0);
  assert.equal(billingRules.enabled, false);
});

test("never stopped, nothing to pay, nothing to sync", async () => {
  assert.equal(await billing.isStopped("org"), false);
  assert.equal(await billing.planBanner("org", null), null);
  assert.equal(billing.onboardingPaymentRequired(), false);
  assert.deepEqual(await billing.planPrices(["Starter", "Team"]), []);
  assert.equal(await billing.aiTopupConfigured(), false);
  assert.equal(await billing.exitCreditConfigured(), false);
  await billing.syncAgentBilling("org");
  await billing.assertCouponZone("org", ["nbg1"]);
  assert.equal(await billing.previewTrialEnd("org", "as-is"), null);
  assert.deepEqual(await billing.startOnboardingCheckout({} as never), { url: null, error: "Payments aren’t set up on this ControlClaw." });
  await assert.rejects(billing.startAiTopupCheckout("org", { userId: "u", memberRole: "owner" }, 10), /Payments aren’t set up/);
});
