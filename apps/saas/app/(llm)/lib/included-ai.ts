import type { IncludedAiView } from "./included-ai.schema";

/**
 * Included AI tokens (docs/features/included-ai-tokens.md): the AI usage that comes with every
 * plan. Pure data and arithmetic, safe on the client.
 *
 * Each org gets its own Vercel AI Gateway key with a monthly dollar budget. The key lives only on
 * the org's firewall; agents hold a placeholder and reach the gateway through an OpenClaw
 * provider block that lists the models below, and the proxy refuses any other model on that key.
 *
 * Usage is shown in weighted tokens: one token is $0.000001 of gateway list price, so a model
 * that costs five times more per token uses the allowance five times faster.
 */

/** OpenClaw's provider id for the included tokens (the model ref prefix). */
export const INCLUDED_OPENCLAW_PROVIDER = "controlclaw";
export const INCLUDED_BASE_URL = "https://ai-gateway.vercel.sh/v1";
export const INCLUDED_API = "openai-completions";

export type IncludedModel = { id: string; name: string };

/**
 * What OpenClaw is told the gateway can do for one model (`models.providers.controlclaw.models[].compat`),
 * for prompt caching. Without it OpenClaw treats the gateway as an unknown OpenAI-compatible proxy
 * and sends neither of the two things caching needs from the client:
 *
 * - `supportsPromptCacheKey`: a `prompt_cache_key` per session, so the upstream keeps sending one
 *   conversation to the machine that holds its cache.
 * - `cacheControlFormat: "anthropic"`: Anthropic's `cache_control` markers on the tool list, the
 *   stable system prompt and the latest message. Claude caches nothing without them. The gateway's
 *   Chat Completions endpoint passes them through: measured on 2026-10-15, Claude Haiku 4.5 read
 *   9,468 of 9,485 prompt tokens from the cache on the second call with markers and none without,
 *   at a tenth of the price. Only on the Claude models; the others cache on their own.
 *
 * Measurements and the reasoning: apps/saas/docs/features/included-ai-tokens.md, "Prompt caching".
 */
export type IncludedModelCompat = { supportsPromptCacheKey: true; cacheControlFormat?: "anthropic" };

export function includedModelCompat(modelId: string): IncludedModelCompat {
  return modelId.startsWith("anthropic/") ? { supportsPromptCacheKey: true, cacheControlFormat: "anthropic" } : { supportsPromptCacheKey: true };
}

/**
 * The models the included tokens can be spent on, cheapest first. Gateway ids (`vendor/model`),
 * checked against https://ai-gateway.vercel.sh/v1/models. The first one is the default.
 */
export const INCLUDED_MODELS: ReadonlyArray<IncludedModel> = [
  { id: "moonshotai/kimi-k2.6", name: "Kimi K2.6" },
  { id: "openai/gpt-5.4-mini", name: "GPT-5.4 mini" },
  { id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5" },
  { id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5" },
];

/**
 * What the included tokens pay for OpenClaw's memory search with
 * (apps/saas/docs/features/agent-memory.md). OpenAI's small embedding model on purpose: it is what
 * OpenClaw reaches for by itself when an organisation uses its own OpenAI key, so both routes
 * produce the same vectors. It is not one of `INCLUDED_MODELS` — nobody picks it as a model to
 * answer with — but the proxy has to let it through, so it joins the key's allow-list.
 *
 * Written without the `openai/` vendor prefix the gateway lists it under, because OpenClaw ties a
 * built index to the embedding adapter and the model string (nothing else — not the base URL,
 * checked against 2026.9.6), and the unprefixed spelling is the one OpenAI's own API takes. The
 * gateway resolves either, so this is the spelling both routes can share.
 *
 * At $0.00000002 a token it weighs 0.02 against the allowance, against 0.95 for a token into the
 * cheapest model an agent answers with: indexing a whole workspace costs a rounding error.
 */
export const INCLUDED_EMBEDDING_MODEL: IncludedModel = { id: "text-embedding-3-small", name: "OpenAI text-embedding-3-small" };

/**
 * The spellings the proxy lets an embedding request name. OpenClaw sends what is configured, but
 * the gateway's own model list says `openai/text-embedding-3-small`, and an allow-list that is
 * missing the spelling actually sent makes the proxy answer the request itself — which for an
 * explicit embedding provider is not keyword-only recall but no recall at all.
 */
export const INCLUDED_EMBEDDING_MODEL_IDS = [INCLUDED_EMBEDDING_MODEL.id, `openai/${INCLUDED_EMBEDDING_MODEL.id}`];

/**
 * The `memory.search` block an agent box writes when it pays for embeddings with these tokens.
 *
 * OpenClaw 2026.9 keeps a credential for embeddings of its own — `memory.search.remote.apiKey`,
 * with its own `baseUrl` and `model` — separate from the credential the agent answers with. That
 * separation is the whole of this feature: the embedding request carries the included key's
 * placeholder whatever the chat credential is, so a box answering on a ChatGPT subscription no
 * longer sends a subscription OAuth token to an embeddings endpoint (the gateway and OpenAI both
 * refuse that with `invalid_issuer`, seen on prod on a customer's agent).
 *
 * `openai-compatible` rather than the `controlclaw` provider block: a provider block resolves its
 * key from the box's auth profile, which is the chat credential again, and an embedding request
 * that resolves no key at all fails — which for an explicit provider means `memory_search`
 * reports unavailable rather than falling back to keyword ranking.
 */
export function includedMemorySearch() {
  return { provider: "openai-compatible", model: INCLUDED_EMBEDDING_MODEL.id, baseUrl: INCLUDED_BASE_URL };
}

/**
 * Whether OpenClaw's nightly memory-consolidation sweep ("dreaming") runs while an agent answers
 * on the included tokens. It is off.
 *
 * The sweep is a cron job (`0 3 * * *`) that runs several tool-free completions over the agent's
 * recent material to promote lines into `MEMORY.md`. Measured against the gateway on 2026-09-24:
 * one consolidation-sized completion on Kimi K2.6 (8,027 tokens in, 139 out) costs 8,182 weighted
 * tokens, so a daily sweep of three or four of them is 0.7M-1.0M a month — 15-20% of a Starter
 * plan's 5M allowance, and that is the floor: the prompt grows with the workspace.
 *
 * Recall itself costs a rounding error (0.02 a token against 0.95 for the cheapest model an agent
 * answers with), so the memory an agent searches still works. What is off is only the part that
 * rewrites `MEMORY.md` by itself overnight.
 *
 * An organisation paying for its own model keeps OpenClaw's default, which is on: the bill for
 * those completions is theirs and the sweep is worth having.
 */
export const INCLUDED_DREAMING = false;

/**
 * OpenClaw's own default for the nightly sweep, used for an agent whose embeddings we pay for but
 * whose *answers* somebody else pays for (a ChatGPT or Claude subscription, an OpenRouter key).
 *
 * The sweep's calls go to the model the agent answers with, not to the embedding model, so who
 * pays for them is not our decision to make: turning it off would take away a nightly tidy-up
 * that costs the organisation's own provider a few completions, purely because we started paying
 * for its recall. `INCLUDED_DREAMING` still applies to an agent that *answers* on these tokens.
 */
export const OPENCLAW_DREAMING_DEFAULT = true;

/** The firewall's AI review can use these on the included tokens (it calls the gateway itself). */
export const INCLUDED_REVIEW_MODELS: ReadonlyArray<IncludedModel> = [{ id: "typesafe-ai/jev", name: "Jev (TypeSafe)" }, ...INCLUDED_MODELS];

export const INCLUDED_DEFAULT_MODEL = `${INCLUDED_OPENCLAW_PROVIDER}/${INCLUDED_MODELS[0].id}`;

/** What the agent box writes to `models.providers.controlclaw`. */
export function includedProviderBlock() {
  return {
    baseUrl: INCLUDED_BASE_URL,
    api: INCLUDED_API,
    models: INCLUDED_MODELS.map((m) => ({ id: m.id, name: m.name, compat: includedModelCompat(m.id) })),
  };
}

export const TOKENS_PER_USD = 1_000_000;

/** The gateway's smallest budget. */
const MIN_BUDGET_USD = 1;

/** The key's monthly budget for an allowance of weighted tokens. */
export function budgetUsdFor(tokens: number): number {
  return Math.max(MIN_BUDGET_USD, Math.round((tokens / TOKENS_PER_USD) * 100) / 100);
}

export function tokensForUsd(usd: number): number {
  return Math.round(usd * TOKENS_PER_USD);
}

/** Budgets reset on the 1st of the month at 00:00 UTC (the gateway's `monthly` period). */
export function nextResetAt(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/** Per-token prices as the gateway lists them (`/v1/models` → `pricing`, dollars as strings). */
export type GatewayPricing = {
  input?: string;
  output?: string;
  input_cache_read?: string;
};

export type ModelWeight = {
  input: number;
  output: number;
  cacheRead: number | null;
};

/** How many weighted tokens one real token of this model costs: its price over $0.000001. */
export function weightOf(pricing: GatewayPricing | null | undefined): ModelWeight | null {
  const n = (v: string | undefined) => (v === undefined ? null : Number(v));
  const input = n(pricing?.input);
  const output = n(pricing?.output);
  if (input === null || output === null || !Number.isFinite(input) || !Number.isFinite(output)) return null;
  const cache = n(pricing?.input_cache_read);
  const w = (usd: number) => Math.round(usd * TOKENS_PER_USD * 100) / 100;
  return {
    input: w(input),
    output: w(output),
    cacheRead: cache !== null && Number.isFinite(cache) ? w(cache) : null,
  };
}

/** `1,234,567` → `1.2M`, for the usage bar. */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(Math.round(tokens));
}

/** From this share of the included AI used, its bars turn amber (and the first usage email goes out). */
export const INCLUDED_AI_WARN_PERCENT = 80;

/** What a usage bar needs: tokens used against what the plan includes. */
export type IncludedAiMeter = { usedTokens: number; includedTokens: number; percent: number };

/**
 * The organization's included AI as a bar, or null when its agents do not run on it (the plan has
 * none, it is turned off, or it failed). The Overview card, the sidebar and Billing all draw from
 * this, so they agree on when the bar shows.
 *
 * A new organization reads `off` until its firewall's first heartbeat creates the key by itself.
 * That counts as on, at zero: it will be on with no click.
 *
 * `includedTokens` is the plan's tokens and the AI credit top-ups together: one pot
 * (docs/features/ai-usage.md#top-ups).
 */
export function includedAiMeter(
  view: Pick<IncludedAiView, "available" | "state" | "usedTokens" | "includedTokens"> & Partial<Pick<IncludedAiView, "startsAutomatically" | "topupTokens">> | null,
): IncludedAiMeter | null {
  if (!view?.available) return null;
  const on =
    view.state === "active" || view.state === "exhausted" || view.state === "starting" || (view.state === "off" && !!view.startsAutomatically);
  if (!on) return null;
  const total = view.includedTokens + (view.topupTokens ?? 0);
  const percent = total > 0 ? Math.round((view.usedTokens / total) * 100) : 0;
  return { usedTokens: view.usedTokens, includedTokens: total, percent };
}
