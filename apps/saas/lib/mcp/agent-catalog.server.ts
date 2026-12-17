import "server-only";
import { createHash } from "node:crypto";
import { createRouterClient, ORPCError } from "@orpc/server";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { member, team, teamMember } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { connectorConnection } from "@/lib/db/schema/connectors";
import { mcpServer } from "@/lib/db/schema/mcp-servers";
import { channelConnection } from "@/lib/db/schema/channels";
import { hostOf } from "@/app/(integrations)/lib/mcp-host";
import { driveFolder } from "@/lib/db/schema/drive";
import { agentMeetings } from "@/lib/db/schema/meetings";
import { DEFAULT_MEETING_POLICY } from "@controlclaw/meetings";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import type { CatalogTool, ToolClient } from "@/lib/tools/types";
import { agentWritten } from "@/app/(mcp)/lib/agent-asks";
import { isCatalogAsk, type CatalogAskProposal } from "@/app/(mcp)/lib/catalog-asks";
import { reasonSchema } from "@/app/(mcp)/lib/settings-change";
import { readAppRulesOf } from "@/app/(security)/lib/app-rules.server";
import { describeMatch, type AppRule } from "@/app/(security)/lib/app-rules.schema";
import { serviceName } from "@/app/(integrations)/lib/connector-catalog";
import { AI_CATEGORY_LABEL, type AiFindingCategory } from "@/app/(mitm)/lib/egress-ai.schema";
import { runAsMcp } from "./call-context";
import { agentMailboxes } from "./agent-reads.server";
import { AgentRequestError, fileAgentRequest, fileSettingsChange, settleAgentRequest, type AgentRef } from "./agent-requests.server";
import type { SettingsChangeProposal } from "@/app/(mcp)/lib/settings-change";

/**
 * Console tools an agent reaches over its own MCP (docs/plans/mcp-parity.md, "Agent MCP"). A
 * catalog tool with an `agent` field gives the agent up to two tools:
 *
 *   - its own name (`agents_stop`), for a `self: "direct"` tool: done at once, on itself only;
 *   - `request_<name>` (`request_agents_resize`): a card a person approves, which then runs the
 *     tool as that person.
 *
 * A direct change runs with the role of the person who turned "Agents can edit ControlClaw settings"
 * on to "read and ask" (since direct changes exist), as a template's setting steps run as the person who confirmed them; the
 * decision log says the agent did it. When there is no such person any more, or the change widens,
 * it becomes a card instead. The agent never handles a confirmation code: a change that waits for one
 * waits for the person on the card.
 */

type Row = typeof permissionRequest.$inferSelect;
export type AgentToolDef = { name: string; description: string; input: z.ZodType; readOnly: boolean; run: (input: never) => Promise<unknown> };

const agentIdField = z.string().min(1).describe("Another agent of your organization, from agents_list; yourself when left out");
const agentIdRequired = z.string().min(1).describe("The agent, from agents_list");

/** The tools of the catalog an agent may reach. */
export function agentCatalog(tools: readonly CatalogTool[] = catalog): CatalogTool[] {
  return tools.filter((tool) => tool.agent);
}

/** The fields the agent fills: the tool's own, without the target, the fixed values and `confirm`. */
function ownFields(tool: CatalogTool): Record<string, z.ZodType> {
  const access = tool.agent!;
  if (!(tool.input instanceof z.ZodObject)) throw new Error(`${tool.name}: an agent tool takes an object`);
  const hidden = new Set([access.target, "confirm", ...Object.keys(access.fixed ?? {}), ...(access.personOnly ?? [])]);
  const own = Object.fromEntries(Object.entries((tool.input as z.ZodObject).shape).filter(([key]) => !hidden.has(key))) as Record<string, z.ZodType>;
  if (!access.mailbox) return own;
  return {
    ...own,
    value: z.string().trim().min(3).max(254).describe("An address (bob@example.com) or a whole domain (@example.com)"),
    mailbox: z.string().min(1).max(300).optional().describe("Which of your mailboxes (email_rules lists them); your only one when left out"),
  };
}

export function directInput(tool: CatalogTool) {
  return z.object({ ...ownFields(tool), reason: reasonSchema.optional().describe("Why, in one or two sentences. Used if this has to be asked for instead.") });
}

export function requestInput(tool: CatalogTool) {
  const access = tool.agent!;
  // A change it makes on itself directly is not also asked for on itself.
  const self = access.self === "request";
  return z.object({
    ...ownFields(tool),
    ...(access.peer ? { agentId: self ? agentIdField.optional() : agentIdRequired } : {}),
    reason: reasonSchema.describe("Why you need this, in one or two sentences. The owner reads it."),
  });
}

type Target = { id: string; name: string; self: boolean };

async function targetOf(agent: AgentRef, agentId: string | undefined): Promise<Target> {
  if (!agentId || agentId === agent.id) return { id: agent.id, name: agent.name, self: true };
  const [row] = await db
    .select({ id: vm.id, name: vm.name, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, agentId), eq(vm.organizationId, agent.organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")))
    .limit(1);
  if (!row) throw new AgentRequestError("NOT_FOUND", "No agent with that id in your organization. See agents_list.");
  return { id: row.id, name: (row.metadata as { displayName?: string } | null)?.displayName ?? row.name, self: false };
}

/** The tool's full input: the agent's fields, the target and the fixed values, checked by the tool's own schema. */
async function fullInput(agent: AgentRef, tool: CatalogTool, given: Record<string, unknown>, target: Target): Promise<Record<string, unknown>> {
  const { agentId: _agentId, reason: _reason, ...fields } = given;
  // The caller is an agent: what only a person may fill never goes in, whatever it sent.
  if ((tool.agent!.personOnly ?? []).some((key) => fields[key] !== undefined))
    throw new AgentRequestError("BAD_REQUEST", `Only a person can fill ${tool.agent!.personOnly!.join(" or ")}. Ask without it.`);
  let targetValue: unknown = target.id;
  if (tool.agent!.mailbox) {
    // One of its own mailboxes, always: an entry for every mailbox, or for another agent's, is not the agent's to ask for.
    const { value, mailbox, ...rest } = fields as { value?: string; mailbox?: string };
    const mine = (await agentMailboxes(agent)).map((m) => m.ref);
    const chosen = mailbox ?? (mine.length === 1 ? mine[0] : undefined);
    if (!chosen) throw new AgentRequestError("BAD_REQUEST", mine.length ? "Say which of your mailboxes (see email_rules)." : "You have no mailbox, so there are no email rules of yours to change.");
    if (!mine.includes(chosen)) throw new AgentRequestError("BAD_REQUEST", "That is not one of your mailboxes. See email_rules.");
    targetValue = { value, mailbox: chosen };
    for (const key of ["value", "mailbox"]) delete (fields as Record<string, unknown>)[key];
    void rest;
  }
  const parsed = tool.input.safeParse({ ...fields, [tool.agent!.target]: targetValue, ...(tool.agent!.fixed ?? {}) });
  if (!parsed.success) throw new AgentRequestError("BAD_REQUEST", "The console would not take that input.");
  return parsed.data as Record<string, unknown>;
}

/**
 * What a request needs filled in when the agent asks, so approving it sends exactly what the card
 * showed. Server-side, by tool. Meeting instructions asked for alone: the settings that stand are
 * recorded with them, and the ask is refused while a settings change of the owner's is waiting,
 * so an approval never sends settings nobody saw.
 */
const PREPARE: Record<string, (agent: AgentRef, input: Record<string, unknown>) => Promise<Record<string, unknown>>> = {
  ai_finding_doctor: (agent, input) => freezeDoctorChoice(agent, input),
  meetings_save: async (agent, input) => {
    if (input.policy) return input;
    const [row] = await db
      .select({ desired: agentMeetings.desired, applied: agentMeetings.applied })
      .from(agentMeetings)
      .where(and(eq(agentMeetings.vmId, String(input.vmId)), eq(agentMeetings.organizationId, agent.organizationId)))
      .limit(1);
    const standing = row?.applied ?? DEFAULT_MEETING_POLICY;
    if (row && JSON.stringify(row.desired) !== JSON.stringify(standing))
      throw new AgentRequestError("CONFLICT", "A change to your meetings settings is waiting for your owner's code. Ask for new instructions once it is applied.");
    return { ...input, policy: standing };
  },
  // The server's name goes on the card's title; the id alone says nothing to the person approving.
  mcp_servers_assign: async (agent, input) => {
    const [row] = await db
      .select({ name: mcpServer.name })
      .from(mcpServer)
      .where(and(eq(mcpServer.id, String(input.serverId)), eq(mcpServer.organizationId, agent.organizationId), ne(mcpServer.state, "removed")))
      .limit(1);
    if (!row) throw new AgentRequestError("NOT_FOUND", "No MCP server with that id in your organization. See agent_settings (organizationMcpServers).");
    return { ...input, serverName: row.name };
  },
};

/**
 * What an id in a tool's input names, read now so the card shows names, not ids. Server-side, by
 * tool: the catalog tools themselves are browser-safe and cannot read the database.
 */
const emailDetails = (change: string) => async (_organizationId: string, input: Record<string, unknown>): Promise<Array<[string, string]>> => {
  const entry = input.entry as { value: string; mailbox: string | null };
  return [
    ["Mailbox", entry.mailbox ?? "every mailbox"],
    ["Address", entry.value],
    ["Change", change],
  ];
};

/** A webhook an agent asks for, in plain words: who signs its deliveries, and where they go on the agent. */
const webhookDetails = async (_organizationId: string, input: Record<string, unknown>): Promise<Array<[string, string]>> => {
  const checks = (input.checks as Array<{ kind: string; issuer?: string; audience?: string; subjectEmail?: string }>) ?? [];
  return [
    ["Name", String(input.name)],
    ...checks.map((c): [string, string] => ["Checked by", c.kind === "oidc" ? `an identity token from ${c.issuer}, for ${c.audience}${c.subjectEmail ? `, signed as ${c.subjectEmail}` : ""}` : c.kind]),
    ["Delivered to", `port ${String(input.targetPort)}, path ${String(input.targetPath)} on the agent`],
    ["Limits", `${String(input.perMinute)} a minute, ${Math.round(Number(input.maxBodyBytes) / 1024)} KB a delivery`],
  ];
};

/** Meeting settings or instructions an agent asks for: the instructions are its own words, and said to be. */
const meetingsDetails = async (_organizationId: string, input: Record<string, unknown>): Promise<Array<[string, string]>> => {
  const instructions = input.instructions as { text?: string } | undefined;
  // The whole policy it asked for, setting by setting: auto-join, acting in a meeting and presenting
  // are as much the agent's ask as turning meetings on.
  const policy = input.policy as Record<string, unknown> | undefined;
  return [
    ...(policy ? Object.entries(policy).map(([key, value]): [string, string] => [`Meetings: ${key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}`, typeof value === "string" ? value : JSON.stringify(value)]) : []),
    // In full, never cut: the person approves every word the agent would follow.
    ...(instructions?.text !== undefined ? [["Meeting instructions (written by the agent)", instructions.text || "(none: clears them)"] as [string, string]] : []),
  ];
};

/** An Apps rule an agent asks for or asks to remove, in words: app, connection, what it matches, what it does, which agent. */
const EFFECT_WORDS: Record<string, string> = { allow: "Allow", ask: "Ask a person first", block: "Block" };
async function appRuleRows(organizationId: string, rule: { service: string | null; connectionId: string | null; match: AppRule["match"]; then: string; agents: string[] }): Promise<Array<[string, string]>> {
  const [conn] = rule.connectionId
    ? await db
        .select({ label: connectorConnection.label, account: connectorConnection.accountLabel })
        .from(connectorConnection)
        .where(and(eq(connectorConnection.organizationId, organizationId), eq(connectorConnection.runtimeId, rule.connectionId)))
        .limit(1)
    : [];
  const agents = rule.agents.length
    ? await db.select({ id: vm.id, name: vm.name }).from(vm).where(and(eq(vm.organizationId, organizationId), inArray(vm.id, rule.agents)))
    : [];
  const app = rule.service ? serviceName(rule.service) : "Any app";
  return [
    ["App", app],
    ["Connection", rule.connectionId ? (conn?.label ?? conn?.account ?? "one connection") : "Any connection"],
    ["Matches", describeMatch(rule, rule.service ? app : undefined)],
    ["Then", EFFECT_WORDS[rule.then] ?? rule.then],
    ["Agent", rule.agents.length ? rule.agents.map((id) => agents.find((a) => a.id === id)?.name ?? id).join(", ") : "All agents"],
  ];
}

const appRuleAskDetails = (effect?: string) => async (organizationId: string, input: Record<string, unknown>): Promise<Array<[string, string]>> => [
  ...(await appRuleRows(organizationId, { service: (input.service as string | null) ?? null, connectionId: (input.connectionId as string | null) ?? null, match: input.match as AppRule["match"], then: effect ?? String(input.then), agents: [String(input.vmId)] })),
  ["Where", "First, above your organization's rules, so it decides this agent's calls before them"],
];

/** One of the agent's own findings, in words, for a card: its kind and hosts. */
async function ownFindingRow(organizationId: string, input: Record<string, unknown>): Promise<[string, string]> {
  const { getFindingDetail } = await import("@/app/(activity)/lib/finding.server");
  const f = await getFindingDetail(organizationId, String(input.id), { onlyVmId: String(input.vmId) });
  if (!f) throw new AgentRequestError("NOT_FOUND", "No finding of yours with that id. Findings are rows of source ai_review in your activity.");
  return ["Finding", `${f.kind}${f.hosts.length ? ` · ${f.hosts.join(", ")}` : ""} (${f.severity}, ${f.occurredAt.slice(0, 16).replace("T", " ")} UTC)`];
}

/**
 * A Doctor request's coding agent, key and model, resolved when it is filed (as Doctor's forms pick
 * what was left out) and kept in the request, so approving it starts exactly what the card names.
 */
async function freezeDoctorChoice(agent: AgentRef, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { doctorCredentialChoices } = await import("@/app/(doctor)/lib/doctor.server");
  const { resolveDoctorChoice } = await import("@/app/(doctor)/lib/doctor.schema");
  const credentials = await doctorCredentialChoices(agent.organizationId);
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const choice = resolveDoctorChoice(credentials, { cli: str(input.cli) as never, credentialId: str(input.credentialId), model: str(input.model) });
  if ("error" in choice) throw new AgentRequestError("BAD_REQUEST", choice.error);
  const picked = !input.cli || !input.credentialId || !input.model;
  return { ...input, ...choice, ...(picked ? { pickedByDoctor: true } : {}) };
}

/** The card's rows for a frozen Doctor choice (`freezeDoctorChoice`). */
async function doctorChoiceRows(organizationId: string, input: Record<string, unknown>): Promise<Array<[string, string]>> {
  const { doctorCredentialChoices } = await import("@/app/(doctor)/lib/doctor.server");
  const { DOCTOR_CLI_NAMES } = await import("@/app/(doctor)/lib/doctor.schema");
  const credentials = await doctorCredentialChoices(organizationId);
  const cli = String(input.cli) as keyof typeof DOCTOR_CLI_NAMES;
  return [
    ["Coding agent", (DOCTOR_CLI_NAMES[cli] ?? cli) + (input.pickedByDoctor ? " (picked by Doctor)" : "")],
    ["Pays with", credentials.find((c) => c.id === input.credentialId)?.label ?? String(input.credentialId)],
    ["Model", String(input.model)],
  ];
}

const DETAILS: Record<string, (organizationId: string, input: Record<string, unknown>) => Promise<Array<[string, string]>>> = {
  // The question is the agent's own words: shown in full. It goes to the model that investigated the finding.
  ai_finding_ask: async (organizationId, input) => [
    await ownFindingRow(organizationId, input),
    ["Question (written by the agent)", String(input.question)],
    ["Change", "The investigation's AI agent answers it with its read-only tools, on the organization's AI Log Review key. The verdict does not change."],
  ],
  ai_finding_doctor: async (organizationId, input) => [
    await ownFindingRow(organizationId, input),
    ...(await doctorChoiceRows(organizationId, input)),
    ["Change", "A Doctor session on the firewall with root access to the agent for up to one hour, told to find which process sends the finding's requests and to change nothing without being asked. Your firewall then sends you a code."],
  ],
  app_rules_block_for_agent: appRuleAskDetails("block"),
  app_rules_set_for_agent: appRuleAskDetails(),
  app_rules_remove_for_agent: async (organizationId, input) => {
    const { rules } = await readAppRulesOf(organizationId);
    const rule = rules.find((r) => r.id === input.ruleId);
    if (!rule || rule.agents.length !== 1 || rule.agents[0] !== input.vmId) throw new AgentRequestError("NOT_FOUND", "No Apps rule with that id for that agent only. See app_rules (yoursOnly).");
    return [["Rule", rule.name], ...(await appRuleRows(organizationId, rule)), ["Change", "Delete it"]];
  },
  // The host is the agent's own words: shown in full, said to be a hint and not a switch.
  ai_false_alarm_add: async (organizationId, input) => {
    const [agentRow] = await db.select({ name: vm.name }).from(vm).where(and(eq(vm.id, String(input.vmId)), eq(vm.organizationId, organizationId))).limit(1);
    return [
      ["Host", String(input.host)],
      ["Kind of finding", AI_CATEGORY_LABEL[input.category as AiFindingCategory] ?? String(input.category)],
      ["Agent", agentRow?.name ?? String(input.vmId)],
      ...(input.note ? [["Note (written by the agent)", String(input.note)] as [string, string]] : []),
      ["Change", "AI Log Review is told this host and kind of finding are expected for this agent, so it flags them less. Open findings it covers are closed."],
    ];
  },
  webhooks_register: webhookDetails,
  meetings_save: meetingsDetails,
  email_add_sender: emailDetails("May email this agent"),
  email_remove_sender: emailDetails("May no longer email this agent"),
  email_add_recipient: emailDetails("This agent may email them without asking"),
  email_remove_recipient: emailDetails("This agent asks before emailing them again"),
  integrations_assign: async (organizationId, input) => {
    const [row] = await db
      .select({ service: connectorConnection.service, label: connectorConnection.label, account: connectorConnection.accountLabel })
      .from(connectorConnection)
      .where(and(eq(connectorConnection.id, String(input.connectionId)), eq(connectorConnection.organizationId, organizationId)))
      .limit(1);
    if (!row) throw new AgentRequestError("NOT_FOUND", "No app connection with that id in your organization. See agent_settings (organizationApps).");
    return [
      ["App", row.label ? `${row.label} (${row.service})` : row.service],
      ...(row.account ? [["Account", row.account] as [string, string]] : []),
      ["Change", input.on ? "Give it to the agent" : "Take it away from the agent"],
    ];
  },
  mcp_servers_assign: async (organizationId, input) => {
    const [row] = await db
      .select({ name: mcpServer.name, url: mcpServer.url, auth: mcpServer.auth, headerName: mcpServer.headerName, issuer: mcpServer.oauthIssuer })
      .from(mcpServer)
      .where(and(eq(mcpServer.id, String(input.serverId)), eq(mcpServer.organizationId, organizationId), ne(mcpServer.state, "removed")))
      .limit(1);
    if (!row) throw new AgentRequestError("NOT_FOUND", "No MCP server with that id in your organization. See agent_settings (organizationMcpServers).");
    const [agentRow] = await db.select({ name: vm.name }).from(vm).where(and(eq(vm.id, String(input.vmId)), eq(vm.organizationId, organizationId))).limit(1);
    return [
      ["MCP server", row.name],
      ["Address", hostOf(row.url)],
      ["Sign-in", row.auth === "header" ? `a key in ${row.headerName ?? "a header"}, kept on the firewall` : row.auth === "oauth" ? `OAuth${row.issuer ? ` (${hostOf(row.issuer)})` : ""}, kept on the firewall` : "none"],
      ["Agent", agentRow?.name ?? String(input.vmId)],
      ["Change", input.on ? "Give it to the agent" : "Take it away from the agent"],
    ];
  },
  mcp_servers_add_for_agent: async (organizationId, input) => {
    const [agentRow] = await db.select({ name: vm.name }).from(vm).where(and(eq(vm.id, String(input.vmId)), eq(vm.organizationId, organizationId))).limit(1);
    return [
      ["Name", String(input.name)],
      // In full: the address is what the firewall will call for this agent.
      ["Address", String(input.url)],
      ["Sign-in", input.auth === "oauth" ? "OAuth: a person signs the firewall in after approving" : "none"],
      ["Agent", agentRow?.name ?? String(input.vmId)],
    ];
  },
  channels_approve_pairing: async (organizationId, input) => {
    const [row] = await db
      .select({ type: channelConnection.type, label: channelConnection.label, vmId: channelConnection.vmId })
      .from(channelConnection)
      .where(and(eq(channelConnection.id, String(input.connectionId)), eq(channelConnection.organizationId, organizationId), ne(channelConnection.state, "removed")))
      .limit(1);
    if (!row || row.vmId !== String(input.vmId)) throw new AgentRequestError("NOT_FOUND", "No channel with that id on you. See agent_settings (channels).");
    const name = row.type === "telegram" ? "Telegram" : row.type === "slack" ? "Slack" : "WhatsApp";
    return [
      ["Channel", row.label ? `${name} ${row.label}` : name],
      ["Person", input.label ? `${String(input.label)} (${String(input.senderId)})` : String(input.senderId)],
      ["Pairing code", String(input.code)],
      ["Change", "They can talk to the agent, and your firewall may send them confirmation codes."],
    ];
  },
  drive_assign: async (organizationId, input) => {
    const [row] = await db
      .select({ name: driveFolder.name, mode: driveFolder.mode })
      .from(driveFolder)
      .where(and(eq(driveFolder.id, String(input.folderRowId)), eq(driveFolder.organizationId, organizationId)))
      .limit(1);
    if (!row) throw new AgentRequestError("NOT_FOUND", "No Drive folder with that id in your organization. See agent_settings (organizationDriveFolders).");
    return [
      ["Drive folder", row.name],
      ["Access", row.mode === "rw" ? "read and write" : "read only"],
      ["Change", input.attached ? "Attach it to the agent" : "Detach it from the agent"],
    ];
  },
};

const fingerprintOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

/** Files the card for one tool call. */
export async function fileCatalogAsk(agent: AgentRef, tool: CatalogTool, input: Record<string, unknown>, target: Target, reason: string, opts: { widening?: boolean } = {}) {
  const access = tool.agent!;
  input = PREPARE[tool.name] ? await PREPARE[tool.name]!(agent, input) : input;
  const details = DETAILS[tool.name] ? await DETAILS[tool.name]!(agent.organizationId, input) : undefined;
  const proposal: CatalogAskProposal = {
    family: "catalog",
    tool: tool.name,
    input,
    title: access.title(input as never, target.self ? `${target.name} (itself)` : target.name).slice(0, 200),
    target,
    agentName: agent.name,
    ...(opts.widening ? { widening: true } : {}),
    ...(details ? { details } : {}),
    ...(access.codeArea ? { codeArea: access.codeArea } : {}),
  };
  return fileAgentRequest(agent, {
    proposal: proposal as unknown as Record<string, unknown>,
    title: proposal.title,
    fingerprint: fingerprintOf(["catalog", tool.name, input]),
    appliesTo: target.self ? `Only ${agent.name}` : target.name,
    reason: agentWritten(reason),
  });
}

/**
 * The person a direct change runs as: whoever last set "Agents can edit ControlClaw settings" to
 * "read and ask", while it still is, and while they may still make the change in the console.
 */
export async function directGrantor(organizationId: string, permission: CatalogTool["permission"]): Promise<{ userId: string; memberRole: MemberRole; teamIds: string[] } | null> {
  const [grant] = await db
    .select({ userId: event.actorUserId, mode: sql<string | null>`${event.payload}->>'mode'`, direct: sql<string | null>`${event.payload}->>'directChanges'` })
    .from(event)
    .where(and(eq(event.organizationId, organizationId), eq(event.type, "agent_mcp.mode")))
    .orderBy(desc(event.createdAt))
    .limit(1);
  // Saved before direct changes existed: consent to requests only.
  if (!grant?.userId || grant.mode !== "read_and_request" || grant.direct !== "true") return null;
  const [membership] = await db.select({ role: member.role }).from(member).where(and(eq(member.organizationId, organizationId), eq(member.userId, grant.userId))).limit(1);
  const memberRole = membership?.role as MemberRole | undefined;
  if (!memberRole || !hasPermission(memberRole, permission)) return null;
  const teams = await db
    .select({ id: teamMember.teamId })
    .from(teamMember)
    .innerJoin(team, eq(team.id, teamMember.teamId))
    .where(and(eq(teamMember.userId, grant.userId), eq(team.organizationId, organizationId)));
  return { userId: grant.userId, memberRole, teamIds: teams.map((t) => t.id) };
}

async function clientAs(organizationId: string, who: { userId: string; memberRole: MemberRole; teamIds: string[] }, clientId: string): Promise<ToolClient> {
  const { router } = await import("@/lib/orpc.router");
  return createRouterClient(router, {
    context: { headers: new Headers(), principal: { kind: "user", userId: who.userId, organizationId, memberRole: who.memberRole, teamIds: who.teamIds, scopes: [], clientId } },
  }) as unknown as ToolClient;
}

/** A direct change on the agent itself: made now, or filed as a card when it widens or nobody granted it. */
async function runDirect(agent: AgentRef, tool: CatalogTool, given: Record<string, unknown>) {
  const target: Target = { id: agent.id, name: agent.name, self: true };
  const input = await fullInput(agent, tool, given, target);
  const widening = tool.agent!.narrowing ? !tool.agent!.narrowing(input as never) : false;
  // A mailbox other agents share (one Gmail given to several) is not this agent's alone to change.
  const shared = tool.agent!.mailbox ? !(await agentMailboxes(agent)).find((m) => m.ref === (input[tool.agent!.target] as { mailbox?: string } | undefined)?.mailbox)?.own : false;
  const grantor = widening || shared ? null : await directGrantor(agent.organizationId, tool.permission);
  if (!grantor) {
    const reason = typeof given.reason === "string" && given.reason.trim() ? given.reason : "(The agent gave no reason.)";
    const filed = await fileCatalogAsk(agent, tool, input, target, reason, { widening });
    return {
      done: false,
      ...filed,
      next: widening
        ? "This would give you more than you have now, so it was filed as a request your owner approves. Check with request_status."
        : shared
          ? "Other agents share this mailbox, so a change to it is filed as a request your owner approves. Check with request_status."
          : "Your owner has not allowed changes without asking, so this was filed as a request. Check with request_status.",
    };
  }
  const client = await clientAs(agent.organizationId, grantor, `agent:${agent.id}`);
  try {
    const output = await runAsMcp({ client: agent.name, principal: `agent:${agent.id}` }, () =>
      callTool(tool, client, { ...input, ...(tool.confirm ? { confirm: true } : {}) }, { memberRole: grantor.memberRole, organizationId: agent.organizationId }),
    );
    return { done: true, result: output };
  } catch (error) {
    // The person it runs as may not reach this agent (a team they are not in): a card, as when they lost the role.
    if ((error as { code?: string } | null)?.code !== "FORBIDDEN") throw error;
    const reason = typeof given.reason === "string" && given.reason.trim() ? given.reason : "(The agent gave no reason.)";
    const filed = await fileCatalogAsk(agent, tool, input, target, reason);
    return { done: false, ...filed, next: "This could not be done without asking, so it was filed as a request. Check with request_status." };
  }
}

/** The agent's tools from the catalog, for an agent whose switch is "read and ask". */
export function agentCatalogTools(agent: AgentRef, tools: readonly CatalogTool[] = catalog): AgentToolDef[] {
  const defs: AgentToolDef[] = [];
  for (const tool of agentCatalog(tools)) {
    const access = tool.agent!;
    if (access.self === "direct") {
      const input = directInput(tool);
      defs.push({
        name: tool.name,
        description: `${access.what}. On yourself only, done at once${access.narrowing ? " when it only narrows what you have; otherwise it is filed as a request your owner approves" : ""}.`,
        input,
        readOnly: false,
        run: (i: z.output<typeof input>) => runDirect(agent, tool, i),
      });
    }
    if (access.self === "request" || access.peer) {
      const input = requestInput(tool);
      const who = access.peer && access.self === "request" ? "on yourself or another agent of your organization" : access.peer ? "on another agent of your organization" : "on yourself";
      defs.push({
        name: `request_${tool.name}`,
        description: `Ask your owner to ${access.what.charAt(0).toLowerCase()}${access.what.slice(1)}, ${who}. Nothing changes until a person approves it in the ControlClaw console; if it needs a confirmation code, their firewall sends it to them, never to you. Check with request_status.`,
        input,
        readOnly: false,
        run: async (i: z.output<typeof input>) => {
          const given = i as Record<string, unknown>;
          const target = await targetOf(agent, typeof given.agentId === "string" ? given.agentId : undefined);
          if (target.self && access.self === "direct") throw new AgentRequestError("BAD_REQUEST", `On yourself, use ${tool.name}: it is done at once.`);
          if (target.self && !access.self) throw new AgentRequestError("BAD_REQUEST", "Name another agent with agentId; this is not something you ask for yourself.");
          if (!target.self && !access.peer) throw new AgentRequestError("BAD_REQUEST", "You can only ask for this on yourself.");
          return fileCatalogAsk(agent, tool, await fullInput(agent, tool, given, target), target, String(given.reason));
        },
      });
    }
  }
  return defs;
}

/**
 * Approving a catalog card: the tool runs as the person who approved, with the input the card
 * showed, checked again by the tool's schema; a tool that waits for `confirm: true` gets it, since
 * the card showed what it costs. A change that waits for a code keeps its id on the card, which
 * asks the person for it.
 */
export async function applyCatalogAsk(row: Row, approver: { userId: string; memberRole: MemberRole; client: ToolClient }): Promise<Row> {
  const proposal = row.proposal as unknown;
  const settle = (status: "applied" | "failed", why: string | null, keep?: CatalogAskProposal) =>
    settleAgentRequest(row, approver.userId, status, why, keep as unknown as Record<string, unknown> | undefined);
  if (!isCatalogAsk(proposal)) return settle("failed", "This request cannot be applied.");
  const tool = agentCatalog().find((t) => t.name === proposal.tool);
  if (!tool) return settle("failed", "This request cannot be applied.");
  const [target] = await db.select({ id: vm.id }).from(vm).where(and(eq(vm.id, proposal.target.id), eq(vm.organizationId, row.organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting"))).limit(1);
  if (!target) return settle("failed", "The agent it was for is gone.");
  // Filed by an agent: never with what only a person may fill.
  const filed = Object.fromEntries(Object.entries(proposal.input).filter(([key]) => !(tool.agent!.personOnly ?? []).includes(key)));
  const parsed = tool.input.safeParse({ ...filed, ...(tool.confirm ? { confirm: true } : {}) });
  if (!parsed.success) return settle("failed", "This request no longer matches what the console accepts.");
  try {
    const output = (await callTool(tool, approver.client, parsed.data, { memberRole: approver.memberRole, organizationId: row.organizationId })) as { changeId?: unknown; status?: unknown } | null;
    const changeId = typeof output?.changeId === "string" ? output.changeId : undefined;
    const status = typeof output?.status === "string" ? output.status : undefined;
    return settle("applied", null, { ...proposal, result: { ...(changeId ? { changeId } : {}), ...(status ? { status } : {}) } });
  } catch (error) {
    // The console's own words for a refusal (an ORPCError it threw on purpose); anything else stays in the log.
    const message = error instanceof ORPCError && error.code !== "INTERNAL_SERVER_ERROR" ? error.message : null;
    if (!message) console.error("[mcp] an approved catalog ask failed", { requestId: row.id, tool: tool.name, error });
    return settle("failed", message ? `The console refused it: ${message.slice(0, 200)}` : "The console refused it. Make the change in the console instead.");
  }
}

/**
 * One of the agent's own internet rules: a change that only narrows what it may reach (a new block
 * rule, an allow taken away, a rule made stricter) is made at once, as a direct change; one that
 * widens is a card, as before.
 */
export async function fileOrNarrowEgress(agent: AgentRef, proposal: SettingsChangeProposal, reason: string) {
  const tool = catalog.find((t) => t.name === proposal.tool);
  const grantor = !proposal.widening && tool ? await directGrantor(agent.organizationId, tool.permission) : null;
  if (!tool || !grantor) return fileSettingsChange(agent, proposal, reason);
  const parsed = tool.input.safeParse(proposal.input);
  if (!parsed.success) throw new AgentRequestError("BAD_REQUEST", "The console would not take that rule.");
  const client = await clientAs(agent.organizationId, grantor, `agent:${agent.id}`);
  const result = await runAsMcp({ client: agent.name, principal: `agent:${agent.id}` }, () =>
    callTool(tool, client, parsed.data, { memberRole: grantor.memberRole, organizationId: agent.organizationId }),
  );
  return { done: true, result, next: "It only narrows what you may reach, so it was made at once. See egress_rules." };
}
