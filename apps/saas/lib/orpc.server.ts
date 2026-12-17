import "server-only";

import { createRouterClient, type RouterClient } from "@orpc/server";
import { headers } from "next/headers";
import { router } from "./orpc.router";

declare global {
  var $client: RouterClient<typeof router> | undefined;
}

/**
 * Server-side oRPC client for SSR optimization.
 * Calls procedures directly without HTTP roundtrip.
 * Passes request headers for authentication.
 */
globalThis.$client = createRouterClient(router, {
  context: async () => ({
    headers: await headers(),
  }),
});
