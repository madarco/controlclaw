import { consoleBaseUrl } from "@/lib/auth.cookies";
export { SCOPE_READ, SCOPE_WRITE, MCP_SCOPES } from "./scopes";

/** The public MCP endpoint (`docs/plans/controlplane-mcp.md` §1). */
export const MCP_PATH = "/api/mcp";

/** The access token claim that carries the organization the person picked at consent. */
export const ORG_CLAIM = "org_id";

/**
 * The resource URL, which is also the URL a person types into their MCP client. Claude requires the
 * protected resource metadata to name it exactly. A plain checkout has no base URL; loopback http is
 * the only non-https value the plugin accepts.
 */
export function mcpResource(): string {
  return `${consoleBaseUrl() || "http://localhost:3000"}${MCP_PATH}`;
}

/** Ten minutes; every call also checks the consent still exists, so revoking is immediate (D12). */
export const ACCESS_TOKEN_TTL_SECONDS = 10 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
