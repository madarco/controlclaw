import type { BillingRules } from "./contract";
import { billingRules as impl } from "@/lib/edition/billing.rules";

/** The billing seam's pure rules (`contract.ts`). Safe in a client component. */
export const billingRules: BillingRules = impl;
export type * from "./types";
