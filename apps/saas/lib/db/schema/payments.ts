import { boolean, integer, jsonb, pgEnum, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth";

export const subscriptionStatusEnum = pgEnum("subscription_status", ["active", "cancelled", "pending"]);
export type SubscriptionStatus = (typeof subscriptionStatusEnum.enumValues)[number];

/**
 * `subscription.trial_card_check`: where the one-trial-per-card check stands (`trial-card.server.ts`).
 * The check refused the trial, and the person has not yet said whether to pay now
 * (`trial-confirm.server.ts`): `confirm_charge` (the card already had another organization's trial),
 * `confirm_unreadable` (no card fingerprint to check), `confirm_hold_failed` (the bank refused a hold
 * for the plan's price). Once paid, each becomes `card_used`, `card_unreadable` or `hold_failed`, which
 * is also what rows from before the question say.
 */
export type TrialCardCheck = "pending" | "passed" | "confirm_charge" | "confirm_unreadable" | "confirm_hold_failed" | "card_used" | "card_unreadable" | "hold_failed";

/** The checks that wait for the person's answer, and what each records once paid. */
export const AWAITING_ANSWER = { confirm_charge: "card_used", confirm_unreadable: "card_unreadable", confirm_hold_failed: "hold_failed" } as const;
export type AwaitingCheck = keyof typeof AWAITING_ANSWER;

export function isAwaitingAnswer(check: string | null | undefined): check is AwaitingCheck {
  return !!check && check in AWAITING_ANSWER;
}

export const subscription = pgTable("subscription", {
  id: text().primaryKey(),
  referenceId: text()
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  plan: text().notNull(),
  stripeCustomerId: text(),
  stripeSubscriptionId: text(),

  status: text().notNull(),
  periodStart: timestamp(),
  periodEnd: timestamp(),
  cancelAtPeriodEnd: boolean(),
  seats: integer(),

  trialStart: timestamp(),
  trialEnd: timestamp(),

  /* NB: We makes sure this is filled in the webhook */
  defaultPaymentMethodId: text(),

  // MADA: added for usage:
  tokensUsage: integer().notNull().default(0),
  maxTokens: integer().notNull(),

  computeUsage: integer().notNull().default(0),
  maxCompute: integer().notNull(),

  lastConfirmedPaymentAt: timestamp(),

  /**
   * Whether the Stripe subscription behind this row is a live one (Stripe's own `livemode`). Null on
   * rows written before it was recorded and on local rows. Entitlements and the expiry sweep ignore a
   * Stripe row from the other mode, so a sandbox subscription cannot keep an organization free once
   * production runs on live keys (`billing-coverage.ts`).
   */
  livemode: boolean(),

  /**
   * The discount on the Stripe subscription, as the webhook last saw it: the promotion code the
   * customer used (its id and text), the coupon, and when the discount ends. Kept after the discount
   * ends, so System admin → Coupons can still say which organizations used a code
   * (docs/features/billing.md, "Coupons").
   */
  discountCouponId: text(),
  discountPromotionCodeId: text(),
  discountCode: text(),
  discountEnd: timestamp(),

  /**
   * The one-trial-per-card check on a subscription that started the 14-day trial
   * (`trial-card.server.ts`, docs/features/billing.md "The free trial"). Null on every other
   * subscription, and on trials started before the check was recorded. `pending` until the Stripe
   * webhook has looked at the card: nothing is created for the organization meanwhile. `passed` keeps
   * the trial (the card is new and a hold for the plan's price went through). `card_used` (the card
   * already had another organization's trial), `card_unreadable` (no card fingerprint to check) and
   * `hold_failed` (the bank refused the hold) end the trial at once, and nothing is created until the
   * plan is paid.
   */
  trialCardCheck: text().$type<TrialCardCheck>(),
  /**
   * When an invoice with money in it was first paid on this subscription (`invoice.payment_succeeded`
   * with `amount_paid > 0`). A subscription that began as a card-checked trial and never paid gets no
   * Stripe retry window: `past_due` does not cover it (`billing-coverage.ts`).
   */
  firstPaidAt: timestamp(),

  createdAt: timestamp().notNull().defaultNow(),
  updatedAt: timestamp()
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

/**
 * An organization's billing state that is ours rather than Stripe's: the months it was given free, its
 * one trial, the warnings sent before its paid time ends, and the boxes the expiry sweep stopped
 * (`app/(payments)/lib/billing-expiry.server.ts`, docs/features/billing.md).
 */
export const orgBilling = pgTable("org_billing", {
  organizationId: text()
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),

  /** Free until this time, with no subscription needed (the 6 months existing users got at the switch to live). */
  complimentaryUntil: timestamp(),
  /** The plan the free months are on (`starter` or `team`). */
  complimentaryPlan: text(),
  complimentaryGrantedAt: timestamp(),

  /** When this organization started its free trial. One trial per organization, ever. */
  trialUsedAt: timestamp(),
  /**
   * The fingerprint Stripe gives the card the trial started with (the same card has the same
   * fingerprint in every customer). A card already on record starts its next subscription without a
   * trial (`trial-card.server.ts`).
   */
  trialCardFingerprint: text(),

  /** The end the warnings below were sent for. When the end moves, the warnings start over. */
  warnedForEnd: timestamp(),
  warned7At: timestamp(),
  warned3At: timestamp(),
  warned1At: timestamp(),

  /** Set while the sweep has the organization's boxes stopped because its paid time ended. */
  stoppedAt: timestamp(),
  /** When the paid time that caused the stop ended, for the banner. */
  stoppedEndedAt: timestamp(),
  /** The boxes the sweep powered off, so a restart starts those and not the ones a person stopped. */
  stoppedVmIds: jsonb().$type<string[]>().notNull().default([]),
  restartedAt: timestamp(),

  updatedAt: timestamp()
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
});

/**
 * Cards a system owner blocked from the admin panel, by the fingerprint Stripe gives a card (the same
 * card has the same fingerprint in every customer). A subscription whose card is on this list is
 * canceled when the webhook sees it, in any organization (`blocked-card.server.ts`).
 */
export const blockedCard = pgTable("blocked_card", {
  fingerprint: text().primaryKey(),
  brand: text(),
  last4: text(),
  /** The organization the card was seen on when it was blocked. No foreign key: the block outlives it. */
  organizationId: text(),
  note: text(),
  blockedBy: text(),
  createdAt: timestamp().notNull().defaultNow(),
});
