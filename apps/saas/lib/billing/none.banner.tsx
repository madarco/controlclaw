import type { BillingUi } from "./contract";

/** A build with no billing has no paid time to warn about: the banner renders nothing. */
export const PlanBanner: BillingUi["PlanBanner"] = () => null;
