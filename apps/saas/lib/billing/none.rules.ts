import type { BillingRules } from "./contract";
import type { PlanName } from "./types";
import { billingFlags } from "./none.flags";
import { chargeDay, chargeSentence, formatUsd } from "./words";

/**
 * The rules of a build with no billing (docs/plans/oss-fleet-seam.md): every organization is on the
 * `unlimited` plan, so there is no agent cap, no trial and no price. Included AI is a cloud service, so
 * no tokens are included. Pure, like the cloud's.
 */

export const billingRules: BillingRules = {
  ...billingFlags,
  planOfPriceId: () => null,
  unlimitedAgents: () => true,
  includedAgents: () => null,
  listedPlan: () => undefined,
  includedAiTokens: () => 0,
  includedAiOnce: () => false,
  allowsBrain: (slug) => slug !== null,
  planChoice: (name: PlanName) => ({ name, priceId: name.toLowerCase() }),
  resolvePlanQuantity: (_name, quantity) => Math.max(1, Math.floor(quantity) || 1),
  holdMessage: () => "Agents can’t be created right now.",
  holdReason: () => "",
  draftedMonthlyCents: () => 0,
  formatUsd,
  formatAmount: (cents, currency) => new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100),
  chargeDay,
  chargeSentence,
  couponZoneAllows: () => true,
  couponZoneReason: () => "",
  placementForCode: (options) => options,
};
