import "server-only";
import type { BillingServer } from "./contract";
import { billing as impl } from "@/lib/edition/billing.server";

/** The billing seam's server side (`contract.ts`). Stripe in the cloud, no billing in the open build. */
export const billing: BillingServer = impl;
export * from "./types";
