import "server-only";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import { getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/server";
import { auth } from "@/lib/auth";
import { mcpResource, SCOPE_READ, SCOPE_WRITE } from "./config";

/** Keys rotate rarely; a short cache saves one query per call and picks a new key up quickly. */
const JWKS_CACHE_MS = 5 * 60 * 1000;
let cached: { at: number; jwks: ReturnType<typeof createLocalJWKSet> } | null = null;

async function localJwks(force = false) {
  if (!force && cached && Date.now() - cached.at < JWKS_CACHE_MS) return cached.jwks;
  const keys = (await auth.api.getJwks()) as unknown as JSONWebKeySet;
  cached = { at: Date.now(), jwks: createLocalJWKSet(keys) };
  return cached.jwks;
}

export function mcpChallenge(status: 401 | 403, error: "invalid_token" | "insufficient_scope" | null, message: string) {
  // Both scopes: a client that asks for exactly what the challenge names (the MCP Inspector does)
  // would otherwise never be offered changes. The consent page lets the person untick writing, and a
  // member cannot grant it at all.
  const parts = [`resource_metadata="${getOAuthProtectedResourceMetadataUrl(new URL(mcpResource()))}"`, `scope="${SCOPE_READ} ${SCOPE_WRITE}"`];
  if (error) parts.unshift(`error="${error}"`);
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", "WWW-Authenticate": `Bearer ${parts.join(", ")}` },
  });
}

/**
 * Verifies an MCP access token in process, against the keys in our own database
 * (`auth.api.getJwks`). better-auth's `requireMcpAuth` fetches them over HTTP from this same
 * deployment instead, which a Vercel preview's deployment protection and a dev server's local
 * certificate both refuse.
 *
 * Checks the signature, issuer, audience (the MCP resource), expiry and the `cc:read` scope, and
 * answers anything else with the RFC 9728 challenge MCP clients start their sign-in from.
 */
export async function verifyMcpRequest(request: Request): Promise<{ claims: JWTPayload } | { response: Response }> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return { response: mcpChallenge(401, null, "Sign in to ControlClaw to use this server.") };
  const { baseURL } = await auth.$context;
  const options = { issuer: baseURL, audience: mcpResource() };
  let claims: JWTPayload;
  try {
    claims = (await jwtVerify(match[1], await localJwks(), options)).payload;
  } catch (error) {
    // A key we have not loaded yet: reload once before refusing.
    if ((error as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY")
      return { response: mcpChallenge(401, "invalid_token", "The access token is not valid.") };
    try {
      claims = (await jwtVerify(match[1], await localJwks(true), options)).payload;
    } catch {
      return { response: mcpChallenge(401, "invalid_token", "The access token is not valid.") };
    }
  }
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  if (!scopes.includes(SCOPE_READ)) return { response: mcpChallenge(403, "insufficient_scope", "Missing scope cc:read.") };
  return { claims };
}
