import { createMcpHandler } from "@modelcontextprotocol/server";
import { AgentAuthError, verifyAgentMcpRequest, type AgentCaller } from "@/lib/mcp/agent-auth";
import { buildAgentServer, isSettingToolName } from "@/lib/mcp/agent-server";

export const runtime = "nodejs";
// Above SERVICE_ACTION_TIMEOUT_MS (`app/(vm)/lib/vm-command.ts`): agents_start/stop/restart and
// brain_command wait for the box's systemctl call.
export const maxDuration = 120;

const MAX_BODY_BYTES = 256 * 1024;

const mcp = createMcpHandler(
  (ctx) => buildAgentServer(ctx.authInfo?.extra?.caller as AgentCaller, { settingTools: ctx.authInfo?.extra?.settingTools === true }),
  { legacy: "stateless", onerror: (error) => console.error("[mcp/agent]", error.message) },
);

function jsonRpcError(status: number, message: string) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * The agent MCP endpoint (docs/plans/controlplane-mcp.md §5). Reached only through an
 * organization's firewall, whose gate signs each call for the agent it came from; there is no
 * OAuth here and no token on the agent box. The body is read once, checked against the hash in the
 * firewall's token, and handed to the MCP handler as it was.
 */
export async function POST(request: Request): Promise<Response> {
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return jsonRpcError(413, "Request too large");
  const body = await request.text();
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) return jsonRpcError(413, "Request too large");

  let caller: AgentCaller;
  try {
    caller = await verifyAgentMcpRequest(request, body);
  } catch (error) {
    if (error instanceof AgentAuthError) return jsonRpcError(error.status, error.message);
    throw error;
  }
  // The template runner's tools (`setting_read`, …) are offered only to a call that names one, so
  // they never appear in the list of tools the agent's own model sees.
  let settingTools = false;
  try {
    const call = JSON.parse(body) as { method?: unknown; params?: { name?: unknown } };
    settingTools = call.method === "tools/call" && typeof call.params?.name === "string" && isSettingToolName(call.params.name);
  } catch {
    /* not JSON: the handler answers */
  }
  const replay = new Request(request.url, { method: "POST", headers: request.headers, body });
  return mcp.fetch(replay, {
    authInfo: { token: "", clientId: `agent:${caller.agent.id}`, scopes: [], extra: { caller, settingTools } },
  });
}

const methodNotAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
