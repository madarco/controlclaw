/**
 * AI usage (docs/features/ai-usage.md): pure data and arithmetic, safe on the client. Prices, who
 * paid for a call, the forecast and the refill packs.
 */
import priceTable from "./ai-prices.data.json";
import { INCLUDED_OPENCLAW_PROVIDER, TOKENS_PER_USD } from "./included-ai";
import type { LlmUsageBilling } from "@/lib/db/schema/ai-usage";

export type { LlmUsageBilling };

/** Dollars per million tokens, as the gateway lists them. */
export type ModelPrice = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

const PRICES = priceTable.models as Record<string, ModelPrice>;

/** When the price table was taken from the gateway's list (`scripts/gen-ai-prices.ts`). */
export const PRICES_TAKEN_AT: string = priceTable.takenAt;

// ---------------------------------------------------------------------------------------------
// AI credit top-ups

/**
 * The top-ups on sale, in dollars (docs/features/ai-usage.md#top-ups). $10 buys $10 of usage at the
 * providers' current prices, passed through with no markup, and is converted to the allowance at the
 * rate the included tokens use (one weighted token is $0.000001 of gateway list price). The first is
 * the default. Stripe sells them as a quantity of one $1 price (`infra/stripe/main.tf`).
 */
export const TOPUP_AMOUNTS_USD = [10, 25, 50] as const;
export type TopupAmount = (typeof TOPUP_AMOUNTS_USD)[number];
export const DEFAULT_TOPUP_USD: TopupAmount = TOPUP_AMOUNTS_USD[0];

export function isTopupAmount(n: number): n is TopupAmount {
  return (TOPUP_AMOUNTS_USD as readonly number[]).includes(n);
}

/** What a top-up adds to the allowance, in weighted tokens. */
export function topupTokens(usd: number): number {
  return Math.round(usd * TOKENS_PER_USD);
}

/** The smallest top-up that covers `usd`, or the largest when none does (`covers: false`). */
export function topupFor(usd: number): { amount: TopupAmount; covers: boolean } {
  const amount = TOPUP_AMOUNTS_USD.find((a) => a >= usd);
  return amount ? { amount, covers: true } : { amount: TOPUP_AMOUNTS_USD[TOPUP_AMOUNTS_USD.length - 1], covers: false };
}

// ---------------------------------------------------------------------------------------------
// Who paid

/**
 * What the console knows about the credentials behind an agent's call when its usage arrives. The
 * firewall's rows need none: it sends the console's provider names.
 */
export type UsageCredentials = {
  /** The organization's credentials that are not removed: provider → kind. */
  org: ReadonlyMap<string, string>;
  /** The credential providers the agent is bound to → the binding's role (`primary`, `secondary`). */
  agent: ReadonlyMap<string, string>;
};

const OPENAI_CREDENTIALS = ["openai_codex", "openai"] as const;

/**
 * Transports that name the ChatGPT sign-in (`openai-codex-responses` before OpenClaw 2026.9). When
 * one is there it decides, but it rarely is: OpenClaw 2026.9 and 2026.11 record `openai-responses`
 * for a ChatGPT call too (the Codex endpoint is picked when the call is made, not written down), so
 * on prod every ChatGPT row says `openai-responses`.
 */
const CHATGPT_API = /codex|chatgpt/i;

/**
 * OpenClaw has one `openai` provider for the OpenAI key and the ChatGPT subscription; the auth
 * profile picks which, and the transcript does not say. A transport that names ChatGPT decides;
 * otherwise the agent's binding: the OpenAI credential it is bound to (its primary when it has
 * both), else the organization's only OpenAI credential, else the key.
 */
function openaiCredentialOf(api: string, creds: UsageCredentials | undefined): string {
  if (CHATGPT_API.test(api)) return "openai_codex";
  if (creds) {
    const bound = OPENAI_CREDENTIALS.filter((p) => creds.agent.has(p));
    if (bound.length === 1) return bound[0];
    const primary = bound.find((p) => creds.agent.get(p) === "primary");
    if (primary) return primary;
    const held = OPENAI_CREDENTIALS.filter((p) => creds.org.has(p));
    if (held.length === 1) return held[0];
  }
  return "openai";
}

/**
 * OpenClaw's provider id (or the firewall's, which sends the console's provider names) → the
 * console's credential provider. An organization has at most one credential per provider, so this
 * names the credential. `openai` is both the OpenAI key and the ChatGPT subscription
 * (`openaiCredentialOf`).
 */
export function credentialProviderOf(provider: string, api: string, creds?: UsageCredentials): string | null {
  switch (provider) {
    case INCLUDED_OPENCLAW_PROVIDER:
    case "controlclaw_included":
      return "controlclaw_included";
    case "openai":
      return openaiCredentialOf(api, creds);
    case "openai-codex":
    case "openai_codex":
      return "openai_codex";
    case "anthropic":
    case "google":
    case "openrouter":
      return provider;
    case "vercel-ai-gateway":
    case "vercel_gateway":
      return "vercel_gateway";
    default:
      return null;
  }
}

/**
 * Who paid, from the credential provider and its kind: a Claude subscription token (`token`) or a
 * sign-in (`oauth`) is a subscription.
 */
export function billingOf(credentialProvider: string | null, credentialKind: string | null | undefined): LlmUsageBilling {
  if (credentialProvider === "controlclaw_included") return "included";
  if (credentialProvider === "openai_codex") return "subscription";
  if (credentialKind === "oauth") return "subscription";
  if (credentialProvider === "anthropic") return credentialKind === "token" ? "subscription" : "key";
  return credentialProvider ? "key" : "other";
}

// ---------------------------------------------------------------------------------------------
// Prices

const VENDOR: Record<string, string> = { openai: "openai", "openai-codex": "openai", openai_codex: "openai", anthropic: "anthropic", google: "google" };

/** `claude-haiku-4-5-20251001` → `claude-haiku-4.5`: Anthropic's own ids against the gateway's. */
function gatewaySpelling(model: string): string {
  return model.replace(/-\d{8}$/, "").replace(/(\d)-(\d)(?=$|-)/g, "$1.$2");
}

/** The table's entry for a model, or null. Tries the id as given, with the vendor, then a unique suffix match. */
export function priceOf(provider: string, model: string): { id: string; price: ModelPrice } | null {
  const candidates = new Set<string>();
  const bare = model.includes("/") ? model : null;
  if (bare) candidates.add(bare);
  const vendor = VENDOR[provider];
  for (const m of [model, gatewaySpelling(model)]) {
    if (m.includes("/")) candidates.add(m);
    else if (vendor) candidates.add(`${vendor}/${m}`);
  }
  for (const id of candidates) if (PRICES[id]) return { id, price: PRICES[id] };
  const tail = `/${gatewaySpelling(model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model)}`;
  const matches = Object.keys(PRICES).filter((id) => id.endsWith(tail));
  return matches.length === 1 ? { id: matches[0], price: PRICES[matches[0]] } : null;
}

export type TokenCounts = { input: number; output: number; cacheRead: number; cacheWrite: number };

/**
 * Dollars at list price, or null without a price. `input` does not include cached tokens (OpenClaw
 * reports them apart); cache reads and writes without a price of their own count as input.
 */
export function costUsd(price: ModelPrice | null, t: TokenCounts): number | null {
  if (!price) return null;
  const usd = t.input * price.input + t.output * price.output + t.cacheRead * (price.cacheRead ?? price.input) + t.cacheWrite * (price.cacheWrite ?? price.input);
  return usd / 1_000_000;
}

/** Weighted tokens (the allowance's unit) for a dollar amount. */
export function weightedTokens(usd: number): number {
  return Math.round(usd * TOKENS_PER_USD);
}

// ---------------------------------------------------------------------------------------------
// Forecast

export type QuotaSample = { at: number; usedUsd: number };

export type Forecast = {
  /** How many days of samples the rate is from (up to 7). */
  basisDays: number;
  /** Weighted tokens a day at that rate. */
  perDay: number;
  /** Weighted tokens the month is expected to use by the reset. */
  monthTokens: number;
  /** When the available tokens run out at that rate, if before the reset (ISO), else null. */
  runsOutAt: string | null;
  /** Expected use above what is available (0 when it fits). */
  shortTokens: number;
  /** The shortfall in dollars, at the allowance's rate. */
  shortUsd: number;
  /** The top-up that covers the shortfall, when there is one. */
  topup: TopupAmount | null;
  topupCovers: boolean;
};

const DAY_MS = 24 * 60 * 60_000;
export const FORECAST_WINDOW_DAYS = 7;
/** Under this much history there is no forecast: one busy hour is not a month. */
export const FORECAST_MIN_MS = DAY_MS;

/**
 * Usage over the last `FORECAST_WINDOW_DAYS` from the hourly samples of month-to-date use. A sample
 * lower than the one before is a new month (or a new key): its value is all new use.
 */
export function forecast(input: { samples: QuotaSample[]; now: number; usedUsd: number; availableUsd: number; resetAt: number }): Forecast | null {
  const from = input.now - FORECAST_WINDOW_DAYS * DAY_MS;
  const samples = input.samples.filter((s) => s.at >= from && s.at <= input.now).sort((a, b) => a.at - b.at);
  if (samples.length < 2) return null;
  const span = samples[samples.length - 1].at - samples[0].at;
  if (span < FORECAST_MIN_MS) return null;
  let used = 0;
  for (let i = 1; i < samples.length; i++) {
    const d = samples[i].usedUsd - samples[i - 1].usedUsd;
    used += d >= 0 ? d : samples[i].usedUsd;
  }
  const perMs = used / span;
  const left = Math.max(0, input.resetAt - input.now);
  const monthUsd = input.usedUsd + perMs * left;
  const room = input.availableUsd - input.usedUsd;
  const runsOut = perMs > 0 && room > 0 && room / perMs < left ? input.now + room / perMs : room <= 0 && left > 0 ? input.now : null;
  const shortUsd = Math.max(0, monthUsd - input.availableUsd);
  const short = weightedTokens(shortUsd);
  const t = short > 0 ? topupFor(shortUsd) : null;
  return {
    basisDays: Math.round((span / DAY_MS) * 10) / 10,
    perDay: weightedTokens(perMs * DAY_MS),
    monthTokens: weightedTokens(monthUsd),
    runsOutAt: runsOut !== null ? new Date(runsOut).toISOString() : null,
    shortTokens: short,
    shortUsd: Math.round(shortUsd * 100) / 100,
    topup: t?.amount ?? null,
    topupCovers: t?.covers ?? true,
  };
}

/** `$4.20`, `$0.03`, `< $0.01`. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return "< $0.01";
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
