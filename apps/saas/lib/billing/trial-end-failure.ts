/**
 * Why ending the free trial early did not go through, in words a person can act on
 * (`trial-end.server.ts`). Pure, so the reasons are unit-tested against the errors Stripe test mode
 * sent.
 *
 * For `declined`, `authentication`, `unavailable` and `failed` Stripe applied nothing: no charge, and
 * the trial continues. `unpaid` (the trial ended, the first invoice is not paid) and `unconfirmed`
 * (Stripe's answer was lost) are the two where the trial may have ended; their words say so.
 */

export type TrialEndFailure = "declined" | "authentication" | "unavailable" | "failed" | "unpaid" | "unconfirmed";

/** The failures after which the trial may have ended, so the subscription's items need checking. */
export function trialMayHaveEnded(reason: TrialEndFailure): boolean {
  return reason === "unpaid" || reason === "unconfirmed";
}

/** Why the trial could not be ended. */
export class TrialEndError extends Error {
  constructor(
    readonly reason: TrialEndFailure,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "TrialEndError";
  }
}

const UNCHANGED = "Nothing was charged and your free trial continues.";

export const TRIAL_END_MESSAGES: Record<TrialEndFailure, string> = {
  declined: `Your card was declined. ${UNCHANGED} Change the card under Payment methods on the Billing page, then try again.`,
  authentication: `Your bank wants to confirm this payment, and that can’t be done from here. ${UNCHANGED} Add a card that doesn’t ask under Payment methods on the Billing page, or add the brain once the trial has ended.`,
  unavailable: `This can’t be bought right now. ${UNCHANGED} Contact support.`,
  failed: `The payment didn’t go through. ${UNCHANGED} Try again in a minute.`,
  unpaid: "Your free trial has ended, but the first payment hasn’t gone through yet, so the brain wasn’t created. Check the Billing page.",
  unconfirmed: "We couldn’t confirm the payment with Stripe, so the brain wasn’t created. Check the Billing page to see whether your trial has ended before you try again.",
};

/**
 * A Stripe error, as a reason. With `payment_behavior: "error_if_incomplete"` Stripe answers 402 with a
 * `StripeCardError`: `card_declined` for a declined card, `subscription_payment_intent_requires_action`
 * when the bank asks for 3-D Secure (both checked in test mode, 2026-11-08).
 */
export function trialEndFailureOf(error: unknown): TrialEndFailure {
  const e = (error ?? {}) as { type?: string; code?: string; decline_code?: string; raw?: { code?: string; decline_code?: string } };
  const code = e.code ?? e.raw?.code ?? "";
  const decline = e.decline_code ?? e.raw?.decline_code ?? "";
  if (/requires_action|authentication_required/.test(code) || decline === "authentication_required") return "authentication";
  if (e.type === "StripeCardError" || e.type === "card_error" || code === "card_declined" || code === "expired_card" || code === "incorrect_cvc") return "declined";
  return "failed";
}
