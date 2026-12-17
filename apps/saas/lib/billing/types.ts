/**
 * The billing seam (docs/plans/oss-fleet-seam.md). Shared code reads plans, limits and payments
 * through three objects, never from `app/(payments)`:
 *
 * - `billing` (`@/lib/billing/server`): the server side, async, reads the database and the payment
 *   provider.
 * - `billingRules` (`@/lib/billing/rules`): pure rules and words, safe in a client component.
 * - the components in `@/lib/billing/ui`.
 *
 * Each has two implementations with the same type: Stripe in `app/(payments)/edition/`, and no
 * billing in this folder (`none.*`), which a build without `app/(payments)` gets. No billing is one
 * plan with no limits, never stopped, nothing to pay.
 *
 * This file holds the types both sides share, and the two error classes shared code catches.
 */
import type { subscription } from "@/lib/db/schema/payments";

/**
 * Normalized plan slugs. `subscription.plan` holds a Stripe lookup key or price id in the cloud and a
 * slug in seeds and older rows, so it is always read through `resolvePlanSlug` first.
 * `unlimited` is the one plan of a build with no billing.
 */
export type PlanSlug = "starter" | "team" | "enterprise" | "admin" | "unlimited";

/** The plans sold in the cloud, by their Stripe product names. */
export type PlanName = "Starter" | "Team";

export type BillingInterval = "monthly" | "yearly";

export type SubscriptionRow = typeof subscription.$inferSelect;

/**
 * Why a refused or unpaid trial holds an organization back (docs/features/billing.md "The free trial").
 * See `provisionHold` in `app/(payments)/lib/billing-coverage.ts`.
 */
export type ProvisionHoldReason = "card_used" | "card_unreadable" | "hold_failed" | "unpaid";
/** Why a refused trial is asked before charging: the same three reasons a refusal has. */
export type ConfirmReason = Exclude<ProvisionHoldReason, "unpaid">;
export type ProvisionHold = { kind: "card_check" } | { kind: "confirm_payment"; reason: ConfirmReason } | { kind: "payment_due"; reason: ProvisionHoldReason; failed: boolean };

export type PlanState = {
  /** The plan entitlements come from: a subscription that counts in this Stripe mode, else the free months' plan. */
  plan: PlanSlug | null;
  /** In the free trial (one Small or Standard agent in the EU, `TRIAL_PLACEMENT`). */
  trialing: boolean;
  /** On free months with no subscription of its own yet. */
  complimentary: boolean;
  /**
   * Extra agents beyond the plan's included ones are billed through the subscription's items, so they
   * can only be created when there is a subscription to bill them on: a Stripe one in this mode, out of
   * its trial. Free months and trials stay at the included number.
   */
  canBillExtras: boolean;
  /**
   * On the new prices: a Stripe subscription in this mode whose plan item has a lookup-key price
   * (`subscription.plan` holds the slug). Everything else (a legacy sandbox price, a local row, free
   * months) keeps the allowance it had before November 2026 (`included-ai-plan.server.ts`).
   */
  newPricing: boolean;
  /**
   * Nothing may be created while this is set: a new trial whose card is still being checked, or a
   * trial the card check refused (or a trial that ended) whose first invoice is not paid
   * (`provisionHold`, docs/features/billing.md "The free trial").
   */
  hold: ProvisionHold | null;
};

/**
 * A plan's headline prices, for onboarding's cards and the `billing_list_plans` tool. Whole dollars a
 * month. There are no yearly prices; the annual fields stay for the callers and are null.
 */
export type PlanPrice = {
  name: PlanName;
  monthlyBase: number | null;
  monthlyPerAgent: number | null;
  annualBase: number | null;
  annualPerAgent: number | null;
  currency: string;
};

/** A plan's quantity limits (onboarding's plan step). */
export interface PlanQuantityConfig {
  defaultQuantity: number;
  minimumQuantity: number;
  maximumQuantity?: number;
}

/** What onboarding's plan step needs to know about a plan. */
export type PlanChoice = {
  name: PlanName;
  /** The Stripe lookup key the plan is sold under. */
  priceId: string;
  annualDiscountPriceId?: string;
};

/** The box rows billing reads. `location` is `vm.internal_zone`; `zone` the older coarse region. */
export type BillableBox = {
  id: string;
  role: "openclaw" | "mitm" | "gbrain";
  /** Null on an adopted box: we do not run its server. */
  ramGb: number | null;
  location: string | null;
  zone: "eu" | "usa" | "apac" | null;
  createdAt: Date;
  /** A box the console did not create (docs/plans/byoc.md §12): no server line. */
  adopted?: boolean;
};

export type TrialChargeLine = { label: string; cents: number };

/** What ending the free trial early charges today (docs/features/billing.md, "The free trial"). */
export type TrialCharge = {
  /** One line per subscription item: the plan first, then the agent, the brain and its server. */
  lines: TrialChargeLine[];
  /** Tax, discounts and account credit, when Stripe applies any. A discount or credit is negative. */
  adjustments: TrialChargeLine[];
  /** What the card is charged today, in cents. */
  totalCents: number;
  currency: string;
  /** When the next monthly charge falls: the end of the period that starts today. */
  nextChargeAt: string | null;
  /** The card on file, when Stripe says which. */
  card: { brand: string; last4: string } | null;
};

/**
 * The calls that end a trial at the payment provider. Tests pass a fake; production leaves it out.
 * Opaque here: only the cloud implementation knows its shape (`TrialStripe` in `trial-end.server.ts`).
 */
export type TrialPaymentApi = { readonly retrieve: unknown; readonly preview: unknown; readonly update: unknown };

/**
 * Where agents may be created while a coupon offer with locations runs (docs/features/billing.md,
 * "Where the agents can run"). The cloud's own type has more in it; shared code only passes it back
 * to `billingRules`.
 */
export type CouponZone = { readonly locations: readonly string[]; readonly until: Date | null };

/** A location the running offer does not cover. The message is a sentence for the person. */
export class CouponZoneError extends Error {
  constructor(
    message: string,
    readonly zone: CouponZone,
  ) {
    super(message);
  }
}

/** The console-wide line about an organization's paid time (`PlanBanner`). */
export type PlanBannerView =
  | { kind: "ending"; endsAt: string; reason: "trial" | "complimentary" | "canceled" | "unpaid" }
  | { kind: "stopped"; endedAt: string | null }
  /** The free trial's card check holds the organization back: the card is being checked, or the first invoice is unpaid. */
  | { kind: "hold"; hold: ProvisionHold };

/** The open first invoice of a refused trial, for onboarding's Pay button. */
export type FirstInvoice = { url: string; amountDueCents: number; currency: string };

/** Why onboarding's checkout could not start. Errors come back as values, see `startOnboardingCheckout`. */
export type OnboardingCheckoutResult = {
  url: string | null;
  error?: string;
  /** Set when the code was refused for the agent's city: the cities it covers, for the placement step. */
  codeLocations?: string[];
};

/** The person starting a checkout. */
export type BillingActor = { userId: string; memberRole: import("@/lib/permissions").MemberRole };
