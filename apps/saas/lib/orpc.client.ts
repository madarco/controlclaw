"use client";

import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import type { router } from "./orpc.router";

/** Per-call context. `tool`: the call is made by a WebMCP tool, not by a person's click (`viaTool`, `lib/orpc.ts`). */
type ClientContext = { tool?: boolean };

const link = new RPCLink<ClientContext>({
  url: typeof window !== "undefined" ? `${window.location.origin}/api/rpc` : "/api/rpc",
  headers: ({ context }) => (context?.tool ? { "x-cc-tool": "1" } : {}),
});

/**
 * Client-side oRPC client for browser usage.
 * Makes HTTP requests to /api/rpc endpoint.
 * For SSR, use the server client from orpc.server.ts instead.
 */
export const orpc: RouterClient<typeof router, ClientContext> = createORPCClient(link);
