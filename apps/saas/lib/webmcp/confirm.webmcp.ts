import { tools as shared } from "@/lib/tools/confirm.tools";
import type { CatalogTool } from "@/lib/tools/types";
import { navigateExternal, webTool } from "./tool-helpers";
import type { ToolContext } from "./types";

/** In the browser, `change_status` opens the provider's authorization page it returns. */
export const tools = (ctx: ToolContext) =>
  (shared as readonly CatalogTool[]).map((tool) =>
    tool.name === "change_status"
      ? webTool(ctx, tool, (output, _input, options) => {
          const { authorizationUrl, ...rest } = output as {
            authorizationUrl?: string;
          };
          return authorizationUrl
            ? { ...rest, ...navigateExternal(authorizationUrl, options.signal) }
            : rest;
        })
      : webTool(ctx, tool),
  );
