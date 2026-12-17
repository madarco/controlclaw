import type { TrialCharge } from "./types";

/**
 * How amounts and charge dates are written, the same in the console, the tools and both builds.
 * Pure and small, with no price list behind it, so client code (the tool catalog the browser loads)
 * can use it without shipping the cloud's billing rules (docs/plans/oss-fleet-seam.md).
 */

/** "$12", or "$12.34" when there are cents. */
export function formatUsd(cents: number): string {
  const whole = cents % 100 === 0;
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

/** "$5", or "-$5" for a discount or credit. */
export function signedUsd(cents: number): string {
  return cents < 0 ? `-${formatUsd(-cents)}` : formatUsd(cents);
}

/** "8 December 2026": the date of a charge, as the dialog and the tool both say it. */
export function chargeDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** "$31.49 today (Solo plan: $10; Brain (Solo): $5; …)", for a tool's answer. Prices are in USD. */
export function chargeSentence(charge: Pick<TrialCharge, "totalCents" | "lines" | "adjustments">): string {
  const parts = [...charge.lines, ...charge.adjustments].map((l) => `${l.label}: ${signedUsd(l.cents)}`);
  return parts.length ? `${formatUsd(charge.totalCents)} today (${parts.join("; ")})` : `${formatUsd(charge.totalCents)} today`;
}