import type { ToolContext } from "@/lib/webmcp/types";

/** No browser billing tools in a build without `app/(payments)`. */
export function billingWebTools(_ctx: ToolContext): never[] {
  return [];
}
