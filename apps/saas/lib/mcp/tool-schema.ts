import { fromJsonSchema } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The SDK would check arguments against the JSON schema itself and answer with its own message,
 * which can repeat what the caller sent. The tool's Zod schema checks them instead, and its errors
 * never carry values (`lib/tools/errors.ts`), so the SDK is handed a validator that accepts all.
 */
const passThrough: Parameters<typeof fromJsonSchema>[1] = {
  getValidator: <T,>() => (input: unknown) => ({ valid: true as const, data: input as T, errorMessage: undefined }),
} as NonNullable<Parameters<typeof fromJsonSchema>[1]>;

/** MCP wants an object at the top of every input schema; a union of objects says so too. */
export function mcpInputSchema(input: z.ZodType) {
  const schema = z.toJSONSchema(input, { io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  return fromJsonSchema({ ...schema, type: "object" } as Parameters<typeof fromJsonSchema>[0], passThrough);
}
