import type { z } from "zod";
import { orpc } from "@/lib/orpc.client";
import type { Permission } from "@/lib/permissions";
import { CONSOLE, callTool, catalogTool } from "@/lib/tools/catalog-tool";
import type { CatalogTool } from "@/lib/tools/types";
import { defineTool } from "./define-tool";
import type { ConsoleTool, ToolContext, ToolExecution } from "./types";

export {
  emptyInput,
  project,
  changeFields,
  changeResult,
} from "@/lib/tools/catalog-tool";

/**
 * A shared catalog tool, registered in the browser: it calls the browser oRPC client, refreshes
 * server data after a write, and may do something browser-only with the projected result
 * (`after`, e.g. opening an OAuth page).
 */
export function webTool<S extends z.ZodType, R>(
  ctx: ToolContext,
  tool: CatalogTool<S, R>,
  after?: (
    output: unknown,
    input: z.output<S>,
    options: ToolExecution,
  ) => unknown,
): ConsoleTool {
  return Object.assign(
    defineTool({
      name: tool.name,
      title: tool.name.replaceAll("_", " "),
      description: tool.description,
      input: tool.input,
      annotations: {
        readOnlyHint: tool.readOnly,
        consequentialHint: tool.consequential,
      },
      async run(input, options) {
        const output = await callTool(tool, orpc, input, {
          signal: options.signal,
          memberRole: ctx.memberRole,
          organizationId: ctx.activeOrganizationId,
          context: { tool: true },
        });
        if (!tool.readOnly && !options.signal?.aborted) ctx.router.refresh();
        return after ? after(output, input, options) : output;
      },
    }),
    { permission: tool.permission },
  );
}

export const webTools = (ctx: ToolContext, tools: readonly CatalogTool[]) =>
  tools.map((tool) => webTool(ctx, tool));

/**
 * A browser-only tool: its `run` may use the window, the router or the browser auth client, so it
 * can never run on the MCP server and is always console-only. Anything that needs no browser is a
 * catalog tool (`lib/tools/catalog.ts`), where the parity test asks where it belongs.
 */
export function rpcTool<S extends z.ZodType, R>(
  ctx: ToolContext,
  definition: {
    name: string;
    description: string;
    input: S;
    permission: Permission;
    readOnly?: boolean;
    consequential?: boolean;
    run(input: z.output<S>, options: ToolExecution): Promise<R>;
    select?(result: R): unknown;
  },
): ConsoleTool {
  const { run, ...rest } = definition;
  return webTool(
    ctx,
    catalogTool({
      ...rest,
      surfaces: CONSOLE,
      call: (_client, input, options) => run(input, { signal: options.signal }),
    }),
  );
}

/** Only HTTPS OAuth/payment URLs, or a same-origin relative onboarding path, may navigate. */
export function navigateExternal(
  url: string,
  signal?: AbortSignal,
): { url: string } {
  const parsed = new URL(url, window.location.origin);
  if (parsed.protocol !== "https:" && parsed.origin !== window.location.origin)
    throw new Error("Invalid redirect");
  if (parsed.username || parsed.password) throw new Error("Invalid redirect");
  signal?.throwIfAborted();
  window.location.assign(parsed.href);
  return { url: parsed.href };
}
