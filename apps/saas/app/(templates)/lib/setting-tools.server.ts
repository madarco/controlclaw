import "server-only";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import { db } from "@/lib/db";
import { egressRule } from "@/lib/db/schema/mitm";
import { securityRule } from "@/lib/db/schema/permissions";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { vm } from "@/lib/db/schema/vm";
import { agentMailboxRef, mailboxMode, OUTBOUND_RANK, readEmailRulesForOrg, type OutboundModeName } from "@/app/(email)/lib/email-rules.server";

/** How much an agent may do with its ControlClaw tools: off, read, or whatever the organization allows. */
const TOOLS_RANK = { off: 0, read: 1, follow: 2 } as const;
import { catalog } from "@/lib/tools/catalog";
import type { CatalogTool } from "@/lib/tools/types";
import { SETTING_TOOLS, type SettingTool } from "./apply-grant.schema";

/**
 * The console tools a template's `controlclaw.setting` step can name, and for each one how to tell
 * whether it already holds for an agent. A catalog write is an action ("create a rule"), and no
 * read tool answers in its input shape, so each supported tool has its own check here.
 *
 * Every one of them is a setting of a single agent, and the agent is never taken from the template:
 * `vmId` is set here to the agent the firewall says is calling.
 */

export class SettingStepError extends Error {
  constructor(
    public readonly code: "BAD_REQUEST" | "UNSUPPORTED" | "NO_GRANT" | "FORBIDDEN" | "READ_OFF" | "FAILED" | "OUTDATED",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export type SettingAgent = { id: string; name: string; organizationId: string };

export function isSettingTool(tool: string): tool is SettingTool {
  return (SETTING_TOOLS as readonly string[]).includes(tool);
}

/** The same values always give the same hash, whatever order their keys are written in. */
export function valuesHash(values: unknown): string {
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]))
        : value;
  return createHash("sha256").update(JSON.stringify(sorted(values))).digest("hex");
}

/**
 * The values a step may give. Only ones the console stores as they are written, so "does it hold"
 * can compare them and a step that was applied always holds afterwards. A rule made from a template
 * is on, goes out through the firewall and is not reviewed by AI; the rest is the console's.
 */
const VALUES: Record<SettingTool, readonly string[]> = {
  egress_create_rule: ["name", "matchDomain", "matchPath", "matchMethod", "effect", "priority"],
  security_create_rule: ["name", "description", "kinds", "titleLike", "titleMatch", "effect", "priority"],
  agent_tools_set_mode: ["mode"],
  email_set_agent_outbound: ["mode"],
};

type Prepared = { tool: CatalogTool; input: Record<string, unknown>; named: string[] };

/**
 * A step's values as the tool's own input: the agent set to the caller, a name when the step gives
 * none, and the tool's schema applied. A mistake is reported with the field.
 */
export function prepareSetting(agent: SettingAgent, toolName: string, values: Record<string, unknown>, label: string): Prepared {
  if (!isSettingTool(toolName))
    throw new SettingStepError("UNSUPPORTED", `"${toolName}" cannot be used in a template yet. The tools that can are: ${SETTING_TOOLS.join(", ")}`);
  const tool = catalog.find((t) => t.name === toolName);
  if (!tool) throw new SettingStepError("UNSUPPORTED", `"${toolName}" is not a ControlClaw tool`);
  if ("vmId" in values) throw new SettingStepError("BAD_REQUEST", `"vmId" cannot be set in a template. The setting always applies to the agent itself`);
  const unknown = Object.keys(values).filter((key) => !VALUES[toolName].includes(key));
  if (unknown.length) throw new SettingStepError("BAD_REQUEST", `"${unknown[0]}" cannot be set in a template. The values that can are: ${VALUES[toolName].join(", ")}`);
  if (toolName === "agent_tools_set_mode" && values.mode === "follow") throw new SettingStepError("BAD_REQUEST", `"mode": a template can set read or off. "follow" would give the agent back whatever the organization allows`);
  if (toolName === "egress_create_rule" && values.effect === "tunnel") throw new SettingStepError("BAD_REQUEST", `"effect": a tunnel rule cannot be made from a template`);
  const parsed = tool.input.safeParse({ name: label.slice(0, 120), ...values, vmId: agent.id });
  if (!parsed.success) {
    const issue = parsed.error.issues[0] as z.core.$ZodIssue;
    const field = issue.path.join(".") || "values";
    throw new SettingStepError("BAD_REQUEST", issue.code === "unrecognized_keys" ? `unknown value "${issue.keys.join(", ")}"` : `"${field}": ${issue.message}`);
  }
  return { tool, input: parsed.data as Record<string, unknown>, named: Object.keys(values) };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sameSet = (a: unknown, b: unknown) => same([...((a as string[] | null) ?? [])].sort(), [...((b as string[] | null) ?? [])].sort());

/**
 * Whether the step already holds for the agent: a rule of the agent's own that matches what the
 * step says. What identifies the rule is always compared; the rest only where the step names it.
 * The rule's name is not compared: a person may have renamed it.
 */
export async function settingHolds(
  agent: SettingAgent,
  prepared: Prepared,
  /** `fresh`: ask the firewall now and wait for it. A page that only shows a state passes false: it uses what the firewall last said and never waits. */
  options: { fresh?: boolean } = { fresh: true },
): Promise<{ holds: boolean; message: string; nothingYet?: boolean }> {
  const { input, named } = prepared;
  const also = (row: Record<string, unknown>, fields: string[]) => fields.filter((f) => named.includes(f)).every((f) => same(row[f], input[f]));
  if (prepared.tool.name === "egress_create_rule") {
    const rows = await db
      .select()
      .from(egressRule)
      .where(and(eq(egressRule.organizationId, agent.organizationId), eq(egressRule.vmId, agent.id), eq(egressRule.matchDomain, String(input.matchDomain))))
      .limit(100);
    // A rule that is narrower than the step (one port, a residential exit, switched off) is not it.
    const found = rows.some(
      (r) =>
        r.effect === input.effect &&
        r.enabled &&
        r.exit === "firewall" &&
        r.matchPort === null &&
        same(r.matchPath, input.matchPath) &&
        same(r.matchMethod, input.matchMethod) &&
        also(r, ["priority"]),
    );
    const what = `${input.effect} rule for ${input.matchDomain}`;
    return found ? { holds: true, message: `${agent.name} has the ${what}` } : { holds: false, message: `${agent.name} has no ${what}` };
  }
  if (prepared.tool.name === "agent_tools_set_mode") {
    const [row] = await db.select({ override: vm.agentMcp }).from(vm).where(and(eq(vm.id, agent.id), eq(vm.organizationId, agent.organizationId))).limit(1);
    const has = (row?.override ?? "follow") as keyof typeof TOOLS_RANK;
    const words = { follow: "follows the organization", read: "is read only", off: "is off" } as const;
    // At least as narrow as the step asks: an agent someone turned off is not opened to "read".
    return TOOLS_RANK[has] <= TOOLS_RANK[input.mode as keyof typeof TOOLS_RANK]
      ? { holds: true, message: `Edit ControlClaw settings ${words[has]} for ${agent.name}` }
      : { holds: false, message: `Edit ControlClaw settings ${words[has]} for ${agent.name}, wanted ${String(input.mode)}` };
  }
  if (prepared.tool.name === "email_set_agent_outbound") {
    const mailbox = await agentMailboxRef(agent.organizationId, agent.id);
    // Nothing to set yet. The server makes the change itself when the agent gets a mailbox
    // (template-mailbox.server.ts), so this is neither done nor a failure.
    if (!mailbox) return { holds: false, nothingYet: true, message: `${agent.name} has no mailbox yet` };
    const rules = await readEmailRulesForOrg(agent.organizationId, options);
    if (!rules) throw new SettingStepError("FAILED", options.fresh ? "the firewall did not answer, so the email rules could not be read" : "the email rules are being read from the firewall");
    const has = mailboxMode(rules, mailbox);
    // At least as strict as the step asks: an organization on "listed" already satisfies "ask".
    return OUTBOUND_RANK[has] <= OUTBOUND_RANK[input.mode as OutboundModeName]
      ? { holds: true, message: `${agent.name}'s mailbox sends in ${has} mode` }
      : { holds: false, message: `${agent.name}'s mailbox sends in ${has} mode, wanted ${String(input.mode)}` };
  }
  const what = `${input.effect} security rule${(input.kinds as string[]).length ? ` for ${(input.kinds as string[]).join(", ")}` : ""}`;
  // A firewall that keeps the Auto approve rules: `security_rule` is the console's copy of its list
  // (`mirrorAutoApproveRules`), read here, not a cache of this server's that may be empty. Its order
  // is the firewall's, so a step's priority is not compared.
  const onFirewall = await firewallKeepsAutoApprove(agent.organizationId);
  const rows = await db
    .select()
    .from(securityRule)
    .where(and(eq(securityRule.organizationId, agent.organizationId), eq(securityRule.vmId, agent.id), eq(securityRule.effect, String(input.effect))))
    .limit(200);
  const found = rows.some(
    (r) =>
      r.enabled &&
      sameSet(r.kinds, input.kinds) &&
      same(r.titleLike, input.titleLike) &&
      (!input.titleLike || r.titleMatch === input.titleMatch) &&
      also(r, onFirewall ? ["description"] : ["priority", "description"]),
  );
  return found ? { holds: true, message: `${agent.name} has the ${what}` } : { holds: false, message: `${agent.name} has no ${what}` };
}

/**
 * Tools whose console procedure reads the current state itself and answers whether it changed
 * anything. Their state is on the firewall, a round trip away, so `setting_apply` does not read it
 * a second and a third time around the call.
 */
export function checksForItself(tool: string): boolean {
  return tool === "email_set_agent_outbound";
}

/** Whether a write would have nothing to act on (the agent has no mailbox): not a write to use up. */
export async function nothingToSet(agent: SettingAgent, prepared: { tool: CatalogTool }): Promise<boolean> {
  return prepared.tool.name === "email_set_agent_outbound" && !(await agentMailboxRef(agent.organizationId, agent.id));
}
