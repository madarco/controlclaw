import type { AdminUi } from "./contract";
import type { Matches } from "@/lib/billing/contract";
import type * as Impl from "@/lib/edition/admin.ui";

/**
 * The admin seam's client side (`contract.ts`). Empty in the open build. Named re-exports, so a page
 * that needs one of them does not ship the others.
 */
export { AdminSidebarNav, ADMIN_NAV, reportSignupView } from "@/lib/edition/admin.ui";

// Type-only check that this edition's exports match the contract (no runtime import).
export const UI_MATCHES_CONTRACT: [
  Matches<typeof Impl.AdminSidebarNav, AdminUi["AdminSidebarNav"]>,
  Matches<typeof Impl.ADMIN_NAV, AdminUi["ADMIN_NAV"]>,
  Matches<typeof Impl.reportSignupView, AdminUi["reportSignupView"]>,
] = [true, true, true];
