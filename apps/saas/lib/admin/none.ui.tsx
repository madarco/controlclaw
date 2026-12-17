import type { AdminUi } from "./contract";

/** A build without `app/(admin)`: no admin panel to link to, no funnel to report to. */

export const AdminSidebarNav: AdminUi["AdminSidebarNav"] = () => null;
export const ADMIN_NAV: AdminUi["ADMIN_NAV"] = [];
export const reportSignupView: AdminUi["reportSignupView"] = () => {};
