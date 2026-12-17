import type { BillingFlags } from "./contract";
import { billingFlags as impl } from "@/lib/edition/billing.flags";

/**
 * The billing seam's flags (`contract.ts`): whether there is billing, two hrefs and the plan slugs.
 * Constants only. Client code that just shows or hides billing reads these, not `billingRules`.
 */
export const billingFlags: BillingFlags = impl;
