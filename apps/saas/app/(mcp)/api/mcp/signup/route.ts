import { createMcpHandler } from "@modelcontextprotocol/server";
import { buildSignupServer } from "@/lib/mcp/signup-server";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;

const mcp = createMcpHandler((ctx) => buildSignupServer(ctx.authInfo?.extra?.headers as Headers), {
  legacy: "stateless",
  onerror: (error) => console.error("[mcp signup]", error.message),
});

/**
 * The sign-up MCP server: no token, no session (`lib/mcp/signup-server.ts`). A console cookie is
 * never read here; the tools act for nobody.
 */
export async function POST(request: Request): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES)
    return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Request too large" }, id: null }), {
      status: 413,
      headers: { "Content-Type": "application/json" },
    });
  return mcp.fetch(request, { authInfo: { token: "", clientId: "signup", scopes: [], extra: { headers: request.headers } } });
}

const methodNotAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
