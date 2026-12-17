import type { BillingUi, Matches } from "./contract";
import type * as Impl from "@/lib/edition/billing.banner";

/**
 * The console-wide plan banner (`contract.ts`). Its own slot, apart from `ui.tsx`, so the console
 * shell, which renders it on every page, does not ship the trial's components. Nothing in the open build.
 */
export { PlanBanner } from "@/lib/edition/billing.banner";

// Type-only check that this edition's banner matches the contract (no runtime import).
export const BANNER_MATCHES_CONTRACT: Matches<typeof Impl.PlanBanner, BillingUi["PlanBanner"]> = true;
