import { z } from "zod";
import {
  INCLUDED_DEFAULT_MODEL,
  INCLUDED_DREAMING,
  INCLUDED_EMBEDDING_MODEL,
  INCLUDED_EMBEDDING_MODEL_IDS,
  INCLUDED_MODELS,
  INCLUDED_OPENCLAW_PROVIDER,
  OPENCLAW_DREAMING_DEFAULT,
  includedMemorySearch,
  includedProviderBlock,
} from "./included-ai";
import { recommendedModelRef } from "./model-choices";
import type { AgentLlmBindingState, AgentLlmBoxStatus, AgentLlmRole, LlmChangeKind, LlmChangeStatus, LlmCredentialKind, LlmCredentialMode, LlmCredentialState, LlmProvider } from "@/lib/db/schema/llm";
import type { BoxRead } from "@/app/(vm)/lib/box-read";
import type { LlmCheckLine } from "@controlclaw/console-ui/lib/llm-check";

/**
 * Model providers: the catalog the console shows and the shapes the RPC takes. Everything
 * provider-specific the firewall and the agent boxes need (which host to swap on, which header,
 * the OpenClaw provider id, the default model) is data here and travels with the command.
 */

export const llmProviderSchema = z.enum(["openai", "openai_codex", "anthropic", "google", "openrouter", "vercel_gateway", "controlclaw_included"]);

export type LlmCatalogEntry = {
  id: LlmProvider;
  name: string;
  blurb: string;
  kinds: LlmCredentialKind[];
  /** OpenClaw's provider id (the model ref prefix). */
  openclawProvider: string;
  /**
   * OpenClaw's auth profile id for our credential. Two entries here can share one OpenClaw
   * provider — an OpenAI key and a ChatGPT login are both `openai` — so the profile is what tells
   * them apart, and its auth mode is what picks the transport (api-key → the platform, token →
   * Codex on chatgpt.com).
   */
  authProfileId: string;
  defaultModel: string;
  /** Where the proxy swaps the placeholder for the real secret. */
  swap: { matchDomain: string; locations: string[] };
  /** For keys: where to get one, and what a valid one looks like. */
  keyUrl: string | null;
  keyHelp: string | null;
  keyPattern: RegExp | null;
  tokenPattern?: RegExp;
  /** Placeholder shape OpenClaw accepts for this provider (it validates OpenAI keys and Anthropic tokens). */
  placeholderPrefix: string;
  tokenPlaceholderPrefix?: string;
  /**
   * False for a credential only the firewall uses (the AI Gateway key behind the firewall's AI
   * review): it is never bound to an agent, never the default, and never pushed to a box.
   */
  forAgents?: false;
  /**
   * The plan's included AI tokens: ControlClaw provisions the key, nobody pastes one, and it
   * cannot be removed (only unbound). Carries the OpenClaw provider block the boxes write and
   * the models the proxy lets the key be used for.
   */
  included?: { providerBlock: ReturnType<typeof includedProviderBlock>; allowedModels: string[] };
  /**
   * Embeddings for OpenClaw's memory search, when a credential of this provider can pay for them
   * (apps/saas/docs/features/agent-memory.md). Written to the box's `memory.search`, with the
   * credential's placeholder as the key.
   *
   * Only providers that actually serve `/v1/embeddings` on the host the proxy swaps get one, and
   * in practice that is the plan's included tokens: `wantedMemoryOf` hands their descriptor to
   * every agent that cannot pay for embeddings out of what it answers with, so this field is
   * about which credential's *own* endpoint is used, not about who gets memory search.
   *
   * An organisation that later swaps the included tokens for its own OpenAI key reindexes once.
   * OpenClaw compares a built index against the embedding adapter and the model string, and the
   * two routes share the model (`text-embedding-3-small`) but not the adapter: the gateway needs
   * `openai-compatible`, while an OpenAI key resolves through OpenClaw's own `openai` backend.
   * Giving this entry a `memory` block of its own (`openai-compatible` at api.openai.com, with
   * the placeholder the proxy already swaps there) would make the two identical and the swap
   * free — it is one line, and it is deliberately not taken until somebody can try it against a
   * real OpenAI key, because an explicit provider that turns out to be unreachable is no recall
   * at all where today there is keyword recall.
   */
  memory?: { provider: string; model: string; baseUrl: string; dreaming: boolean };
  /**
   * OpenClaw finds embeddings for this provider by itself, from the credential the agent already
   * holds: an OpenAI API key serves `/v1/embeddings` on the same host and the same secret, so the
   * box needs no `memory.search` block at all and gets one for free, billed to that account.
   *
   * It is not the same as having a `memory` descriptor, and the difference matters: writing our
   * own block over one of these would move the index onto the `openai-compatible` adapter and
   * force a full rebuild, buying nothing. So these agents are left exactly as they are, and the
   * included tokens are not offered to them either.
   *
   * A ChatGPT or Claude *subscription* is the opposite case and must not be confused with it: the
   * OAuth token it answers with is not a Platform API key, and an embedding request carrying one
   * is refused outright (`invalid_issuer`) — which for an explicit provider is no recall at all.
   */
  ownEmbeddings?: true;
};

export function isIncluded(provider: LlmProvider): boolean {
  return provider === "controlclaw_included";
}

export function isForAgents(entry: Pick<LlmCatalogEntry, "forAgents">): boolean {
  return entry.forAgents !== false;
}

/**
 * Binding and credential states that count as "this agent should have embeddings". One list, used
 * by the Model page, by the sweep and by the push that settles them — three places that disagreed
 * would each be certain the other was about to act.
 *
 * `failed` is out on purpose: a binding the box never took is not a model the agent answers with,
 * so promising its memory search would be a promise about a provider that is not there.
 *
 * The same two states gate the organisation's included credential in `includedEmbeddingsFor`: a
 * key still `pending` is one the firewall is being given, and the descriptor may ride along with
 * it rather than wait an hour for the next sweep.
 */
export const MEMORY_LIVE_STATES = ["active", "pending"] as const;

/**
 * The organisation's included AI tokens, when they can pay for embeddings right now: a live
 * gateway key with allowance left. Null for an organisation with no plan, a revoked key, or a
 * month already used up. Built by `includedEmbeddingsFor`.
 */
export type IncludedEmbeddings = { credentialId: string } | null;

/**
 * Why an organisation's included tokens cannot pay for embeddings, when they cannot. Only the
 * first is something a person can do anything about.
 *
 * `can_enable`  the tokens are not on, and this organisation can turn them on. It has a provider
 *               key of its own, so nothing hands them over by itself — that would be a
 *               confirmation code about a change nobody asked for — and the Model page points at
 *               the button on Settings → Model providers instead.
 * `exhausted`   the month's allowance is spent. It comes back on the 1st, so there is nothing to
 *               turn on and offering it would be wrong.
 * `no_plan`     no plan, or one that ended. Nothing to offer until there is a plan again.
 */
export type IncludedEmbeddingsOff = "can_enable" | "exhausted" | "no_plan";

/**
 * The embeddings descriptor an agent should have. Null means "write nothing", which leaves
 * OpenClaw on its own keyword ranking.
 *
 * Three answers, in this order, and the order is the whole rule:
 *
 * 1. **A live binding whose provider pays for its own embeddings endpoint** (`memory`) — today
 *    the included tokens themselves. The agent answers on them, so `INCLUDED_DREAMING` decides
 *    the nightly sweep as well. Even here the allowance has to be able to pay: a month that is
 *    used up takes the block off rather than leave the box sending embedding requests the gateway
 *    answers with a 402, which OpenClaw reports as `memory_search` unavailable — no recall at all,
 *    where the point of stopping was to fall back to keyword recall.
 * 2. **A live binding that resolves embeddings by itself** (`ownEmbeddings`: an OpenAI API key).
 *    Nothing is written: OpenClaw already searches by meaning on that key, and writing our block
 *    over it would move the index to another adapter and force a pointless rebuild.
 * 3. **The organisation's included tokens**, whatever the agent answers with — a ChatGPT or Codex
 *    subscription, Claude, Gemini, OpenRouter, or no model at all. This is what makes search by
 *    meaning ordinary rather than a side-effect of which model somebody picked; OpenClaw 2026.9
 *    keeps the embeddings credential (`memory.search.remote.apiKey`) apart from the chat one, so
 *    the agent's own model, its model list and its auth profiles are untouched.
 *
 *    The sweep is the exception to "the included tokens decide": its calls go to the model the
 *    agent *answers* with, so it keeps OpenClaw's own default here (`OPENCLAW_DREAMING_DEFAULT`)
 *    rather than the `false` we impose on an agent answering on these tokens.
 */
export function wantedMemoryOf(bindings: Array<{ provider: LlmProvider; state: string }>, included: IncludedEmbeddings = null): LlmCatalogEntry["memory"] | null {
  const live = bindings.filter((b) => (MEMORY_LIVE_STATES as readonly string[]).includes(b.state));
  for (const b of live) {
    const entry = catalogEntry(b.provider);
    if (!entry.memory) continue;
    // Our own tokens are the one `memory` entry whose endpoint we are also the payer for, so
    // `included` gates it too. Anyone else's would keep paying whatever our allowance says.
    if (isIncluded(b.provider) && !included) continue;
    return entry.memory;
  }
  if (live.some((b) => catalogEntry(b.provider).ownEmbeddings)) return null;
  if (!included) return null;
  return { ...includedMemorySearch(), dreaming: OPENCLAW_DREAMING_DEFAULT };
}

export const LLM_CATALOG: ReadonlyArray<LlmCatalogEntry> = [
  {
    id: "controlclaw_included",
    name: "Included AI tokens",
    blurb: "AI usage that comes with your plan. Nothing to set up, and a handful of good models to choose from.",
    kinds: ["api_key"],
    openclawProvider: INCLUDED_OPENCLAW_PROVIDER,
    authProfileId: `${INCLUDED_OPENCLAW_PROVIDER}:included`,
    defaultModel: INCLUDED_DEFAULT_MODEL,
    swap: { matchDomain: "ai-gateway.vercel.sh", locations: ["header:authorization"] },
    keyUrl: null,
    keyHelp: null,
    keyPattern: null,
    placeholderPrefix: "vck-cc-included-",
    included: { providerBlock: includedProviderBlock(), allowedModels: [...INCLUDED_MODELS.map((m) => m.id), ...INCLUDED_EMBEDDING_MODEL_IDS] },
    memory: { ...includedMemorySearch(), dreaming: INCLUDED_DREAMING },
  },
  {
    id: "openai",
    name: "OpenAI",
    blurb: "GPT models through the OpenAI API, billed per token to your OpenAI account.",
    kinds: ["api_key"],
    openclawProvider: "openai",
    authProfileId: "openai:controlclaw",
    defaultModel: recommendedModelRef("openai"),
    swap: { matchDomain: "api.openai.com", locations: ["header:authorization"] },
    keyUrl: "https://platform.openai.com/api-keys",
    keyHelp: "Create a secret key at platform.openai.com → API keys. It starts with sk-.",
    keyPattern: /^sk-[A-Za-z0-9_-]{8,}$/,
    placeholderPrefix: "sk-cc-openai-",
    ownEmbeddings: true,
  },
  {
    id: "openai_codex",
    name: "ChatGPT",
    blurb: "Your ChatGPT Plus, Pro or Team subscription, through Codex. No API key, no per-token bill.",
    kinds: ["oauth"],
    openclawProvider: "openai",
    authProfileId: "openai:controlclaw-chatgpt",
    defaultModel: recommendedModelRef("openai_codex"),
    swap: { matchDomain: "chatgpt.com", locations: ["header:authorization"] },
    keyUrl: null,
    keyHelp: null,
    keyPattern: null,
    placeholderPrefix: "",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    blurb: "Claude models. Either an API key (billed per token) or a Claude subscription token.",
    kinds: ["api_key", "token"],
    openclawProvider: "anthropic",
    authProfileId: "anthropic:controlclaw",
    defaultModel: recommendedModelRef("anthropic"),
    swap: { matchDomain: "api.anthropic.com", locations: ["header:x-api-key", "header:authorization"] },
    keyUrl: "https://console.anthropic.com/settings/keys",
    keyHelp: "Create a key at console.anthropic.com → API keys (starts with sk-ant-). For a Claude subscription, run `claude setup-token` on your computer and paste the token (starts with sk-ant-oat01-).",
    keyPattern: /^sk-ant-[A-Za-z0-9_-]{8,}$/,
    tokenPattern: /^sk-ant-oat01-[A-Za-z0-9_-]{8,}$/,
    placeholderPrefix: "sk-ant-cc-",
    tokenPlaceholderPrefix: "sk-ant-oat01-cc-",
  },
  {
    id: "google",
    name: "Google Gemini",
    blurb: "Gemini models through Google AI Studio.",
    kinds: ["api_key"],
    openclawProvider: "google",
    authProfileId: "google:controlclaw",
    defaultModel: "google/gemini-3.1-pro-preview",
    swap: { matchDomain: "generativelanguage.googleapis.com", locations: ["header:x-goog-api-key", "query"] },
    keyUrl: "https://aistudio.google.com/apikey",
    keyHelp: "Create a key at aistudio.google.com → Get API key.",
    keyPattern: /^[A-Za-z0-9_-]{20,}$/,
    placeholderPrefix: "cc-google-",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    blurb: "Many models from many vendors behind one key.",
    kinds: ["api_key"],
    openclawProvider: "openrouter",
    authProfileId: "openrouter:controlclaw",
    defaultModel: "openrouter/auto",
    swap: { matchDomain: "openrouter.ai", locations: ["header:authorization"] },
    keyUrl: "https://openrouter.ai/keys",
    keyHelp: "Create a key at openrouter.ai → Keys (starts with sk-or-).",
    keyPattern: /^sk-or-[A-Za-z0-9_-]{8,}$/,
    placeholderPrefix: "sk-or-cc-",
  },
  {
    id: "vercel_gateway",
    name: "Vercel AI Gateway",
    blurb: "Used by the firewall’s AI review, for example with TypeSafe’s Jev decision model. Agents don’t use it.",
    kinds: ["api_key"],
    openclawProvider: "vercel-ai-gateway",
    authProfileId: "vercel-ai-gateway:controlclaw",
    defaultModel: "typesafe-ai/jev",
    swap: { matchDomain: "ai-gateway.vercel.sh", locations: ["header:authorization"] },
    keyUrl: "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys",
    keyHelp: "Create a key in the Vercel dashboard → AI Gateway → API Keys.",
    keyPattern: /^[A-Za-z0-9_-]{16,}$/,
    placeholderPrefix: "vck-cc-",
    forAgents: false,
  },
];

export function catalogEntry(provider: LlmProvider): LlmCatalogEntry {
  const e = LLM_CATALOG.find((c) => c.id === provider);
  if (!e) throw new Error(`unknown provider ${provider}`);
  return e;
}

/**
 * The provider prefix a stored ref should carry. Bindings written before 2026-09-17 name
 * `openai-codex/…`, a provider id OpenClaw has retired, and signing in again would otherwise pin
 * that dead prefix onto the new profile. The credential's catalog entry is what the ref belongs
 * to, so take the prefix from there rather than from whatever was stored.
 */
export function normalizedModelRef(model: string, entry: LlmCatalogEntry): string {
  const slash = model.indexOf("/");
  return `${entry.openclawProvider}/${slash > 0 ? model.slice(slash + 1) : model}`;
}

/**
 * A model ref as OpenClaw takes it on the wire, pinned to our auth profile
 * (`provider/model@profileId`). Bindings are stored bare; only what goes to a box is pinned,
 * because an organisation with both an OpenAI key and a ChatGPT login has two profiles of
 * OpenClaw's single `openai` provider and a bare `openai/gpt-5.6-sol` would not say which.
 */
export function pinnedModelRef(model: string, entry: LlmCatalogEntry): string {
  return `${normalizedModelRef(model, entry)}@${entry.authProfileId}`;
}

/** The bare `provider/model` behind a pinned ref, for display and comparison. */
export function bareModelRef(ref: string): string {
  const at = ref.lastIndexOf("@");
  // Only our own suffix: profile ids always carry a colon, model date/quantization ones do not.
  return at > 0 && ref.slice(at + 1).includes(":") ? ref.slice(0, at) : ref;
}

/**
 * The model on its own, with neither our profile suffix nor the `provider/` prefix —
 * `moonshotai/kimi-k2.6@…` reads as `kimi-k2.6`. For a card that has no room to name the
 * provider as well; anywhere the provider matters, print it separately.
 */
export function displayModelRef(ref: string): string {
  const bare = bareModelRef(ref);
  const slash = bare.indexOf("/");
  return slash > 0 ? bare.slice(slash + 1) : bare;
}

/**
 * Binding states that mean "this agent answers with this model".
 *
 * `pending` counts. A binding is pending from the moment the change is proposed until the
 * firewall reports back, and it stays pending if that report is lost — while the box has the
 * model and is answering with it. Asking for `active` alone is why two agents on production read
 * **No model yet** while their model calls were succeeding.
 *
 * `failed` does not count: a binding the box refused is not a model the agent answers with.
 */
export const BINDING_ANSWERING_STATES = ["active", "pending"] as const;

export function bindingAnswers(state: string): boolean {
  return (BINDING_ANSWERING_STATES as readonly string[]).includes(state);
}

/**
 * What to call a model on a card, in the words a person would use: `Kimi K2.6`, not
 * `moonshotai/kimi-k2.6`.
 *
 * `displayModelRef` alone is not enough for the included tokens. Their refs carry OpenClaw's
 * provider *and* the vendor — `controlclaw/moonshotai/kimi-k2.6` — so stripping one segment
 * leaves `moonshotai/kimi-k2.6` on a card that has room for four words. The included catalogue
 * already names every model it offers, so use that name when it knows one.
 */
export function modelDisplayName(model: string, provider: LlmProvider): string {
  const bare = bareModelRef(model);
  if (isIncluded(provider)) {
    const prefix = `${INCLUDED_OPENCLAW_PROVIDER}/`;
    const id = bare.startsWith(prefix) ? bare.slice(prefix.length) : bare;
    const known = INCLUDED_MODELS.find((m) => m.id === id);
    if (known) return known.name;
    return id;
  }
  return displayModelRef(bare);
}

// ---- putting the included tokens back on an agent that has none ----

/** How long to leave an agent alone after an automatic bind expired or failed. */
export const LLM_REBIND_RETRY_MS = 10 * 60_000;
/** How many automatic binds an agent gets in a day before the control plane stops asking. */
export const LLM_REBIND_MAX_PER_DAY = 3;
/**
 * How much of an agent's history to read for the decision. Generous on purpose: the daily cap is
 * counted from these rows, so reading only as many as the cap would let a handful of changes
 * somebody made by hand push the automatic ones out of sight and hand out a fresh set of attempts.
 */
export const LLM_REBIND_HISTORY_ROWS = 20;
const DAY_MS = 24 * 60 * 60_000;

export type RebindHistoryRow = { kind: LlmChangeKind; status: LlmChangeStatus; createdAt: Date; requestedByUserId: string | null };

/**
 * May the control plane put the included AI tokens back on an agent that has no model?
 *
 * Never against a person's wishes: a model taken off on purpose (`unbind`) and a change someone
 * cancelled both mean "leave it". A change that expired or failed is retried, spaced out and
 * capped, so a firewall whose codes nobody answers stops asking.
 *
 * `history` is the agent's own `llm_change` rows, newest first — pass at least
 * `LLM_REBIND_HISTORY_ROWS` of them, since the daily cap is counted from what is in here.
 */
export function shouldAutoBind(history: RebindHistoryRow[], now: Date, credentialLandedAt: Date | null = null): boolean {
  const newest = history[0];
  if (!newest) return true; // nothing was ever asked for this agent
  if (newest.status === "cancelled") return false; // a person said no
  if (newest.kind === "unbind" && newest.status === "applied") return false; // a person took the model off
  if ((newest.kind === "bind" || newest.kind === "set_model") && (newest.status === "expired" || newest.status === "failed")) {
    // The credential reached the firewall after this bind was refused: the refusal ("not set up on
    // the firewall") is answered, so the retry does not wait out the spacing (T-109). The daily cap
    // below still holds.
    const answered = !!credentialLandedAt && credentialLandedAt.getTime() > newest.createdAt.getTime();
    if (!answered && now.getTime() - newest.createdAt.getTime() < LLM_REBIND_RETRY_MS) return false;
    const spent = history.filter(
      (r) => r.requestedByUserId === null && (r.kind === "bind" || r.kind === "set_model") && (r.status === "expired" || r.status === "failed") && now.getTime() - r.createdAt.getTime() < DAY_MS,
    );
    return spent.length < LLM_REBIND_MAX_PER_DAY;
  }
  // Anything else — most often a `bind` that applied and whose binding was settled away later,
  // or an `unbind` that never took — leaves the agent with no model, which is what we fix.
  return true;
}

// ---- sending the model to a box that did not answer ----

/**
 * How long the control plane keeps re-sending an agent's model after the box failed to take it.
 *
 * A new agent reports ready as soon as provisioning ends, but OpenClaw is still starting and its
 * CLI is slow on a cold box: on production (2026-09-27) the first push timed out after the
 * firewall's 25 s and nothing asked again, so the agent sat on "No model yet" for good. Thirty
 * minutes covers a slow first boot with room to spare and stops before a box that is really broken
 * is pushed at all day.
 */
export const LLM_PUSH_RETRY_WINDOW_MS = 30 * 60_000;
/** First wait after a failed push; doubles each time, up to the cap below. */
export const LLM_PUSH_RETRY_BASE_MS = 30_000;
export const LLM_PUSH_RETRY_MAX_DELAY_MS = 5 * 60_000;
/**
 * How far back to read push history. Past the window plus the longest wait, so a retry streak is
 * always read whole, and a box that reboots a day later starts a fresh one.
 */
export const LLM_PUSH_HISTORY_MS = LLM_PUSH_RETRY_WINDOW_MS + 60 * 60_000;

/** One `llm.push` for an agent, as the retry plan needs it. */
export type LlmPushAttempt = {
  /** The firewall command's status: queued | sent | done | failed | expired. */
  status: string;
  createdAt: Date;
  updatedAt: Date;
  /**
   * The firewall holds a model for this agent and the box did not take it. Only then is sending
   * it again the fix: a push the firewall answered with nothing to apply is a different problem.
   */
  boxFailed: boolean;
};

export type LlmPushRetryPlan =
  /** Nothing to retry: the last push worked, or none failed on the box. */
  | { kind: "idle" }
  /** A push is on its way to the firewall now. */
  | { kind: "in_flight" }
  /** The last push failed and the next one is due at `at`. */
  | { kind: "waiting"; at: Date }
  /** Due now. */
  | { kind: "due" }
  /** Tried for the whole window. A person has to look at the box. */
  | { kind: "gave_up" };

function retryDelay(failures: number): number {
  return Math.min(LLM_PUSH_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), LLM_PUSH_RETRY_MAX_DELAY_MS);
}

/**
 * What to do about an agent whose model push failed. `attempts` is its `llm.push` history,
 * newest first, from the last `LLM_PUSH_HISTORY_MS` (or `windowMs` plus an hour). `windowMs` is how long
 * a streak is retried: an agent's 30 minutes unless said otherwise.
 *
 * The streak is the run of failed or expired pushes at the front of the list. It counts only if
 * one of them failed on the box itself; the window runs from the first of them.
 */
export function llmPushRetryPlan(attempts: LlmPushAttempt[], now: Date, windowMs: number = LLM_PUSH_RETRY_WINDOW_MS): LlmPushRetryPlan {
  const newest = attempts[0];
  if (!newest) return { kind: "idle" };
  if (newest.status === "queued" || newest.status === "sent") return { kind: "in_flight" };
  const streak: LlmPushAttempt[] = [];
  for (const a of attempts) {
    if (a.status !== "failed" && a.status !== "expired") break;
    streak.push(a);
  }
  if (!streak.length || !streak.some((a) => a.boxFailed)) return { kind: "idle" };
  const first = streak[streak.length - 1];
  const end = first.createdAt.getTime() + windowMs;
  const at = new Date(newest.updatedAt.getTime() + retryDelay(streak.length));
  // Past the window either way: the next push would land after it, or one that was due was never
  // sent (the agent was stopped, a change stayed open, the firewall went quiet) and the console must
  // not say "Applying model…" for as long as the history is read.
  if (at.getTime() > end || now.getTime() > end) return { kind: "gave_up" };
  return at.getTime() <= now.getTime() ? { kind: "due" } : { kind: "waiting", at };
}

/** True while the control plane is still trying: the console says "Applying model…", not "No model yet". */
export function llmPushRetrying(plan: LlmPushRetryPlan): boolean {
  return plan.kind === "in_flight" || plan.kind === "waiting" || plan.kind === "due";
}

/** How long a confirmation code is valid; mirrored on the firewall. */
export const LLM_CODE_TTL_MS = 10 * 60_000;
export const LLM_CODE_ATTEMPTS = 5;
/** A queued change the firewall never picked up within this window is shown as stuck. */
export const LLM_CHANGE_STUCK_MS = 2 * 60_000;
/** A ChatGPT device login must be approved within this window (OpenAI's own limit). */
export const LLM_LOGIN_TTL_MS = 15 * 60_000;

const secretString = z.string().trim().min(8).max(4096);

export const addCredentialSchema = z.object({
  provider: z.enum(["openai", "anthropic", "google", "openrouter", "vercel_gateway"]),
  kind: z.enum(["api_key", "token"]).default("api_key"),
  secret: secretString,
  label: z.string().trim().max(80).optional(),
  /** Replace the current key of this provider instead of adding a new one. */
  replace: z.boolean().default(false),
});
export type AddCredentialInput = z.infer<typeof addCredentialSchema>;

export const credentialIdSchema = z.object({ credentialId: z.string().min(1) });

export const llmRoleSchema = z.enum(["primary", "secondary"]);

/** How a slot is named everywhere a person reads it. Mirrored in rust/bins/mitm-agent/src/channels/llm/mod.rs. */
export function roleLabel(role: AgentLlmRole): string {
  return role === "primary" ? "main model" : "fallback";
}

export const bindSchema = z.object({
  vmId: z.string().min(1),
  credentialId: z.string().min(1),
  /** `provider/model`; the provider's default when omitted. */
  model: z.string().trim().min(3).max(120).regex(/^[a-z0-9_-]+\/[A-Za-z0-9._:/-]+$/i, "Pick a model from the list").optional(),
  /** Which slot to put it in: the model the agent answers with, or the one it falls back to. */
  role: llmRoleSchema.default("primary"),
});
export type BindInput = z.infer<typeof bindSchema>;

export const unbindSchema = z.object({ vmId: z.string().min(1), credentialId: z.string().min(1) });

export const confirmLlmChangeSchema = z.object({
  changeId: z.string().min(1),
  code: z
    .string()
    .trim()
    .transform((s) => s.replace(/\s+/g, ""))
    .pipe(z.string().regex(/^\d{6}$/, "The code is 6 digits")),
});

export const changeIdSchema = z.object({ changeId: z.string().min(1) });
export const vmIdSchema = z.object({ vmId: z.string().min(1) });

/**
 * Check one key or sign-in at its provider now (`llm.check` on the firewall). The first call starts
 * the check and answers `pending` with a `commandId`; call again with it until the answer is `done`.
 */
export const checkCredentialSchema = z.object({
  credentialId: z.string().min(1).describe("The credential to check (`models_list_credentials`)"),
  commandId: z.string().min(1).max(64).optional().describe("The commandId a pending answer returned; leave out to start a check"),
});

/** A check in flight, or what it found (`llmCheckLine`). */
export type LlmCheckView = { state: "pending"; commandId: string } | { state: "done"; line: LlmCheckLine; checkedAt: string };

/** The provider card for a credential: what the key and sign-in dialogs read, wherever they open. */
export function providerCard(provider: LlmProvider, credential: LlmCredentialView | null): LlmProviderCard {
  const c = catalogEntry(provider);
  return { provider: c.id, name: c.name, blurb: c.blurb, kinds: c.kinds, keyUrl: c.keyUrl, keyHelp: c.keyHelp, forAgents: isForAgents(c), credential };
}

// ---- views ----

export type LlmCredentialView = {
  id: string;
  provider: LlmProvider;
  kind: LlmCredentialKind;
  label: string | null;
  hint: string | null;
  state: LlmCredentialState;
  isDefault: boolean;
  mode: LlmCredentialMode;
  lastError: string | null;
  /** How many agents use it. */
  agents: number;
  updatedAt: string;
};

/**
 * What a new agent will answer with: the organisation's default provider and that provider's
 * default model, which `ensureDefaultBinding` proposes when the agent reports ready. `inUse` says
 * another agent already answers with that credential, which is when the firewall normally applies it
 * with no code (T-103). "Normally": the firewall decides, on checks this side cannot see (it must
 * have seen the agent appear since its own last restart, within 30 minutes), so the dialog says so
 * and does not promise. Null when the organisation has no default yet.
 *
 * `firewall` is the organisation's firewall: `container` for a container on a self-hosted console's
 * own Docker, which sends no confirmation codes (the console confirms its changes itself, T-27),
 * `other` for any other firewall, `none` before it has one (`newAgentCodeSentence`).
 */
export type NewAgentModelView = { providerName: string; model: string; inUse: boolean; firewall?: "container" | "other" | "none" } | null;

/**
 * Whether New agent says anything about confirmation codes for the model. Not when the firewall is a
 * container on a self-hosted console's Docker, nor when there is none yet and the agent goes to a
 * Docker server (its firewall is then made there, as a container). Everywhere else it does.
 */
export function newAgentCodeSentence(firewall: NonNullable<NewAgentModelView>["firewall"], dockerHostPicked: boolean): boolean {
  if (firewall === "container") return false;
  if (firewall === "none" && dockerHostPicked) return false;
  return true;
}

/**
 * `llm_change.sent_via` for a bind the firewall applied with no code because it was a new agent's
 * first model on a credential the organisation already uses (T-103). Kept in `sent_via` rather than
 * a column of its own: that column is where each row says how the change was agreed to, and this is
 * one more answer to that question. `changeView` turns it into `withNewAgent` and never shows it raw.
 */
export const NEW_AGENT_SENT_VIA = "new-agent";

export type LlmChangeView = {
  id: string;
  vmId: string | null;
  credentialId: string | null;
  provider: LlmProvider;
  kind: LlmChangeKind;
  summary: string;
  status: LlmChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  /** Applied with no code as part of creating the agent (see `NEW_AGENT_SENT_VIA`). */
  withNewAgent: boolean;
  attemptsLeft: number | null;
  expiresAt: string | null;
  /** While a ChatGPT login is open: what the person types where. */
  login: { userCode: string; verifyUrl: string } | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
};

export type LlmProviderCard = {
  provider: LlmProvider;
  name: string;
  blurb: string;
  kinds: LlmCredentialKind[];
  keyUrl: string | null;
  keyHelp: string | null;
  /** False for a firewall-only credential (see `LlmCatalogEntry.forAgents`). */
  forAgents: boolean;
  credential: LlmCredentialView | null;
};

export type LlmProvidersView = {
  canManage: boolean;
  firewall: { state: "none" | "starting" | "active" | "inactive"; reachable: boolean };
  providers: LlmProviderCard[];
  /** Agents of the org and what each uses, for the overview. */
  agents: Array<{
    vmId: string;
    name: string;
    displayName: string | null;
    status: string;
    /** The model ref, for comparison. `…Label` is what to print. */
    primary: string | null;
    primaryLabel: string | null;
    fallback: string | null;
    fallbackLabel: string | null;
  }>;
  pending: LlmChangeView | null;
  recent: LlmChangeView[];
};

export type AgentLlmBindingView = {
  id: string;
  credentialId: string;
  provider: LlmProvider;
  model: string;
  /** Null while a change that has to move another provider waits for the firewall. */
  role: AgentLlmRole | null;
  state: AgentLlmBindingState;
  boxStatus: AgentLlmBoxStatus | null;
  lastError: string | null;
  /** A `failed` binding the control plane is still re-sending to the box (`llmPushRetryPlan`). */
  retrying?: boolean;
  /**
   * A `pending` binding with no change in flight: the firewall sent it, the box did not answer in
   * time, and the box's next report settles it (`planBoxSync`). Not an error.
   */
  confirming?: boolean;
};

/**
 * How an agent searches its own memory. `semantic` means embeddings are configured and paid for;
 * `keyword` is OpenClaw's own default, which ranks the memory files lexically and needs nothing;
 * `starting` is a box that should have embeddings but has not been given the config yet — the
 * hourly sweep is on its way, and telling that person to buy what they already have would be
 * wrong. `semantic-own` is a box whose embedding provider somebody set by hand;
 * it is not ours to claim credit for, and not ours to take away either.
 *
 * `semantic-key` is an agent holding its own OpenAI key. OpenClaw resolves those embeddings from
 * the key itself and writes no `memory.search`, so the box reports nothing set — which looks
 * exactly like keyword-only from here, and is not. Without this the page would tell somebody who
 * already searches by meaning that it is off, and offer to sell them what they have.
 *
 * The three keyword states differ only in what the line may honestly offer
 * (`IncludedEmbeddingsOff`): `keyword-can-enable` points at the button that turns the tokens on,
 * `keyword-exhausted` at the reset on the 1st, and plain `keyword` at nothing, because there is
 * nothing this person can do about it.
 */
export type AgentMemorySearch = "semantic" | "semantic-own" | "semantic-key" | "keyword" | "keyword-own-key" | "keyword-can-enable" | "keyword-exhausted" | "starting";

/**
 * Whether what the box reports is the memory search it is supposed to have.
 *
 * The provider and the model both have to match, not just "something is set": an organisation
 * that moved off the included tokens keeps the old block until the next push lands, and a line
 * saying its memory search is paid for by tokens it no longer has would be a false billing claim.
 */
export function memoryMatches(reported: { provider: string | null; model: string | null; indexError?: string | null } | undefined, wanted: LlmCatalogEntry["memory"] | null): boolean {
  if (!reported) return false;
  // Nothing to pay for embeddings means nothing for the sweep to do — never a push just to clear.
  // The clear rides on the change that caused it (the firewall keeps owing it until a box takes
  // it), and anything else on the box is somebody's own `memory.search`: OpenClaw's own docs tell
  // people to set `provider: "none"` for deliberate keyword-only recall, and chasing that would
  // be an hourly push, for ever, that changes nothing.
  if (!wanted) return true;
  return reported.provider === wanted.provider && reported.model === wanted.model && !reported.indexError;
}

/** A provider block as the box reports it (`/llm/status` → `blocks`). */
export type ReportedProviderBlock = { provider: string; models: Array<{ id: string; compat: Record<string, unknown> | null }> };

/**
 * Whether a box's provider block has the models and the caching switches it is supposed to have
 * (apps/saas/docs/features/included-ai-tokens.md, "Prompt caching"). A firewall keeps the block it
 * was first given with the credential, so a box set up before the switches existed keeps that one
 * until a push carries the current block; this is how the sweep notices.
 *
 * `undefined` (a box that reports no blocks: an agent build from before 2026-10-15) matches, so an
 * older box is not pushed to every hour for the life of the box.
 */
export function providerBlockMatches(
  reported: ReportedProviderBlock[] | undefined,
  provider: string,
  wanted: { models: ReadonlyArray<{ id: string; compat?: object }> },
): boolean {
  if (!reported) return true;
  const block = reported.find((b) => b.provider === provider);
  if (!block || block.models.length !== wanted.models.length) return false;
  const norm = (c: object | null | undefined) => JSON.stringify(Object.entries(c ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return wanted.models.every((w) => {
    const r = block.models.find((m) => m.id === w.id);
    return !!r && norm(r.compat) === norm(w.compat);
  });
}

/**
 * The one line the Model page shows about memory search.
 *
 * `semantic` names the included AI tokens whatever the agent answers with, because they are what
 * pays for the embeddings in every case we write a block for — an agent on a ChatGPT subscription
 * searches by meaning on the plan's allowance, not on the subscription.
 */
export function memorySearchLine(kind: AgentMemorySearch): string {
  switch (kind) {
    case "semantic":
      return "Search by meaning: on, paid by your included AI tokens.";
    case "semantic-key":
      return "Search by meaning: on, billed to your own OpenAI key.";
    case "semantic-own":
      return "Search by meaning: on, through the embedding provider set on this agent.";
    case "starting":
      return "Search by meaning: being set up. Keyword search only for now.";
    case "keyword-can-enable":
      return "Search by meaning: off, keyword only. Turn on your plan’s included AI tokens in Settings → Model providers. Every agent then gets it, whatever model it answers with.";
    case "keyword-exhausted":
      return "Search by meaning: off until the 1st, because this month’s included AI tokens are used up. Keyword search still works.";
    case "keyword":
      return "Search by meaning: off, keyword only. It runs on your plan’s included AI tokens.";
    case "keyword-own-key":
      // A self-hosted console has no included AI (docs/features/self-hosted.md).
      return "Search by meaning: off, keyword only. An OpenAI key on this agent turns it on.";
  }
}

export type AgentLlmLive = {
  /** `deferred` until somebody has actually asked the box — see `BoxRead`. */
  boxRead: BoxRead;
  status: { primary: string | null; fallbacks: string[]; providers: string[] } | null;
  /** What the box has memory search set to; null when the box could not say. */
  memory: AgentMemorySearch | null;
  /** Catalog per OpenClaw provider id, read from the box. */
  models: Record<string, Array<{ id: string; name: string }>>;
};

export type AgentLlmView = {
  vm: { id: string; name: string; displayName: string | null; status: string };
  canManage: boolean;
  firewall: { state: "none" | "starting" | "active" | "inactive"; reachable: boolean };
  credentials: LlmCredentialView[];
  bindings: AgentLlmBindingView[];
  pending: LlmChangeView | null;
  recent: LlmChangeView[];
  live: AgentLlmLive;
  /**
   * The plan's included AI tokens are paused because ControlClaw's own gateway account has run
   * out of credit, so an agent answering with them cannot answer at all until it is topped up.
   * Shown only when this agent actually uses them (docs/ops/ai-gateway-credit.md).
   */
  includedPaused: boolean;
};

/**
 * The credentials an agent's slots use that stopped working: a sign-in the provider refused when the
 * firewall refreshed it (`onLlmRefreshReport`), or a key the firewall did not take. The agent can't
 * answer with them until someone signs in again or replaces the key. Once each, in slot order.
 */
export function failedSlotCredentials(view: Pick<AgentLlmView, "bindings" | "credentials">): LlmCredentialView[] {
  const out: LlmCredentialView[] = [];
  for (const role of ["primary", "secondary"] as const) {
    const b = view.bindings.find((x) => x.role === role);
    const c = b ? view.credentials.find((x) => x.id === b.credentialId) : undefined;
    if (c && c.state === "failed" && !out.some((o) => o.id === c.id)) out.push(c);
  }
  return out;
}
