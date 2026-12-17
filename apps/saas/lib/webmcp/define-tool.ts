import { z } from "zod";
import type { InputSchema } from "@mcp-b/webmcp-types";
import type { ToolExecution, ToolResult, WebMcpTool } from "./types";
import { invalidInput, toolError } from "@/lib/tools/errors";

export const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const result = (value: unknown, isError = false): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value ?? { ok: true }) }],
  ...(isError ? { isError } : {}),
});

export function defineTool<S extends z.ZodType>(definition: {
  name: string;
  title: string;
  description: string;
  input: S;
  annotations?: Partial<WebMcpTool["annotations"]>;
  run(input: z.output<S>, options: ToolExecution): Promise<unknown> | unknown;
}): WebMcpTool {
  if (!TOOL_NAME.test(definition.name))
    throw new Error("Invalid WebMCP tool name");
  // Input mode represents transforms by the values the caller supplies, not their output.
  const schema = z.toJSONSchema(definition.input, { io: "input" });
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    inputSchema: { ...schema, type: "object" } as InputSchema,
    annotations: {
      readOnlyHint: false,
      consequentialHint: false,
      untrustedContentHint: true,
      ...definition.annotations,
    },
    async execute(input, options = {}) {
      try {
        options.signal?.throwIfAborted();
        const parsed = definition.input.safeParse(input);
        if (!parsed.success) {
          // Do not serialize ZodError: issues can contain supplied secrets and arbitrary object keys.
          return result(
            invalidInput(parsed.error.issues),
            true,
          );
        }
        return result(await definition.run(parsed.data, options));
      } catch (error) {
        return result(toolError(error, options.signal?.aborted), true);
      }
    },
  };
}
