import type { BillingUi, Matches } from "./contract";
import type * as Impl from "@/lib/edition/billing.ui";

/**
 * The billing seam's trial components (`contract.ts`). Each renders nothing in the open build. The
 * plan banner, which every console page renders, has its own slot (`banner.tsx`).
 */
export { TrialChargeLines, TrialConfirmPanel, cardName } from "@/lib/edition/billing.ui";

// Type-only check that this edition's components match the contract (no runtime import).
export const UI_MATCHES_CONTRACT: [
  Matches<typeof Impl.TrialChargeLines, BillingUi["TrialChargeLines"]>,
  Matches<typeof Impl.TrialConfirmPanel, BillingUi["TrialConfirmPanel"]>,
  Matches<typeof Impl.cardName, BillingUi["cardName"]>,
] = [true, true, true];
