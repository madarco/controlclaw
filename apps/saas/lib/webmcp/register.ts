import type { ModelContext } from "@mcp-b/webmcp-types";
import type { WebMcpTool } from "./types";

type Registrations = { tail: Promise<void>; owners: Map<string, AbortSignal> };
const registrations = new WeakMap<ModelContext, Registrations>();

/** Native removal on abort is asynchronous, so replacement mounts wait for their own old names. */
export async function registerTools(
  tools: WebMcpTool[],
  signal: AbortSignal,
): Promise<void> {
  if (typeof document === "undefined" || signal.aborted) return;
  const context = document.modelContext ?? navigator.modelContext;
  if (!context) return;
  let state = registrations.get(context);
  if (!state) {
    state = { tail: Promise.resolve(), owners: new Map() };
    registrations.set(context, state);
  }
  const owned = state;
  const pending = owned.tail
    .catch(() => {})
    .then(async () => {
      if (signal.aborted) return;
      const replacing = tools
        .filter((tool) => owned.owners.get(tool.name)?.aborted)
        .map((tool) => tool.name);
      if (replacing.length) {
        const deadline = Date.now() + 2000;
        while (!signal.aborted) {
          const live = await context.getTools();
          if (!live.some((tool) => replacing.includes(tool.name))) break;
          if (Date.now() >= deadline)
            throw new Error("Previous WebMCP registrations did not clear");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      if (signal.aborted) return;
      await Promise.all(
        tools.map((tool) => {
          owned.owners.set(tool.name, signal);
          return context.registerTool(
            {
              ...tool,
              execute: (input, options?: { signal?: AbortSignal }) =>
                tool.execute(input, {
                  signal: options?.signal
                    ? AbortSignal.any([signal, options.signal])
                    : signal,
                }),
            },
            { signal },
          );
        }),
      );
    });
  owned.tail = pending;
  return pending;
}
