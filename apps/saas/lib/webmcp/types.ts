import type { ModelContextTool, InputSchema } from "@mcp-b/webmcp-types";
import type { MemberRole, Permission } from "@/lib/permissions";

export type ToolExecution = { signal?: AbortSignal };
export type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};
export type WebMcpTool = Omit<
  ModelContextTool,
  "execute" | "annotations" | "inputSchema"
> & {
  inputSchema: InputSchema;
  annotations: {
    readOnlyHint: boolean;
    consequentialHint: boolean;
    untrustedContentHint: boolean;
  };
  execute(input: unknown, options?: ToolExecution): Promise<ToolResult>;
};
export type ToolContext = {
  memberRole: MemberRole;
  activeOrganizationId: string;
  router: { refresh(): void; push(path: string): void };
};
export type ConsoleTool = WebMcpTool & { permission: Permission };
