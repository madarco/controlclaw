import { z } from "zod";
import { TOPUP_AMOUNTS_USD, type Forecast } from "./ai-usage";

/**
 * The AI usage page's data (docs/features/ai-usage.md). The server sends this month's usage as
 * cells (one per agent or firewall, key, model, activity and day) and the client sums them for
 * whichever agents are picked (`usage-calc.ts`), so the agent picker needs no round trip.
 */

/** `2026-11`: a calendar month in UTC, as the page's `?month=` and the MCP tools take it. */
export const usageMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "A month as YYYY-MM");

export const aiUsageInputSchema = z.object({
  agentId: z.string().max(64).optional().describe("One agent's usage only (its id from agents_list). Without it, every agent and the firewall."),
  month: usageMonthSchema
    .optional()
    .describe("A month as YYYY-MM (UTC). Without it, this month. Earlier months have no forecast; usage is kept 13 months, runs 35 days."),
});

export const buyTopupSchema = z.object({
  amountUsd: z
    .number()
    .int()
    .refine((n) => (TOPUP_AMOUNTS_USD as readonly number[]).includes(n), { message: `One of ${TOPUP_AMOUNTS_USD.join(", ")}` })
    .describe(`Dollars of AI usage: ${TOPUP_AMOUNTS_USD.join(", ")}. $10 buys $10 of usage at the providers' prices, no markup.`),
});

/**
 * `sub`: a subscription (ChatGPT, Claude); `incl`: the included tokens; `api`: a key paid per use;
 * `other`: a provider that matched no credential of the organization (a custom one), whose bill
 * ControlClaw cannot know, so it is never counted as billed.
 */
export type UsageKeyKind = "sub" | "incl" | "api" | "other";

export type UsageKey = { id: string; name: string; mask: string | null; kind: UsageKeyKind };

/** An agent, or the firewall (`src: "fw"`, one per organization). */
export type UsageEntity = { id: string; name: string; src: "agent" | "fw"; deleted?: boolean };

/** Tokens of one entity, key, model and activity on one day of the month. */
export type UsageCell = {
  /** Entity id. */
  e: string;
  /** Key id. */
  k: string;
  m: string;
  /** Agent: chat, heartbeat, scheduled, email, meeting, call, other. Firewall: requests, review, messages, email, meetings, websites, apps. */
  a: string;
  /** Day of the month, 1-based (UTC). */
  d: number;
  calls: number;
  inp: number;
  out: number;
  /** Cache reads and writes. */
  cached: number;
  /** At API list prices; null without a price, and for members (no dollars). */
  api: number | null;
};

export type UsageRun = {
  runId: string;
  title: string | null;
  activity: string;
  at: string;
  key: string;
  model: string;
  tokens: number;
  api: number | null;
};

/** Which month the data is for, and what of it is still kept. */
export type UsageMonth = {
  /** `2026-11`. */
  key: string;
  /** This month: it has a today and a forecast. An earlier month is complete and has neither. */
  current: boolean;
  /** The months that can be picked, newest first: this one and the earlier ones with usage, within the 13 months kept. */
  options: string[];
  /** Run rows are kept 35 days: all of this month's, part of them (from `runsFrom`), or none. */
  runsKept: "all" | "part" | "none";
  /** The oldest day runs are kept from, ISO, when only part of the month's are. */
  runsFrom: string | null;
};

export type AiUsageData = {
  /** First of the month, ISO. */
  monthStart: string;
  month: UsageMonth;
  /** Today, as a day of the month (UTC), and the month's length. An earlier month: its last day. */
  day: number;
  monthDays: number;
  /** How much of today has gone, 0..1. */
  dayFraction: number;
  pricesTakenAt: string;
  /** Owners and admins: dollars and top-ups. Members see tokens. */
  canSeeCost: boolean;
  canBuy: boolean;
  /** Top-ups are sold on this deployment and the included tokens are on. */
  topupOnSale: boolean;
  topupAmounts: number[];
  keys: UsageKey[];
  entities: UsageEntity[];
  cells: UsageCell[];
  /** The organization's included tokens, from the gateway (truth for the allowance). */
  included: {
    on: boolean;
    available: boolean;
    state: string;
    includedTokens: number;
    topupTokens: number;
    topupLeftTokens: number;
    usedTokens: number;
    /** Null on a plan whose tokens are given once (Solo): they do not reset. */
    resetsAt: string | null;
    /** This month's included use the boxes did not report one by one (memory search, Doctor, lag). */
    otherTokens: number;
    forecast: Forecast | null;
    /**
     * An earlier month: the included tokens used in it and what it had, from the hourly samples
     * (kept 62 days); null when they are gone. Absent on this month.
     */
    past?: { usedTokens: number; availableTokens: number } | null;
  };
  topups: Array<{ id: string; creditUsd: number; createdAt: string }>;
  /** One agent's page: its runs that used the most this month, when its OpenClaw names runs. */
  runs: UsageRun[] | null;
  /** Runs per activity for that agent, from the same records. */
  runsByActivity: Record<string, number> | null;
  /** Any box has reported usage this month. */
  reporting: boolean;
};
