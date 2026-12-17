import { z } from "zod";
import { hasPermission, type Permission } from "@/lib/permissions";
import { consoleBaseUrl } from "@/lib/auth.cookies";
import type { AgentAccess, CatalogTool, ConfirmPreview, ToolCall, ToolClient, ToolSurface } from "./types";
import { consoleBrowserBase } from "@/lib/console-browser";

export const emptyInput = z.object({});

/** On the hosted MCP server as well as in the browser (`docs/plans/controlplane-mcp.md` §3.3). */
export const PUBLIC: readonly ToolSurface[] = ["webmcp", "public"];
/**
 * In the browser only. Every such tool is listed with its reason in `catalog.test.ts`
 * (`CONSOLE_ONLY`): a secret typed as input, a key that must stay in the person's browser.
 */
export const CONSOLE: readonly ToolSurface[] = ["webmcp"];

/** The input a tool that needs `confirm: true` adds to its own. */
export const confirmField = z
  .boolean()
  .optional()
  .describe("true to go ahead. Without it nothing changes: the tool answers with what it would do and what it costs, to tell the person first.");

/** Walks a result: dates as ISO strings, each object's entries through `entry` (drop one by returning undefined). */
function walk(value: unknown, entry: (key: string, item: unknown, visit: (item: unknown) => unknown) => [string, unknown] | undefined): unknown {
  const visit = (item: unknown): unknown => {
    if (item instanceof Date) return item.toISOString();
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === "object")
      return Object.fromEntries(Object.entries(item).flatMap(([key, value_]) => {
        const kept = entry(key, value_, visit);
        return kept ? [kept] : [];
      }));
    return item;
  };
  return visit(value);
}

/** Project only named fields, at every level. New server fields stay private by default. */
export function project(value: unknown, fields: string): unknown {
  const allowed = new Set(fields.split(" "));
  return walk(value, (key, item, visit) => (allowed.has(key) ? [key, visit(item)] : undefined));
}
export const changeFields =
  "id changeId commandId status kind vmId connectionId credentialId backupId resizeId size ok success tofu attemptsLeft expiresAt stuck";
export const changeResult = (value: unknown) => project(value, changeFields);

/**
 * Where the firewall sent a code (`telegram:Marco`), so the person knows where to look. A firewall
 * built from the test repo puts the code itself here (`dev:123456`), and so does a firewall that is
 * a container on this console's Docker (`container:123456`); those are cut to `dev` and `container`,
 * so no tool ever returns a code.
 */
export function safeSentVia(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  // A container firewall answers its code the same way (`container:123456`, lib/container-code.ts).
  if (value.startsWith("container:") || value === "container") return "container";
  return value.startsWith("dev:") || /\d{6}/.test(value) ? "dev" : value.slice(0, 120);
}

/** Every `sentVia` in a result, at any depth, through `safeSentVia`: for reads that carry a change's state. */
export function scrubCodes<T>(value: T): T {
  return walk(value, (key, item, visit) => [key, key === "sentVia" ? safeSentVia(item) : visit(item)]) as T;
}

export function forbidden(): never {
  throw Object.assign(new Error("Forbidden"), { code: "FORBIDDEN" });
}

export function catalogTool<S extends z.ZodType, R>(definition: {
  name: string;
  description: string;
  input: S;
  permission: Permission;
  readOnly?: boolean;
  consequential?: boolean;
  /** Required, so a new tool cannot miss the question of where it belongs (docs/plans/mcp-parity.md). */
  surfaces: readonly ToolSurface[];
  confirm?(client: ToolClient, input: z.output<S>, options: ToolCall): Promise<ConfirmPreview | null>;
  agent?: AgentAccess<S>;
  call(client: ToolClient, input: z.output<S>, options: ToolCall): Promise<R>;
  select?(result: R, input: z.output<S>): unknown;
}): CatalogTool<S, R> {
  const readOnly = definition.readOnly ?? false;
  return {
    ...definition,
    // `confirm` is the gate's, not the procedure's: `callTool` takes it off before the call.
    input: definition.confirm ? withConfirmField(definition.name, definition.input) : definition.input,
    readOnly,
    consequential: definition.consequential ?? !readOnly,
  };
}

/**
 * A console page for the person to open, for a step that needs their browser (a firewall page where
 * a password is typed, a sign-in). Never a signed link that opens the page by itself: a tool's answer
 * reaches the model provider, and such a link is a key to that page while it lives.
 */
export function consolePage(path: string, why: string): { openInBrowser: string; why: string } {
  return { openInBrowser: consoleUrl(path), why };
}

/** A console page's full address: the page's own origin in the browser, the configured one on the server. */
export function consoleUrl(path: string): string {
  const base = typeof window === "undefined" ? consoleBrowserBase(consoleBaseUrl() || process.env.NEXT_PUBLIC_APP_URL || "") : window.location.origin;
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** The answer of a tool that waits for `confirm: true`: nothing was changed. */
export function isPreview(output: unknown): boolean {
  return !!output && typeof output === "object" && (output as { confirmed?: unknown }).confirmed === false;
}

/** The tool's input with the gate's `confirm`: an object, or each branch of a discriminated union. */
function withConfirmField<S extends z.ZodType>(name: string, input: S): S {
  if (input instanceof z.ZodObject) return input.safeExtend({ confirm: confirmField }) as unknown as S;
  if (input instanceof z.ZodDiscriminatedUnion) {
    const def = input._zod.def as unknown as { discriminator: string; options: z.ZodObject[] };
    return z.discriminatedUnion(def.discriminator, def.options.map((o) => o.safeExtend({ confirm: confirmField })) as unknown as [z.ZodObject, ...z.ZodObject[]]) as unknown as S;
  }
  throw new Error(`${name}: a tool with confirm takes an object or a discriminated union of objects`);
}

/** A tool's input without the gate's `confirm`. */
function withoutConfirm<T>(input: T): T {
  if (!input || typeof input !== "object" || !("confirm" in input)) return input;
  const { confirm: _confirm, ...rest } = input as Record<string, unknown>;
  return rest as T;
}

/**
 * Runs a tool for an already-validated input: the role check, the call and the projection. The
 * procedure checks the role again; this one keeps a stale client from even trying.
 */
export async function callTool<S extends z.ZodType, R>(
  tool: CatalogTool<S, R>,
  client: ToolClient,
  input: z.output<S>,
  options: ToolCall,
): Promise<unknown> {
  if (!hasPermission(options.memberRole, tool.permission)) forbidden();
  const preview = tool.confirm && (input as { confirm?: unknown } | null)?.confirm !== true ? await tool.confirm(client, withoutConfirm(input), options) : null;
  if (preview) {
    return {
      confirmed: false,
      effect: preview.effect,
      cost: preview.cost ?? null,
      ...(preview.refused ? { refused: preview.refused } : {}),
      next: preview.refused
        ? "Nothing was changed. Tell the person why it would be refused."
        : "Nothing was changed yet. Tell the person what this does and costs; call again with confirm: true only after they say yes.",
    };
  }
  // Only the gate's own field is taken off: `kill_switch_engage` has a `confirm` of its own ("STOP").
  const result = await tool.call(client, tool.confirm ? withoutConfirm(input) : input, options);
  return tool.select ? tool.select(result, input) : changeResult(result);
}

/** The tools a role may call on a surface. */
export function toolsFor(
  tools: readonly CatalogTool[],
  surface: ToolSurface,
  memberRole: ToolCall["memberRole"],
): CatalogTool[] {
  return tools.filter(
    (tool) =>
      tool.surfaces.includes(surface) &&
      hasPermission(memberRole, tool.permission),
  );
}
