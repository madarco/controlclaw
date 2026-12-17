import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Set while an MCP tool runs (`lib/mcp/public-server.ts`), so code far below the tool can say the
 * change came through MCP without every procedure taking a parameter: the decision log adds
 * `via: "mcp"` and the app's name, and a firewall command carries `requestedVia` so the firewall can
 * say so in the code message (docs/plans/controlplane-mcp.md §4.3).
 */
export type McpVia = { client: string | null; principal: string };

const storage = new AsyncLocalStorage<McpVia>();

export function runAsMcp<T>(via: McpVia, fn: () => Promise<T>): Promise<T> {
  return storage.run(via, fn);
}

export function currentMcpVia(): McpVia | null {
  return storage.getStore() ?? null;
}
