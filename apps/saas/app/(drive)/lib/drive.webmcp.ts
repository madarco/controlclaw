import { webTools } from "@/lib/webmcp/tool-helpers";
import type { ToolContext } from "@/lib/webmcp/types";
import { tools as shared } from "./drive.tools";

export const tools = (ctx: ToolContext) => webTools(ctx, shared);
