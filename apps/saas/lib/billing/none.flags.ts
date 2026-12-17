import type { BillingFlags } from "./contract";

/** A build with no billing: no Billing page, and one plan (docs/plans/oss-fleet-seam.md). */
export const billingFlags: BillingFlags = {
  enabled: false,
  upgradeHref: "/settings",
  confirmPaymentPath: "/settings",
  planSlugs: ["unlimited"],
  freeTrial: false,
};
