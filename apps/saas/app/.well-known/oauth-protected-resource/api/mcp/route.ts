import { auth } from "@/lib/auth";
import { mcpResource } from "@/lib/mcp/config";

/**
 * RFC 9728 metadata for `/api/mcp`. The `mcp()` plugin serves the same document, but only under
 * `/api/auth`; MCP clients look for it here. `resource` must be exactly the URL a person types.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  url.pathname = "/api/auth/.well-known/oauth-protected-resource/api/mcp";
  const response = await auth.handler(new Request(url, { headers: request.headers }));
  if (response.ok) return response;
  // Fallback if the plugin does not answer on the prefixed path.
  const { baseURL } = await auth.$context;
  return Response.json(
    {
      resource: mcpResource(),
      authorization_servers: [baseURL],
      bearer_methods_supported: ["header"],
      scopes_supported: ["cc:read", "cc:write"],
    },
    { headers: { "Cache-Control": "public, max-age=3600" } },
  );
}
