import { z } from "zod";
import { MAX_CREDIT_GB, MIN_CREDIT_GB } from "./exit-allowance";
import type { ExitTokenState } from "@/lib/db/schema/exit";

/** What the Exit card shows about the ControlClaw relay's prepaid bytes. */
export type ExitAllowanceView = {
  /** False when the platform has no relay configured; the card is not rendered at all. */
  available: boolean;
  tokenState: ExitTokenState;
  tokenHint: string | null;
  includedBytes: number;
  usedBytes: number;
  purchasedBytes: number;
  remainingBytes: number;
  resetsAt: string;
  lastReportAt: string | null;
  lastError: string | null;
  /** Dollars per gigabyte of credit, so the buy dialog does not hard-code it. */
  usdPerGigabyte: number;
  /** Owners and admins; a member sees the numbers and no buttons. */
  canBuy: boolean;
  canManage: boolean;
};

export const buyExitCreditSchema = z.object({
  gigabytes: z.number().int().min(MIN_CREDIT_GB).max(MAX_CREDIT_GB),
});

/**
 * One batch from a relay. `key` is the relay's idempotency key: the same key is applied once,
 * however many times it arrives.
 */
export const exitUsageReportSchema = z.object({
  key: z.string().min(8).max(100),
  organizationId: z.string().min(1).max(64),
  tokenId: z.string().min(1).max(64),
  bytes: z.number().int().min(0).max(1_000_000_000_000),
  connections: z.number().int().min(0).max(1_000_000).optional(),
  from: z.string().min(1).max(40),
  to: z.string().min(1).max(40),
});

/**
 * How many reports one call may carry. The relay chunks to this figure
 * (`packages/exit-relay/src/metering.ts`), and it is well under the buffer it keeps while the
 * control plane is unreachable — a batch this route refuses outright is usage nobody is charged
 * for, so the two numbers have to be read together.
 */
export const EXIT_USAGE_MAX_REPORTS = 500;

export const exitUsageBodySchema = z.object({
  relay: z.string().min(1).max(64),
  reports: z.array(exitUsageReportSchema).default([]),
  /** Organizations with nothing to report that want their balance back anyway. */
  refresh: z.array(z.string().min(1).max(64)).max(EXIT_USAGE_MAX_REPORTS).default([]),
});

export type ExitUsageBody = z.infer<typeof exitUsageBodySchema>;

/**
 * Turning the included exit on. There is no credential to collect (the control plane mints the
 * token itself), so the only things a person chooses are the ones the customer-account dialog
 * also offers.
 */
export const connectControlClawExitSchema = z.object({
  sticky: z.boolean().default(true),
  /** Null removes the ceiling; omitted keeps whatever is set. */
  capBytes: z.number().int().min(0).nullish(),
});
