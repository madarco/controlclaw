import type { BetterAuthPlugin } from "better-auth";

/**
 * `@better-auth/mcp` seeds its `oauth_resource` row from `init`, the moment the auth instance is
 * built. With no database reachable (the unit tests, which import the router and so `lib/auth`, or a
 * database blip at boot) that query fails and nothing catches it. The plugin already seeds again
 * lazily on the first OAuth request, so a database error here is logged and skipped; anything else
 * is rethrown. Skipping costs only the plugin's back-channel logout hooks for that instance, which
 * no MCP client we serve uses.
 */
export function tolerantInit<P extends BetterAuthPlugin>(plugin: P): P {
  const init = plugin.init;
  if (!init) return plugin;
  return {
    ...plugin,
    init: async (...args: Parameters<NonNullable<P["init"]>>) => {
      try {
        return await (init as (...a: unknown[]) => unknown)(...args);
      } catch (error) {
        const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
        if (!/Failed query|ECONNREFUSED|connect|database|relation .* does not exist/i.test(message)) throw error;
        console.error("[mcp] OAuth provider start-up skipped; it seeds on first use", (error as Error).message);
        return undefined;
      }
    },
  } as P;
}
