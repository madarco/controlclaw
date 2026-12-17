/**
 * ControlClaw residential (included): the prepaid bytes model
 * (docs/features/residential-exit.md). Pure data and arithmetic, safe on the client.
 *
 * Every plan comes with a small monthly allowance of residential bytes. Past that, bytes come out
 * of credit packs bought before they are used. Nothing is ever billed afterwards: when both are
 * gone the relay refuses, and the customer sees why in Activity.
 */

/**
 * What a gigabyte of residential traffic costs a customer: $12 (owner's pricing, November 2026).
 * Apify charges ControlClaw $8 on its Starter tier (https://apify.com/pricing, read 2026-09-23).
 *
 * The Stripe price comes from the same number: `oneTime.residential_gb` in
 * `app/(payments)/lib/pricing-catalogue.json`, which `infra/stripe` reads. A test checks they agree.
 */
export const RESIDENTIAL_USD_PER_GB = 12;

/** A gigabyte, as the console counts it and as Stripe sells it. Decimal, not 2^30. */
export const BYTES_PER_GB = 1_000_000_000;

/** Residential bytes every plan includes each month. Small on purpose: it is a taster, not a tier. */
export const INCLUDED_RESIDENTIAL_BYTES = 1 * BYTES_PER_GB;

/** Credit packs are sold by the gigabyte; this bounds one checkout. */
export const MIN_CREDIT_GB = 1;
export const MAX_CREDIT_GB = 500;

export function creditPriceUsd(gigabytes: number): number {
  return Math.round(gigabytes * RESIDENTIAL_USD_PER_GB * 100) / 100;
}

/** Budgets reset on the 1st of the month at 00:00 UTC, like the included AI tokens. */
export function nextResetAt(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export type AllowanceState = {
  includedBytes: number;
  usedBytes: number;
  purchasedBytes: number;
};

/**
 * What is left to spend: whatever the month still has, plus the credit that never expires.
 */
export function remainingBytes(state: AllowanceState): number {
  return Math.max(0, state.includedBytes - state.usedBytes) + Math.max(0, state.purchasedBytes);
}

/**
 * Apply metered bytes.
 *
 * The month's allowance is spent first and credit only covers what runs past it, so a customer
 * who bought a pack in March still gets April's included gigabyte before the pack is touched.
 * `usedBytes` stays the period's true total — including the part that came out of credit — which
 * is what the console's "X of Y used" line reads.
 */
export function applyUsage(state: AllowanceState, bytes: number): AllowanceState {
  if (bytes <= 0) return state;
  const overageBefore = Math.max(0, state.usedBytes - state.includedBytes);
  const usedBytes = state.usedBytes + bytes;
  const overageAfter = Math.max(0, usedBytes - state.includedBytes);
  return {
    includedBytes: state.includedBytes,
    usedBytes,
    purchasedBytes: Math.max(0, state.purchasedBytes - (overageAfter - overageBefore)),
  };
}

/** `1_500_000_000` → `1.5 GB`, for the usage bar. */
export function formatBytes(bytes: number): string {
  if (bytes >= BYTES_PER_GB) {
    const gb = bytes / BYTES_PER_GB;
    return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1).replace(/\.0$/, "")} GB`;
  }
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${Math.round(bytes)} B`;
}
