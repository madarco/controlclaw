import type { z } from "zod";
import type { RouterClient } from "@orpc/server";
import type { router } from "@/lib/orpc.router";
import type { MemberRole, Permission } from "@/lib/permissions";

/** The oRPC router client. The browser passes `orpc`; the MCP server passes a server-side client. */
export type ToolClient = RouterClient<typeof router, { tool?: boolean }>;

/**
 * Where a tool is offered. `webmcp` is the browser console; `public` is the hosted MCP server
 * (`docs/plans/controlplane-mcp.md` §3.3). Every tool is on `webmcp`.
 */
export type ToolSurface = "webmcp" | "public";

/** What a tool's `call` gets besides its input. `signal` is passed on to oRPC. */
export type ToolCall = {
  signal?: AbortSignal;
  memberRole: MemberRole;
  organizationId: string;
  /** Passed on to oRPC: the browser's client turns `tool` into the header the server reads (`viaTool`, `lib/orpc.ts`). */
  context?: { tool?: boolean };
};

/**
 * A console tool as data: name, schema, permission and the procedure it calls. No browser
 * globals, so it can be imported on the server.
 */
export type CatalogTool<S extends z.ZodType = z.ZodType, R = unknown> = {
  name: string;
  description: string;
  input: S;
  permission: Permission;
  readOnly: boolean;
  consequential: boolean;
  surfaces: readonly ToolSurface[];
  /**
   * The tool costs money or loses something (docs/plans/mcp-parity.md). Its input takes
   * `confirm: true`; without it `callTool` returns this preview and changes nothing. Null: this
   * input needs no confirmation (lowering a setting), so the call goes ahead.
   */
  confirm?: (client: ToolClient, input: z.output<S>, options: ToolCall) => Promise<ConfirmPreview | null>;
  /** How an agent reaches this tool over its own MCP, if at all (docs/plans/mcp-parity.md). */
  agent?: AgentAccess<S>;
  call(client: ToolClient, input: z.output<S>, options: ToolCall): Promise<R>;
  /** Projects the result. Without it, `changeResult` keeps only the change fields. */
  select?(result: R, input: z.output<S>): unknown;
};

/** What a tool that needs `confirm: true` says before it acts: what happens, and what it costs. */
export type ConfirmPreview = {
  /** One or two plain sentences: what the call does and what is lost or changed. */
  effect: string;
  /** What it adds to the bill, in words, or null when it adds nothing. */
  cost?: string | null;
  /** Set when the call would be refused anyway (a plan limit): the reason, in words. */
  refused?: string | null;
};

/**
 * An agent's way to a console tool (docs/plans/mcp-parity.md, "Agent MCP: requests and direct
 * writes"). `self` is what it may do to itself, `peer` to another agent of its organization:
 *
 *   - `direct`: done at once, only on itself and only when it narrows or is harmless. A call that
 *     `narrowing` says widens becomes a request instead.
 *   - `request`: a card a person approves on Permission requests; approving runs the tool as them.
 *
 * Absent: the agent does not get the tool.
 */
export type AgentAccess<S extends z.ZodType = z.ZodType> = {
  /** The input field that names the agent. The agent never fills it: it is itself, or `agentId`. */
  target: string;
  /**
   * The target field is an email rule entry (`{ value, mailbox }`) scoped to one of the agent's own
   * mailboxes, never every mailbox or another agent's: the agent gives the address and, if it has
   * more than one mailbox, which.
   */
  mailbox?: true;
  self?: "direct" | "request";
  peer?: "request";
  /** What the tool does, as the agent's tool description says it: "Stop an agent's OpenClaw". */
  what: string;
  /** Values the agent does not choose (the kill switch's typed "STOP"). */
  fixed?: Record<string, unknown>;
  /** Fields only a person may fill: the agent's tool does not offer them, and a request never carries them. */
  personOnly?: readonly string[];
  /** For `self: "direct"`: whether this input only narrows. False files a request instead. */
  narrowing?: (input: z.output<S>) => boolean;
  /** The card's title, e.g. "Stop Ops Runner". */
  title: (input: z.output<S>, target: string) => string;
  /** The `change_confirm` area of the change the tool starts, when it may wait for a code. */
  codeArea?: string;
};
