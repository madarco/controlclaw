import "server-only";
import { McpServer } from "@modelcontextprotocol/server";
import { signupRequestInput, signupRequestStatusInput } from "@/app/(auth)/lib/signup-request.schema";
import { createSignupRequest, signupRequestStatus } from "@/app/(auth)/lib/signup-request.server";

const text = (value: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  ...(isError ? { isError: true } : {}),
});

/**
 * The MCP server for people who have no ControlClaw account yet (`/api/mcp/signup`,
 * `docs/features/sign-up.md`). No sign-in, two tools: ask for a sign-up for a person, and check
 * whether they finished it. Once they have, the client connects to `/api/mcp` with OAuth as usual.
 */
export function buildSignupServer(headers: Headers): McpServer {
  const server = new McpServer(
    { name: "ControlClaw sign-up", version: "1.0.0" },
    {
      instructions:
        "Start a ControlClaw sign-up for a person who has no account. You never create the account yourself and never handle a password: " +
        "the person opens the link in their own browser and presses Create my account. Then connect to the ControlClaw MCP server with OAuth.",
    },
  );

  server.registerTool(
    "signup_request",
    {
      title: "Ask for a ControlClaw account for a person",
      description:
        "Emails the person a link to create their ControlClaw account and returns the same page's link and an id. Nothing is created until " +
        "they open it in a browser and press Create my account. Only ask for an address the person gave you, and only when they asked " +
        "for an account. Limited per network and per address.",
      inputSchema: signupRequestInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (input) => {
      const result = await createSignupRequest({ ...input, source: "agent", headers });
      return text(result, !result.ok);
    },
  );

  server.registerTool(
    "signup_request_status",
    {
      title: "Did the person finish signing up",
      description: "pending, completed or expired, for the id signup_request returned. Poll every few seconds at most.",
      inputSchema: signupRequestStatusInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      const status = await signupRequestStatus(input.id);
      return status ? text({ ok: true, ...status }) : text({ ok: false, error: "not_found" }, true);
    },
  );

  return server;
}
