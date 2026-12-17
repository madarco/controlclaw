import { webTools } from "@/lib/webmcp/tool-helpers";
import type { ToolContext } from "@/lib/webmcp/types";
import { tools as shared } from "./integrations.tools";

export const tools = (ctx: ToolContext) => webTools(ctx, shared);
