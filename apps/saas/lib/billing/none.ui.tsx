import type { BillingUi } from "./contract";

/** A build with no billing has no trial and no charge to show: each renders nothing. */

export const TrialChargeLines: BillingUi["TrialChargeLines"] = () => null;
export const TrialConfirmPanel: BillingUi["TrialConfirmPanel"] = () => null;
export const cardName: BillingUi["cardName"] = () => "the card on file";
