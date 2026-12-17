/**
 * The three faces of the billing seam (docs/plans/oss-fleet-seam.md). Both implementations, Stripe in
 * `app/(payments)/edition/` and no billing in `lib/billing/none.*`, are typed with these, so shared
 * code compiles against the same names in both builds.
 *
 * Methods are written as methods (not arrow properties) on purpose: the cloud's own types are wider
 * than the shared ones here (its `CouponZone` carries the offer), and method parameters let it pass
 * them back in.
 */
import type { ComponentType } from "react";
import type { AppSession } from "@/lib/auth";
import type { BoxSizeId, HetznerLocation } from "@/app/(vm)/lib/box-sizes";
import type { PlacementOptions } from "@/app/(agents)/lib/agents.schema";
import type {
  BillableBox,
  BillingActor,
  CouponZone,
  FirstInvoice,
  OnboardingCheckoutResult,
  PlanBannerView,
  PlanChoice,
  PlanName,
  PlanPrice,
  PlanSlug,
  PlanState,
  ProvisionHold,
  SubscriptionRow,
  TrialCharge,
  TrialPaymentApi,
} from "./types";

/** The server side. Every method takes the organization it is about. */
export interface BillingServer {
  /** The plan every entitlement check reads (agent quota, placement, included AI, the brain). */
  planState(organizationId: string, now?: Date): Promise<PlanState>;
  /** The subscription row that speaks for an organization, or null. */
  currentSubscription(organizationId: string): Promise<SubscriptionRow | null>;
  /**
   * The console-wide line about paid time (trial ending, boxes stopped, card check), or null. `hold` is
   * `planState(...).hold`, or its promise, so the caller can read both at once.
   */
  planBanner(organizationId: string, hold: ProvisionHold | null | Promise<ProvisionHold | null>, now?: Date): Promise<PlanBannerView | null>;
  /** Whether the organization's boxes are stopped because its paid time ended. */
  isStopped(organizationId: string): Promise<boolean>;
  /** Throws (FORBIDDEN, for the person) while the organization is suspended or stopped because paid time ended. */
  assertNotStopped(organizationId: string): Promise<void>;
  /** Throws while the free trial's card check holds the organization back. */
  assertNoProvisionHold(organizationId: string): Promise<void>;
  /** Brings the subscription's items in line with the organization's boxes and members. */
  syncAgentBilling(organizationId: string): Promise<void>;
  /**
   * An agent the organization runs past the plan's included ones (docs/plans/byoc.md §12): its
   * monthly price, and whether the price exists to bill it on. Null with no per-item bill.
   */
  adoptedAgentPrice(organizationId: string): Promise<{ perAgent: number | null; currency: string; available: boolean } | null>;
  /** The plans' headline prices. Empty with no billing. */
  planPrices(names: PlanName[]): Promise<PlanPrice[]>;
  /** What each size would add to the bill if this box were resized to it, in dollars a month. */
  resizeDeltaUsd(organizationId: string, vmId: string): Promise<Partial<Record<"small" | "standard" | "large", number>>>;
  /** The limit a running coupon offer puts on locations, or null. */
  couponZone(organizationId: string, now?: Date): Promise<CouponZone | null>;
  /** Throws `CouponZoneError` when a location is outside the running offer's limit (or `opts.zone`). */
  assertCouponZone(organizationId: string, locations: ReadonlyArray<string | null | undefined>, opts?: { zone?: CouponZone | null; now?: Date }): Promise<void>;

  /** The brain's box as billing will count it, next to the firewall. */
  draftBrainBox(size: BoxSizeId, firewall: Pick<BillableBox, "location" | "zone">, now?: Date): BillableBox;
  /** What ending the trial now with `extraBoxes` added charges today; null when not in the trial. */
  previewTrialEnd(organizationId: string, extraBoxes: readonly BillableBox[] | "as-is", api?: TrialPaymentApi): Promise<TrialCharge | null>;
  /** Ends the trial now with `extraBoxes` added, paid on the card on file. Throws `TrialEndError`. */
  endTrialNow(
    organizationId: string,
    extraBoxes: readonly BillableBox[],
    opts: { idempotencyKey: string; reason: string; actorUserId?: string | null },
    api?: TrialPaymentApi,
  ): Promise<"ended" | "not-trialing">;

  /** Whether onboarding's plan step ends in a checkout. False with no billing. */
  onboardingPaymentRequired(): boolean;
  /** Whether this organization would get the free trial at checkout. */
  trialOffered(organizationId: string, userId: string): Promise<boolean>;
  /** The open first invoice of a refused trial, or null. */
  firstInvoice(organizationId: string): Promise<FirstInvoice | null>;
  /** Records the chosen plan as a local subscription row (no payment). False when one existed. */
  recordLocalPlan(organizationId: string, plan: string, seats: number): Promise<boolean>;
  /** Opens the checkout for the plan chosen in onboarding. Errors come back as values. */
  startOnboardingCheckout(session: AppSession, code?: string): Promise<OnboardingCheckoutResult>;

  /** Whether AI credit top-ups are sold here. */
  aiTopupConfigured(): Promise<boolean>;
  /** Opens a checkout for one AI credit top-up. Returns where to send the browser. */
  startAiTopupCheckout(organizationId: string, actor: BillingActor, amountUsd: number, returnPath?: string): Promise<{ url: string; amountUsd: number }>;
  /** Whether residential exit data is sold here. */
  exitCreditConfigured(): Promise<boolean>;
  /** Opens a checkout for residential exit data. Returns where to send the browser. */
  startExitCreditCheckout(organizationId: string, actor: BillingActor, gigabytes: number): Promise<{ url: string; amountUsd: number }>;
}

/**
 * Constants only, with no imports behind them: what the console shell and other client code read to
 * show or hide billing. Kept apart from `BillingRules` so the shell does not ship the price lists.
 */
export interface BillingFlags {
  /** False in a build with no billing: there is nothing to buy, so links to Billing are hidden. */
  readonly enabled: boolean;
  /** Where the console sends people to change their plan. */
  readonly upgradeHref: string;
  /** The console page that asks a reused trial card before charging it. */
  readonly confirmPaymentPath: string;
  /**
   * The plan slugs this build knows (`resolvePlanSlug`). The cloud's four, or `unlimited` alone with
   * no billing, so neither build reads the other's slug as a plan.
   */
  readonly planSlugs: readonly PlanSlug[];
  /** Whether a plan can start with the free trial (`trialAgentFits` in `app/(agents)/lib/trial-placement.ts`). */
  readonly freeTrial: boolean;
}

/** Pure rules and words, and the flags. Safe in a client component, but large: prefer `BillingFlags`. */
export interface BillingRules extends BillingFlags {
  /** The plan a Stripe lookup key or legacy price id names, or null. */
  planOfPriceId(value: string): PlanSlug | null;
  /** Plans with no agent cap. */
  unlimitedAgents(slug: PlanSlug): boolean;
  /** Agents a plan includes. Null for an unknown slug (the caller fails closed). */
  includedAgents(slug: PlanSlug): number | null;
  /** The sold plan a slug is, for the price of an extra agent; undefined for custom plans. */
  listedPlan(slug: PlanSlug): PlanName | undefined;
  /** Included AI tokens a month. */
  includedAiTokens(slug: PlanSlug): number;
  /** Whether the included AI tokens are given once rather than every month. */
  includedAiOnce(slug: PlanSlug): boolean;
  /** Whether the plan may have the organization's brain. */
  allowsBrain(slug: PlanSlug | null): boolean;
  /** Onboarding's plan step: the plan's sold price ids. */
  planChoice(name: PlanName): PlanChoice;
  /** Onboarding's plan step: the quantity, clamped to what the plan allows. */
  resolvePlanQuantity(name: PlanName, quantity: number): number;

  /** One sentence for a create refused while the trial's card check holds the organization. */
  holdMessage(hold: ProvisionHold): string;
  /** Why the plan has to be paid now, in one sentence. */
  holdReason(hold: Extract<ProvisionHold, { kind: "payment_due" }>): string;
  /** What a plan with one drafted agent costs a month, in cents (onboarding's Solo card). */
  draftedMonthlyCents(plan: "starter" | "team", size: BoxSizeId | undefined, location: HetznerLocation | undefined): number;
  /** "$12.34". */
  formatUsd(cents: number): string;
  /** An amount in a currency, for a Pay button. */
  formatAmount(cents: number, currency: string): string;
  /** "12 November", the day a trial charge falls. */
  chargeDay(iso: string): string;
  /** One sentence for what ending the trial charges. */
  chargeSentence(charge: Pick<TrialCharge, "totalCents" | "lines" | "adjustments">): string;
  /** Whether a running offer's limit allows a location. */
  couponZoneAllows(zone: CouponZone | null, location: string | null | undefined): boolean;
  /** Why a location is outside the offer's limit. */
  couponZoneReason(zone: CouponZone, now?: Date): string;
  /** Onboarding's placement narrowed to the cities a code covers. */
  placementForCode(options: PlacementOptions, codeLocations: readonly string[]): PlacementOptions;
}

/**
 * Type-only: whether an edition's export has the contract's type. The UI facades (`banner.tsx`,
 * `ui.tsx`, `lib/admin/ui.tsx`) re-export by name, so the bundler can drop what a page does not use,
 * and check the type with this instead.
 */
export type Matches<A, B> = [A] extends [B] ? true : false;

/** The components shared pages render. With no billing each renders nothing. */
export interface BillingUi {
  PlanBanner: ComponentType<{ view: PlanBannerView }>;
  TrialChargeLines: ComponentType<{ charge: TrialCharge; testid: string }>;
  TrialConfirmPanel: ComponentType<{ canAnswer?: boolean; embedded?: boolean; onPaid: () => void; onCanceled: () => void }>;
  /** "your Visa ending 4242", or "the card on file". */
  cardName(card: TrialCharge["card"]): string;
}
