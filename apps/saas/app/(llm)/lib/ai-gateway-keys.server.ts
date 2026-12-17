import "server-only";
import { FALLBACK_SPEECH_MODELS, speechFamily, type SpeechModel } from "@controlclaw/meetings";
import { weightOf, type GatewayPricing, type ModelWeight } from "./included-ai";
import { isProductionDeployment, isSelfHosted } from "@/lib/runtime-env";

/**
 * Vercel AI Gateway API keys for the included AI tokens (docs/features/included-ai-tokens.md).
 *
 * One key per organization, each with a monthly budget that the gateway enforces. This module
 * only manages keys and reads their spend: it never sees a prompt or a completion, which go from
 * the org's firewall straight to the gateway.
 *
 * The token is scoped to a Vercel team used for nothing else (AI_GATEWAY_TEAM_ID), so it cannot
 * touch the app's own project. Endpoints as the Vercel CLI (59.x) calls them:
 *   POST   /v1/api-keys                {purpose, name, aiGatewayQuota:{limitAmount, refreshPeriod}}
 *   PATCH  /v1/api-keys/{id}/quota     {limitAmount, refreshPeriod, active, archived}
 *   GET    /v1/api-keys?purpose=ai-gateway   → apiKeys[].quota.currentSpend
 *   DELETE /v1/api-keys/{id}
 *
 * Plus one on the gateway itself, which is where our own prepaid balance lives — the pot every
 * organization's key spends from (docs/ops/ai-gateway-credit.md):
 *   GET    https://ai-gateway.vercel.sh/v1/credits  → { balance, total_used }
 */

/** The Vercel token was refused: expired, revoked, or scoped to the wrong team. */
export class GatewayAuthError extends Error {}

// Point key management at a local fake in development (scripts/dev-fake-ai-gateway.ts). Honoured
// only on a machine actually running in development: every call below carries
// AI_GATEWAY_ADMIN_TOKEN, a Vercel team admin token, so a redirected call would hand both that
// token and an organization's key to whoever runs the target. `VERCEL_ENV` alone is not enough —
// it is unset on any self-hosted build and reads `preview` on every preview deployment, both of
// which run with NODE_ENV=production.
const API = (process.env.NODE_ENV !== "production" && !isProductionDeployment() && process.env.AI_GATEWAY_API_URL) || "https://api.vercel.com";
// The gateway's own API, which is where the credit balance lives (the key endpoints above are on
// api.vercel.com). Redirectable in development for the same reason and under the same guard as
// `API`: the call carries AI_GATEWAY_ADMIN_TOKEN.
const GATEWAY_API =
  (process.env.NODE_ENV !== "production" && !isProductionDeployment() && process.env.AI_GATEWAY_URL) || "https://ai-gateway.vercel.sh";
// The public, unauthenticated price list: the same for everyone, so it is never redirected.
const GATEWAY_MODELS = "https://ai-gateway.vercel.sh/v1/models";
const TIMEOUT_MS = 15_000;

let fetchImpl: typeof fetch = fetch;
/** Test hook. */
export function setGatewayFetch(f: typeof fetch) {
  fetchImpl = f;
}

/**
 * Whether this console can give organizations included AI: our AI Gateway account's admin token.
 * Never on a self-hosted console (apps/saas/docs/features/self-hosted.md): included AI is ControlClaw's
 * own credit, and a self-hoster's agents use the owner's model keys.
 */
export function gatewayKeysConfigured(): boolean {
  if (isSelfHosted()) return false;
  return !!process.env.AI_GATEWAY_ADMIN_TOKEN && !!process.env.AI_GATEWAY_TEAM_ID;
}

async function call<T>(method: string, path: string, body?: unknown, base = API): Promise<T> {
  const token = process.env.AI_GATEWAY_ADMIN_TOKEN;
  const teamId = process.env.AI_GATEWAY_TEAM_ID;
  if (!token || !teamId) throw new Error("Included AI tokens are not configured (AI_GATEWAY_ADMIN_TOKEN, AI_GATEWAY_TEAM_ID)");
  const url = `${base}${path}${path.includes("?") ? "&" : "?"}teamId=${encodeURIComponent(teamId)}`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error("The AI Gateway could not be reached", { cause: error });
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403) {
    // Worth shouting about: every organization's key management stops until it is replaced, and
    // an access token with an expiry date reaches this quietly on a day nobody is watching.
    console.error(`[included-ai] the Vercel access token was refused (HTTP ${res.status}). Included AI tokens are stuck until AI_GATEWAY_ADMIN_TOKEN is replaced.`);
    throw new GatewayAuthError(`The Vercel access token for the AI Gateway was refused (HTTP ${res.status}). It may have expired or been revoked.`);
  }
  if (!res.ok) throw new Error(`AI Gateway ${method} ${path.split("?")[0]} failed (HTTP ${res.status})`, { cause: text.slice(0, 500) });
  return (text ? JSON.parse(text) : {}) as T;
}

type ApiKey = {
  id: string;
  name?: string;
  createdAt?: number;
  quota?: {
    limitAmount?: number;
    currentSpend?: number;
    refreshPeriod?: string;
    active?: boolean;
  } | null;
};

/**
 * A new key with a monthly budget. The key string is returned once and must not be stored.
 * `name` carries the environment and the org (see `keyNameFor`), which is what tells one
 * environment's keys from another's in a shared Vercel team.
 */
export async function createOrgKey(name: string, limitUsd: number): Promise<{ id: string; key: string }> {
  const r = await call<{ apiKeyString?: string; apiKey?: { id?: string } }>("POST", "/v1/api-keys", {
    purpose: "ai-gateway",
    name,
    aiGatewayQuota: { limitAmount: limitUsd, refreshPeriod: "monthly" },
  });
  if (!r.apiKeyString || !r.apiKey?.id) throw new Error("The AI Gateway returned no key");
  return { id: r.apiKey.id, key: r.apiKeyString };
}

export async function setKeyBudget(keyId: string, limitUsd: number): Promise<void> {
  await call("PATCH", `/v1/api-keys/${encodeURIComponent(keyId)}/quota`, {
    limitAmount: limitUsd,
    refreshPeriod: "monthly",
    active: true,
    archived: false,
  });
}

export async function deleteKey(keyId: string): Promise<void> {
  try {
    await call("DELETE", `/v1/api-keys/${encodeURIComponent(keyId)}`);
  } catch (error) {
    // Already gone is what we wanted.
    if (/HTTP 404/.test((error as Error).message)) return;
    throw error;
  }
}

/** This period's spend of every key in the team, in dollars, by key id. One call for all orgs. */
export type KeySpend = {
  spentUsd: number;
  limitUsd: number | null;
  name: string | null;
  createdAt: number | null;
};

export async function listKeySpend(): Promise<Map<string, KeySpend>> {
  const r = await call<{ apiKeys?: ApiKey[] }>("GET", "/v1/api-keys?purpose=ai-gateway");
  const out = new Map<string, KeySpend>();
  for (const k of r.apiKeys ?? []) {
    out.set(k.id, {
      spentUsd: Number(k.quota?.currentSpend ?? 0) || 0,
      limitUsd: typeof k.quota?.limitAmount === "number" ? k.quota.limitAmount : null,
      name: k.name ?? null,
      createdAt: typeof k.createdAt === "number" ? k.createdAt : null,
    });
  }
  return out;
}

/**
 * ControlClaw's own prepaid credit at the gateway, in dollars — the balance EVERY organization's
 * included tokens are drawn against. `GET /v1/credits` is the gateway's, not api.vercel.com's,
 * and takes the same team-scoped admin token as the key endpoints, so this needs no new secret.
 *
 * `balance` and `total_used` come back as decimal strings, which is why they are parsed rather
 * than read: a number here that silently became NaN would read as "no credit" and email ops.
 */
export async function readGatewayCredit(): Promise<{ balanceUsd: number; totalUsedUsd: number }> {
  const r = await call<{ balance?: string | number; total_used?: string | number }>("GET", "/v1/credits", undefined, GATEWAY_API);
  const balanceUsd = Number(r.balance);
  const totalUsedUsd = Number(r.total_used);
  if (!Number.isFinite(balanceUsd)) throw new Error("The AI Gateway returned no credit balance");
  return { balanceUsd, totalUsedUsd: Number.isFinite(totalUsedUsd) ? totalUsedUsd : 0 };
}

let weightsCache: { at: number; value: Map<string, ModelWeight> } | null = null;
const WEIGHTS_TTL_MS = 60 * 60_000;
/** After a failure, wait this long before asking again: the providers page renders on this call. */
const WEIGHTS_RETRY_MS = 5 * 60_000;

/**
 * Each gateway model's weight from its public price list, cached for an hour. A failure is cached
 * too (for a shorter while) and keeps the prices read last, so a slow or unreachable gateway
 * cannot make every render of the providers page wait out the timeout.
 */
export async function modelWeights(now = Date.now()): Promise<Map<string, ModelWeight>> {
  if (weightsCache && now - weightsCache.at < WEIGHTS_TTL_MS) return weightsCache.value;
  const value = new Map<string, ModelWeight>();
  try {
    const res = await fetchImpl(GATEWAY_MODELS, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as {
      data?: Array<{ id: string; pricing?: GatewayPricing }>;
    };
    for (const m of body.data ?? []) {
      const w = weightOf(m.pricing);
      if (w) value.set(m.id, w);
    }
    weightsCache = { at: now, value };
  } catch (error) {
    console.warn("[included-ai] model prices unavailable", {
      error: (error as Error).message,
    });
    // Weights move rarely, so the last good prices stand; only the next attempt is delayed.
    weightsCache = {
      at: now - WEIGHTS_TTL_MS + WEIGHTS_RETRY_MS,
      value: weightsCache?.value ?? value,
    };
  }
  return weightsCache?.value ?? value;
}

let speechCache: { at: number; value: SpeechModel[] } | null = null;

/**
 * The voice models on the Gateway's public price list (gpt-live plan, D14), cached like the text
 * weights above. Only OpenAI models of a protocol family the voice adapter speaks are kept, with
 * their prices; anything else (other vendors' live models, transcription models) is dropped. When
 * the list cannot be read or has none, the built-in list stands in.
 */
export async function speechModels(now = Date.now()): Promise<SpeechModel[]> {
  if (speechCache && now - speechCache.at < WEIGHTS_TTL_MS) return speechCache.value;
  try {
    const res = await fetchImpl(GATEWAY_MODELS, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      data?: Array<{ id: string; name?: string; type?: string; owned_by?: string; pricing?: Record<string, unknown> }>;
    };
    const price = (value: unknown) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const value: SpeechModel[] = [];
    for (const m of body.data ?? []) {
      if (m.type !== "realtime" || m.owned_by !== "openai") continue;
      const family = speechFamily("gateway", m.id);
      const name = typeof m.name === "string" && m.name.length <= 60 ? m.name : m.id;
      if (family === "live") {
        const perSecond = price(m.pricing?.realtime_session_duration_cost_per_second);
        if (perSecond) value.push({ id: m.id, name, family, perSecond });
      } else if (family === "realtime") {
        const audioIn = price(m.pricing?.audio_input_token_cost), audioOut = price(m.pricing?.audio_output_token_cost);
        if (audioIn && audioOut) value.push({ id: m.id, name, family, audioIn, audioOut });
      }
    }
    value.sort((a, b) => Number(b.family === "live") - Number(a.family === "live") || a.id.localeCompare(b.id));
    // A list with no voice models we can use is a bad read, not an answer: keep what we had.
    speechCache = { at: now, value: value.length ? value : speechCache?.value ?? FALLBACK_SPEECH_MODELS };
  } catch (error) {
    console.warn("[speech] model catalog unavailable", { error: (error as Error).message });
    speechCache = { at: now - WEIGHTS_TTL_MS + WEIGHTS_RETRY_MS, value: speechCache?.value ?? FALLBACK_SPEECH_MODELS };
  }
  return speechCache.value;
}
