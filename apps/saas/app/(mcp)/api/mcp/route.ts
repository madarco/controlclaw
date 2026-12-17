import { createMcpHandler } from "@modelcontextprotocol/server";
import { mcpChallenge, verifyMcpRequest } from "@/lib/mcp/verify-token";
import { buildPublicServer, type PublicMcpCaller } from "@/lib/mcp/public-server";
import { resolvePublicCaller, touchConsent } from "@/lib/mcp/caller";

export const runtime = "nodejs";
// Above SERVICE_ACTION_TIMEOUT_MS (`app/(vm)/lib/vm-command.ts`): agents_start/stop/restart and
// brain_command wait for the box's systemctl call.
export const maxDuration = 120;

/** No tool input comes near this; Vercel's own cap is 4.5 MB (`docs/plans/controlplane-mcp.md` §1). */
const MAX_BODY_BYTES = 256 * 1024;

const mcp = createMcpHandler(
  (ctx) => buildPublicServer(ctx.authInfo?.extra?.caller as PublicMcpCaller),
  { legacy: "stateless", onerror: (error) => console.error("[mcp]", error.message) },
);

function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/**
 * The public MCP endpoint. `verifyMcpRequest` checks the JWT (signature, issuer, audience, expiry,
 * `cc:read`); then the consent must still exist (revoking is immediate even though the token is not)
 * and the person must still belong to the organization the token names. Their role is read here, on
 * every call, never from the token.
 *
 * A console cookie is never accepted in place of a token: a page on a box hostname could otherwise
 * drive this endpoint with a signed-in person's session.
 */
export async function POST(request: Request): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return jsonRpcError(413, "Request too large");

  const verified = await verifyMcpRequest(request);
  if ("response" in verified) return verified.response;

  const caller = await resolvePublicCaller(verified.claims);
  if (caller === "revoked")
    return mcpChallenge(401, "invalid_token", "This connection was disconnected. Connect ControlClaw again.");
  if (caller === "not_member") return jsonRpcError(403, "You are no longer a member of this organization.");

  void touchConsent(caller.consentId, caller.lastUsedAt);
  return mcp.fetch(request, {
    authInfo: { token: "", clientId: caller.client.id, scopes: caller.principal.scopes, extra: { caller } },
  });
}

const methodNotAllowed = () =>
  new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
