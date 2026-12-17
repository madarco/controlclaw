/**
 * Pieces of the MCP OAuth flow shared by its pages (`docs/plans/controlplane-mcp.md` §2).
 *
 * better-auth sends the browser to our pages with the authorization request in the query, signed
 * (`sig`, `exp`, plus `ba_*` bookkeeping). The pages hand that query back as `oauth_query` when they
 * continue the flow.
 */

const SIGNING_PARAMS = new Set(["sig", "exp"]);

type Query = Record<string, string | string[] | undefined>;

export function toSearchParams(query: Query): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) for (const item of value) params.append(key, item);
    else if (value !== undefined) params.append(key, value);
  }
  return params;
}

/**
 * The authorize URL to restart from once the person has a session. The signature and better-auth's
 * bookkeeping are dropped (authorize checks the request afresh), and so is `prompt=login`, which
 * the person has just satisfied: keeping it would send them back to sign in forever.
 */
export function authorizeUrlFrom(params: URLSearchParams): string {
  const clean = new URLSearchParams();
  for (const [key, value] of params) {
    if (SIGNING_PARAMS.has(key) || key.startsWith("ba_")) continue;
    if (key === "prompt") {
      const rest = value.split(" ").filter((prompt) => prompt && prompt !== "login");
      if (rest.length) clean.append(key, rest.join(" "));
      continue;
    }
    clean.append(key, value);
  }
  return `/api/auth/oauth2/authorize?${clean.toString()}`;
}

/** `https://claude.ai/oauth/...` → `claude.ai`; a registered (non-URL) client id → null. */
export function verifiedHostOf(clientId: string): string | null {
  if (!clientId.startsWith("https://")) return null;
  try {
    return new URL(clientId).host;
  } catch {
    return null;
  }
}

export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** Posts to one of better-auth's flow endpoints and follows the redirect it answers with. */
export async function continueOAuth(path: "/oauth2/consent" | "/oauth2/continue", body: Record<string, unknown>) {
  const response = await fetch(`/api/auth${path}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ ...body, oauth_query: window.location.search.slice(1) }),
  });
  if (!response.ok) throw new Error("OAuth step failed");
  const data = (await response.json()) as { redirect_uri?: string; url?: string };
  const next = data.redirect_uri ?? data.url;
  if (!next) throw new Error("OAuth step failed");
  window.location.assign(next);
}
