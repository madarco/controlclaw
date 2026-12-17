import { z } from "zod";

/**
 * A change an agent asks for over the agent MCP (docs/plans/controlplane-mcp.md §6.2). Client-safe:
 * the request card draws its diff from this, and the server validates and applies it.
 *
 * v1 has one family, egress rules scoped to the calling agent. What an agent may ask for is this
 * allowlist and nothing else; a new family is a new entry here, reviewed on its own.
 */

/** No `tunnel` (uninspected egress) and no residential exit: an agent may not ask for either. */
export const agentEgressEffectSchema = z.enum(["allow", "require_permission", "block"]);
export type AgentEgressEffect = z.infer<typeof agentEgressEffectSchema>;

const method = z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
/** Written by the agent, so possibly by whatever it read: capped, and shown as untrusted text. */
export const reasonSchema = z.string().trim().min(1).max(300);

export const requestEgressCreateSchema = z.object({
  host: z.string().trim().min(1).max(253).describe("The host, e.g. api.github.com or *.example.com"),
  method: method.optional().describe("Only this HTTP method; all methods when left out"),
  path: z.string().trim().max(512).optional().describe("Only paths matching this, e.g. /repos/*"),
  effect: agentEgressEffectSchema.describe("allow, require_permission (a person approves each request) or block"),
  reason: reasonSchema.describe("Why you need this, in one or two sentences. The owner reads it."),
});

export const requestEgressUpdateSchema = z.object({
  ruleId: z.string().min(1),
  host: z.string().trim().min(1).max(253).optional(),
  method: method.nullable().optional(),
  path: z.string().trim().max(512).nullable().optional(),
  effect: agentEgressEffectSchema.optional(),
  enabled: z.boolean().optional(),
  reason: reasonSchema,
});

export const requestEgressDeleteSchema = z.object({ ruleId: z.string().min(1), reason: reasonSchema });

/** The rule as it was when the agent asked, for the diff and the "changed since" check. */
export type EgressRuleSnapshot = {
  id: string;
  matchDomain: string;
  matchMethod: string | null;
  matchPath: string | null;
  matchPort: number | null;
  effect: string;
  enabled: boolean;
  updatedAt: string;
};

export type EgressRuleShape = {
  matchDomain: string;
  matchMethod: string | null;
  matchPath: string | null;
  matchPort: number | null;
  effect: string;
  enabled: boolean;
};

export type SettingsChangeProposal = {
  family: "egress_rule";
  action: "create" | "update" | "delete";
  /** The console tool that applies it, and its validated input. */
  tool: "egress_create_rule" | "egress_update_rule" | "egress_delete_rule";
  input: Record<string, unknown>;
  /** Before (update, delete) and after (create, update), for the card. */
  before: EgressRuleShape | null;
  after: EgressRuleShape | null;
  base: EgressRuleSnapshot | null;
  /** Gives the agent more access than it has now. */
  widening: boolean;
  agentName: string;
};

const PERMISSIVENESS: Record<string, number> = { block: 0, require_permission: 1, allow: 2, tunnel: 3 };

/**
 * Whether a rule change lets the agent reach more than before. A disabled rule is no rule: it
 * neither allows nor blocks. Removing a block or an ask is widening (traffic it held may now pass,
 * by another rule or the default); removing an allow is not. A rule pointed somewhere else is
 * widening, whatever it does: the old target loses its rule and the new one gains it. Unsure
 * counts as widening.
 */
export function isWidening(beforeRule: EgressRuleShape | null, afterRule: EgressRuleShape | null): boolean {
  const before = beforeRule?.enabled ? beforeRule : null;
  const after = afterRule?.enabled ? afterRule : null;
  if (!before && !after) return false;
  if (!before) return after!.effect !== "block";
  if (!after) return before.effect !== "allow";
  const moved =
    after.matchDomain !== before.matchDomain ||
    after.matchPath !== before.matchPath ||
    after.matchMethod !== before.matchMethod ||
    after.matchPort !== before.matchPort;
  if (moved) return true;
  return (PERMISSIVENESS[after.effect] ?? 3) > (PERMISSIVENESS[before.effect] ?? 3);
}

export const EFFECT_WORD: Record<string, string> = {
  allow: "Allow",
  require_permission: "Ask before",
  block: "Block",
  tunnel: "Pass through",
};

export function describeRule(r: EgressRuleShape): string {
  const target = `${r.matchDomain}${r.matchPort ? `:${r.matchPort}` : ""}${r.matchPath ?? ""}`;
  return `${EFFECT_WORD[r.effect] ?? r.effect} ${r.matchMethod ?? "any method"} ${target}${r.enabled ? "" : " (off)"}`;
}

/** The request card's title, written by us from the proposal. */
export function titleFor(p: Pick<SettingsChangeProposal, "action" | "before" | "after" | "agentName">): string {
  const rule = p.after ?? p.before;
  const text = rule ? describeRule(rule) : "a rule";
  const verb = p.action === "create" ? "Add rule" : p.action === "update" ? "Change rule" : "Remove rule";
  return `${verb} for ${p.agentName}: ${text}`.slice(0, 200);
}
