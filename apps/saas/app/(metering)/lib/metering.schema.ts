import { z } from "zod";

export const usageStatsSchema = z.object({
  requestsToday: z.number().int().nonnegative(),
  blockedToday: z.number().int().nonnegative(),
  // null when (approved + denied) === 0 — the UI falls back to a neutral sub.
  allowRate: z.number().int().min(0).max(100).nullable(),
});
export type UsageStats = z.infer<typeof usageStatsSchema>;

/** This month's firewall requests. There is no request allowance: the count is for reading only. */
export const firewallUsageSchema = z.object({
  requestsThisMonth: z.number().int().nonnegative(),
});
export type FirewallUsage = z.infer<typeof firewallUsageSchema>;

export const PERMISSION_EVENT_TYPES = [
  "permission.approved",
  "permission.created",
  "permission.denied",
] as const;
