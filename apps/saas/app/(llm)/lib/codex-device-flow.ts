import "server-only";
import { randomBytes } from "node:crypto";

/**
 * OpenAI's device-code login for Codex, as OpenClaw's own CLI does it (`openclaw models auth
 * login --provider openai --device-code`, `dist/extensions/openai/openai-chatgpt-device-code.js`
 * in the 2026.9 package). The console runs it instead of the box: the person opens the verify URL,
 * types the code, and the resulting tokens go to the org firewall like a pasted key. Only
 * `auth.openai.com` is ever called here.
 */

export const CODEX_OAUTH = {
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  usercodeUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
  pollUrl: "https://auth.openai.com/api/accounts/deviceauth/token",
  tokenUrl: "https://auth.openai.com/oauth/token",
  verifyUrl: "https://auth.openai.com/codex/device",
  redirectUri: "https://auth.openai.com/deviceauth/callback",
} as const;

const DEFAULT_INTERVAL_MS = 5_000;
const TIMEOUT_MS = 30_000;
const ORIGINATOR = "openclaw";

export type DeviceLoginStart = { deviceAuthId: string; userCode: string; verifyUrl: string; intervalMs: number };
export type DeviceLoginPoll = { state: "pending" } | { state: "ready"; authorizationCode: string; codeVerifier: string } | { state: "failed"; message: string };
export type OAuthTokens = { access: string; refresh: string; expires: number; idToken: string | null };

function headers(contentType: string): Record<string, string> {
  return { "Content-Type": contentType, originator: ORIGINATOR, "User-Agent": ORIGINATOR };
}

async function post(fetchImpl: typeof fetch, url: string, contentType: string, body: string): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { method: "POST", headers: headers(contentType), body, signal: controller.signal });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = {};
    }
    return { ok: res.ok, status: res.status, json: json && typeof json === "object" ? json : {} };
  } finally {
    clearTimeout(timer);
  }
}

function errorText(json: Record<string, unknown>, status: number): string {
  const e = typeof json.error === "string" ? json.error : typeof json.error_description === "string" ? json.error_description : null;
  return e ? e.slice(0, 200) : `HTTP ${status}`;
}

export async function startDeviceLogin(fetchImpl: typeof fetch = fetch): Promise<DeviceLoginStart> {
  const r = await post(fetchImpl, CODEX_OAUTH.usercodeUrl, "application/json", JSON.stringify({ client_id: CODEX_OAUTH.clientId }));
  if (!r.ok) {
    throw new Error(r.status === 404 ? "OpenAI’s device login isn’t available right now." : `OpenAI refused to start the login (${errorText(r.json, r.status)}).`);
  }
  const deviceAuthId = typeof r.json.device_auth_id === "string" ? r.json.device_auth_id : null;
  const userCode = typeof r.json.user_code === "string" ? r.json.user_code : typeof r.json.usercode === "string" ? r.json.usercode : null;
  if (!deviceAuthId || !userCode) throw new Error("OpenAI’s answer had no device code.");
  const interval = typeof r.json.interval === "number" && r.json.interval > 0 ? r.json.interval * 1000 : DEFAULT_INTERVAL_MS;
  return { deviceAuthId, userCode, verifyUrl: CODEX_OAUTH.verifyUrl, intervalMs: Math.max(interval, 3_000) };
}

/** One poll. 403/404 mean "not approved yet"; anything else non-OK is final. */
export async function pollDeviceLogin(deviceAuthId: string, userCode: string, fetchImpl: typeof fetch = fetch): Promise<DeviceLoginPoll> {
  const r = await post(fetchImpl, CODEX_OAUTH.pollUrl, "application/json", JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }));
  if (r.ok) {
    const authorizationCode = typeof r.json.authorization_code === "string" ? r.json.authorization_code : null;
    const codeVerifier = typeof r.json.code_verifier === "string" ? r.json.code_verifier : null;
    if (!authorizationCode || !codeVerifier) return { state: "failed", message: "OpenAI’s answer had no exchange code." };
    return { state: "ready", authorizationCode, codeVerifier };
  }
  if (r.status === 403 || r.status === 404) return { state: "pending" };
  return { state: "failed", message: `OpenAI did not approve the login (${errorText(r.json, r.status)}).` };
}

export async function exchangeDeviceCode(authorizationCode: string, codeVerifier: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<OAuthTokens> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: authorizationCode,
    redirect_uri: CODEX_OAUTH.redirectUri,
    client_id: CODEX_OAUTH.clientId,
    code_verifier: codeVerifier,
  });
  const r = await post(fetchImpl, CODEX_OAUTH.tokenUrl, "application/x-www-form-urlencoded", form.toString());
  if (!r.ok) throw new Error(`OpenAI refused the token exchange (${errorText(r.json, r.status)}).`);
  const access = typeof r.json.access_token === "string" ? r.json.access_token : null;
  const refresh = typeof r.json.refresh_token === "string" ? r.json.refresh_token : null;
  if (!access || !refresh) throw new Error("OpenAI’s answer had no tokens.");
  const expiresIn = typeof r.json.expires_in === "number" ? r.json.expires_in : 3600;
  return { access, refresh, expires: now + expiresIn * 1000, idToken: typeof r.json.id_token === "string" ? r.json.id_token : null };
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const AUTH_CLAIM = "https://api.openai.com/auth";
const PROFILE_CLAIM = "https://api.openai.com/profile";

/** The ChatGPT account id (from the access token) and email (from either token). */
export function decodeOpenAIAccount(tokens: Pick<OAuthTokens, "access" | "idToken">): { accountId: string | null; email: string | null; planType: string | null } {
  const access = decodeJwtPayload(tokens.access) ?? {};
  const id = tokens.idToken ? (decodeJwtPayload(tokens.idToken) ?? {}) : {};
  const auth = (access[AUTH_CLAIM] ?? id[AUTH_CLAIM] ?? {}) as Record<string, unknown>;
  const profile = (access[PROFILE_CLAIM] ?? id[PROFILE_CLAIM] ?? {}) as Record<string, unknown>;
  const email = typeof profile.email === "string" ? profile.email : typeof id.email === "string" ? id.email : null;
  return {
    accountId: typeof auth.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null,
    email,
    planType: typeof auth.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : null,
  };
}

/**
 * The placeholder an agent box holds for a ChatGPT login: JWT-shaped, unsigned, carrying the
 * account id claim OpenClaw reads out of the bearer, so the box builds the right headers and the
 * proxy swaps the whole string for the live access token.
 */
export function codexPlaceholder(accountId: string, credentialId: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const nonce = randomBytes(6).toString("base64url");
  return `${b64({ alg: "none", typ: "JWT" })}.${b64({ [AUTH_CLAIM]: { chatgpt_account_id: accountId }, cc: credentialId, n: nonce })}.cc`;
}
