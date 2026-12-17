import { brain } from "@/lib/db/schema/brain";
import { brainClientsView } from "@/app/(brain)/lib/brain-clients.server";
import "server-only";
import { listProblems } from "@/app/(problems)/lib/problems.server";
import { readAppRulesOf } from "@/app/(security)/lib/app-rules.server";
import { readAutoApproveRulesOf } from "@/app/(security)/lib/auto-approve-rules.server";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { listAiFalseAlarms } from "@/app/(mitm)/lib/ai-false-alarms.server";
import { getFindingDetail } from "@/app/(activity)/lib/finding.server";
import { and, asc, count, eq, isNull, ne, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { channelConnection } from "@/lib/db/schema/channels";
import { connectorAssignment, connectorConnection } from "@/lib/db/schema/connectors";
import { mcpServer, mcpServerAssignment } from "@/lib/db/schema/mcp-servers";
import { hostOf } from "@/app/(integrations)/lib/mcp-host";
import { driveAssignment, driveFolder } from "@/lib/db/schema/drive";
import { webSearchAgentState } from "@/lib/db/schema/web-search";
import { agentKillSwitch } from "@/lib/db/schema/kill-switch";
import { egressRule, teamChat } from "@/lib/db/schema/mitm";
import { securityRule } from "@/lib/db/schema/permissions";
import { AgentRequestError, type AgentRef } from "./agent-requests.server";
import { machineInfoFor } from "@/app/(vm)/lib/machine-info.server";
import { agentMailboxRef, EMAIL_RULES_FRESH_MS, lastKnownEmailRules, mailboxMode, refreshEmailRules } from "@/app/(email)/lib/email-rules.server";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import { agentCards } from "@/app/(health)/lib/agent-stats.server";
import { agentLastActions } from "@/app/(health)/lib/agent-now.server";
import { resourceSeries } from "@/app/(health)/lib/resource-history.server";
import { ruleActivity } from "@/app/(security)/lib/rule-metrics.server";
import type { RuleMetricRange } from "@/app/(security)/lib/rule-metrics";
import { consoleUrl } from "@/lib/tools/catalog-tool";
import { keptMonthStart, MONTH_NOT_KEPT, readAiUsage } from "@/app/(llm)/lib/ai-usage.server";
import { usageSummary } from "@/app/(llm)/lib/usage-calc";
import { checkLlmCredential } from "@/app/(llm)/lib/llm.server";

/**
 * What an agent may read about itself and its peers (docs/plans/controlplane-mcp.md §6.1). Every
 * field is listed by hand: names, states and rules, never a secret, key, token, placeholder, hint,
 * credential id, code recipient, person, traffic or anything about billing. Text a person typed
 * (names, labels) is returned as it is and the tools say it is untrusted.
 */

/** A peer in the same organization, or the agent itself. */
async function agentInOrg(caller: AgentRef, agentId: string | undefined) {
  const id = agentId ?? caller.id;
  const [row] = await db
    .select({
      id: vm.id, name: vm.name, status: vm.status, role: vm.role, metadata: vmConfig.metadata,
      // For `machine` in agent_settings (app/(vm)/lib/machine-info.ts).
      provider: vm.provider, serverType: vm.serverType, ramGb: vm.ramGb, diskGb: vm.diskGb, internalZone: vm.internalZone, zone: vm.zone, docker: vm.docker, dockerHostId: vm.dockerHostId,
    })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.id, id), eq(vm.organizationId, caller.organizationId)))
    .limit(1);
  if (!row || row.role !== "openclaw") throw new AgentRequestError("NOT_FOUND", "No agent with that id in your organization.");
  return row;
}

export async function readWhoami(caller: AgentRef, mode: string) {
  const [org] = await db.select({ name: organization.name }).from(organization).where(eq(organization.id, caller.organizationId)).limit(1);
  const self = await agentInOrg(caller, undefined);
  return {
    agentId: caller.id,
    name: self.metadata?.displayName ?? self.name,
    hostname: self.name,
    organization: org?.name ?? null,
    access: mode,
    // The built-in `controlclaw` skill gives console pages as paths; this is what goes in front.
    // Null when this deployment does not know its own address (a plain local checkout).
    consoleUrl: consoleUrl("") || null,
  };
}

export async function readAgents(caller: AgentRef) {
  const rows = await db
    .select({ id: vm.id, name: vm.name, status: vm.status, serverType: vm.serverType, zone: vm.zone, createdAt: vm.createdAt, metadata: vmConfig.metadata })
    .from(vm)
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(vm.organizationId, caller.organizationId), eq(vm.role, "openclaw")))
    .orderBy(asc(vm.createdAt))
    .limit(100);
  return rows.map((r) => ({
    id: r.id,
    name: r.metadata?.displayName ?? r.name,
    hostname: r.name,
    status: r.status,
    size: r.serverType,
    region: r.zone,
    createdAt: r.createdAt.toISOString(),
    isSelf: r.id === caller.id,
  }));
}

export async function readAgentSettings(caller: AgentRef, agentId: string | undefined) {
  const agent = await agentInOrg(caller, agentId);
  const [models, channels, integrations, folders, search, kill, chat, machine] = await Promise.all([
    db
      .select({ provider: llmCredential.provider, model: agentLlmBinding.model, role: agentLlmBinding.role, state: agentLlmBinding.state })
      .from(agentLlmBinding)
      .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
      .where(and(eq(agentLlmBinding.vmId, agent.id), eq(agentLlmBinding.organizationId, caller.organizationId))),
    db
      .select({ connectionId: channelConnection.id, type: channelConnection.type, label: channelConnection.label, state: channelConnection.state })
      .from(channelConnection)
      .where(and(eq(channelConnection.vmId, agent.id), eq(channelConnection.organizationId, caller.organizationId))),
    db
      .select({ connectionId: connectorConnection.id, app: connectorConnection.service, label: connectorConnection.label, state: connectorAssignment.state })
      .from(connectorAssignment)
      .innerJoin(connectorConnection, eq(connectorConnection.id, connectorAssignment.connectionId))
      .where(and(eq(connectorAssignment.vmId, agent.id), eq(connectorAssignment.organizationId, caller.organizationId))),
    db
      .select({ folderRowId: driveFolder.id, name: driveFolder.name, mode: driveFolder.mode })
      .from(driveAssignment)
      .innerJoin(driveFolder, eq(driveFolder.id, driveAssignment.folderId))
      .where(and(eq(driveAssignment.vmId, agent.id), eq(driveAssignment.organizationId, caller.organizationId))),
    db
      .select({ provider: webSearchAgentState.provider, state: webSearchAgentState.state })
      .from(webSearchAgentState)
      .where(and(eq(webSearchAgentState.vmId, agent.id), eq(webSearchAgentState.organizationId, caller.organizationId)))
      .limit(1),
    db
      .select({ state: agentKillSwitch.state })
      .from(agentKillSwitch)
      .where(and(eq(agentKillSwitch.vmId, agent.id), eq(agentKillSwitch.organizationId, caller.organizationId)))
      .limit(1),
    db.select({ state: teamChat.state }).from(teamChat).where(eq(teamChat.organizationId, caller.organizationId)).limit(1),
    // Where it runs and on what, as its page in the console says it (app/(vm)/lib/machine-info.ts).
    // A Docker server's name and system stay off: that server is root for every agent on it, and
    // an agent has no use for its name or its OS version.
    machineInfoFor({ ...agent, organizationId: caller.organizationId }).then((m) => (agent.provider === "docker" ? { ...m, where: "Docker" } : m)),
  ]);
  // What the organization has that an agent can be given (request_integrations_assign,
  // request_drive_assign, request_mcp_servers_assign): names and ids, never a key.
  const [orgApps, orgFolders, orgMcp, ownMcp] = await Promise.all([
    db.select({ connectionId: connectorConnection.id, app: connectorConnection.service, label: connectorConnection.label }).from(connectorConnection).where(eq(connectorConnection.organizationId, caller.organizationId)).limit(100),
    db.select({ folderRowId: driveFolder.id, name: driveFolder.name, mode: driveFolder.mode }).from(driveFolder).where(eq(driveFolder.organizationId, caller.organizationId)).limit(100),
    db.select({ serverId: mcpServer.id, name: mcpServer.name, url: mcpServer.url, auth: mcpServer.auth, state: mcpServer.state }).from(mcpServer).where(and(eq(mcpServer.organizationId, caller.organizationId), ne(mcpServer.state, "removed"))).limit(100),
    db
      .select({ serverId: mcpServerAssignment.serverId, state: mcpServerAssignment.state })
      .from(mcpServerAssignment)
      .where(and(eq(mcpServerAssignment.vmId, agent.id), eq(mcpServerAssignment.organizationId, caller.organizationId), ne(mcpServerAssignment.state, "removed"))),
  ]);
  const given = new Map(ownMcp.map((m) => [m.serverId, m.state]));
  return {
    agentId: agent.id,
    name: agent.metadata?.displayName ?? agent.name,
    status: agent.status,
    machine,
    models: models.map((m) => ({ provider: m.provider, model: m.model, role: m.role, state: m.state })),
    // The id is what request_channels_approve_pairing takes; it is not a secret.
    channels: channels.map((c) => ({ connectionId: c.connectionId, type: c.type, name: c.label, state: c.state })),
    // The ids are what integrations_assign and drive_assign take; they are not secrets.
    apps: integrations.map((i) => ({ connectionId: i.connectionId, app: i.app, name: i.label, state: i.state })),
    driveFolders: folders.map((f) => ({ folderRowId: f.folderRowId, name: f.name, access: f.mode === "rw" ? "read and write" : "read only" })),
    webSearch: search[0] ? { provider: search[0].provider, state: search[0].state } : null,
    organizationApps: orgApps.map((a) => ({ connectionId: a.connectionId, app: a.app, name: a.label })),
    // The organization's MCP servers: `given` is this agent's, as the firewall applied it. In OpenClaw
    // each is the MCP server of that name; the firewall signs in for it.
    organizationMcpServers: orgMcp.map((m) => ({ serverId: m.serverId, name: m.name, host: hostOf(m.url), signIn: m.auth, state: m.state, given: given.get(m.serverId) ?? null })),
    organizationDriveFolders: orgFolders.map((f) => ({ folderRowId: f.folderRowId, name: f.name, access: f.mode === "rw" ? "read and write" : "read only" })),
    emergencyStop: kill[0]?.state ?? "off",
    teamChat: chat[0]?.state ?? "off",
  };
}

const RULE_SCOPE = (vmId: string | null, agentId: string) => (vmId === null ? "every agent" : vmId === agentId ? "this agent only" : "another agent");

export async function readEgressRules(caller: AgentRef, agentId: string | undefined) {
  const agent = await agentInOrg(caller, agentId);
  const rows = await db
    .select()
    .from(egressRule)
    .where(and(eq(egressRule.organizationId, caller.organizationId), or(isNull(egressRule.vmId), eq(egressRule.vmId, agent.id))))
    .orderBy(asc(egressRule.priority), asc(egressRule.createdAt))
    .limit(200);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    host: r.matchDomain,
    method: r.matchMethod,
    path: r.matchPath,
    port: r.matchPort,
    effect: r.effect,
    exit: r.exit,
    enabled: r.enabled,
    appliesTo: RULE_SCOPE(r.vmId, agent.id),
    // Only rules scoped to the calling agent can be the subject of its own change requests.
    yoursToRequestChanges: r.vmId === caller.id,
  }));
}

/**
 * AI Log Review's false alarms that apply to an agent: its own and those for every agent. No person:
 * who marked one is left out. `yoursToRemove` marks the ones the agent may remove itself.
 */
export async function readFalseAlarms(caller: AgentRef, agentId: string | undefined) {
  const agent = await agentInOrg(caller, agentId);
  const rows = await listAiFalseAlarms(caller.organizationId, { forAgent: agent.id });
  return rows.map((r) => ({
    id: r.id,
    host: r.host,
    category: r.category,
    appliesTo: r.vmId ? "this agent" : "every agent",
    note: r.note,
    createdAt: r.createdAt,
    yoursToRemove: r.vmId === caller.id,
  }));
}

/** One of the calling agent's own AI Log Review findings (docs/plans/ai-log-review-agent.md); another agent's is not found. */
export async function readOwnFinding(caller: AgentRef, id: string) {
  const f = await getFindingDetail(caller.organizationId, id, { onlyVmId: caller.id });
  if (!f) throw new Error("No such finding of yours.");
  return f;
}

/** The investigation session of one of the calling agent's own findings (docs/plans/finding-investigation-chat.md). */
export async function readOwnFindingSession(caller: AgentRef, id: string) {
  const { getFindingSession } = await import("@/app/(mitm)/lib/log-review-session.server");
  // An agent asks through a request a person approves, never directly.
  const s = await getFindingSession(caller.organizationId, id, { canAsk: false, canDoctor: false, onlyVmId: caller.id });
  if (!s) throw new Error("No such finding of yours.");
  return { ...s, askBlocked: s.askBlocked && "Ask with request_ai_finding_ask: a person approves it.", doctorBlocked: null };
}

/** Auto approve reads from a firewall that keeps them, shared by the organization's agents as the Integrations reads are. */
const autoRulesReads = new Map<string, { at: number; read: ReturnType<typeof readAutoApproveRulesOf> }>();

function cachedAutoRules(organizationId: string): ReturnType<typeof readAutoApproveRulesOf> {
  const hit = autoRulesReads.get(organizationId);
  if (hit && Date.now() - hit.at < APP_RULES_FRESH_MS) return hit.read;
  const read = readAutoApproveRulesOf(organizationId);
  autoRulesReads.set(organizationId, { at: Date.now(), read });
  read.catch(() => autoRulesReads.get(organizationId)?.read === read && autoRulesReads.delete(organizationId));
  if (autoRulesReads.size > 500) autoRulesReads.delete(autoRulesReads.keys().next().value!);
  return read;
}

export async function readSecurityRules(caller: AgentRef, agentId: string | undefined) {
  const agent = await agentInOrg(caller, agentId);
  // A firewall that keeps the Auto approve rules is the only place they are read from.
  if (await firewallKeepsAutoApprove(caller.organizationId)) {
    const { rules } = await cachedAutoRules(caller.organizationId);
    return rules
      .filter((r) => !r.vm_id || r.vm_id === agent.id)
      .map((r) => ({
        id: r.id,
        name: r.name,
        kinds: r.kinds,
        match: r.title_like ? { text: r.title_like, how: r.title_match ?? "contains" } : null,
        effect: r.effect,
        enabled: r.enabled,
        appliesTo: RULE_SCOPE(r.vm_id ?? null, agent.id),
      }));
  }
  const rows = await db
    .select()
    .from(securityRule)
    .where(and(eq(securityRule.organizationId, caller.organizationId), or(isNull(securityRule.vmId), eq(securityRule.vmId, agent.id))))
    .orderBy(asc(securityRule.priority))
    .limit(200);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kinds: r.kinds,
    match: r.titleLike ? { text: r.titleLike, how: r.titleMatch } : null,
    effect: r.effect,
    enabled: r.enabled,
    appliesTo: RULE_SCOPE(r.vmId, agent.id),
  }));
}

/**
 * What the Security rules did with this agent's own traffic over a range (docs/plans/rule-metrics.md).
 * Never another agent's, and never the Messages rules: their names and counts would tell an agent
 * what is watched for, and so how to word around it. The console and the public MCP keep the full view.
 */
export async function readRuleActivity(caller: AgentRef, range: RuleMetricRange) {
  const items = await ruleActivity(caller.organizationId, range, new Date(), caller.id);
  return { range, items: items.filter((i) => i.type !== "messages") };
}

/**
 * The agent's mailboxes, as the email rules name them: its AgentMail inbox, and the organization's
 * Gmail if it has the Google account. `own` when no other agent shares it: a Gmail given to several
 * agents is not one agent's to narrow on its own, so changes to it are requests.
 */
export async function agentMailboxes(caller: AgentRef): Promise<Array<{ ref: string; own: boolean }>> {
  const [inbox, gmail] = await Promise.all([
    agentMailboxRef(caller.organizationId, caller.id),
    db
      .select({ accountId: googleAccount.id, label: googleAccount.accountLabel, services: googleAccount.services })
      .from(googleAssignment)
      .innerJoin(googleAccount, eq(googleAccount.id, googleAssignment.accountId))
      .where(and(eq(googleAssignment.vmId, caller.id), eq(googleAccount.organizationId, caller.organizationId)))
      .limit(1),
  ]);
  const account = gmail[0]?.label && gmail[0].services.includes("gmail") ? gmail[0] : null;
  const sharers = account ? await db.select({ n: count() }).from(googleAssignment).where(eq(googleAssignment.accountId, account.accountId)) : [];
  return [
    ...(inbox ? [{ ref: inbox, own: true }] : []),
    ...(account?.label ? [{ ref: `gmail:${account.label.toLowerCase()}`, own: (sharers[0]?.n ?? 0) <= 1 }] : []),
  ];
}

/**
 * The email rules that apply to the agent's own mailboxes (its AgentMail inbox, and the
 * organization's Gmail when it was given the Google account): who may email it, whom it may email
 * and how freely, its limits. From the firewall's last answer, kept fresh in the background as the
 * console's own reader does (an answer over a minute old queues one read, never two at once). Its
 * own only: other agents' lists hold people's addresses.
 */
export async function readEmailRules(caller: AgentRef) {
  const [boxes, known] = await Promise.all([agentMailboxes(caller), lastKnownEmailRules(caller.organizationId)]);
  if (!known || known.ageMs > EMAIL_RULES_FRESH_MS) void refreshEmailRules(caller.organizationId).catch(() => undefined);
  const mailboxes = boxes.map((b) => b.ref);
  if (!mailboxes.length) return { mailboxes: [], note: "You have no mailbox, so no email rules apply to you." };
  if (!known) return { mailboxes, note: "The firewall has not reported its email rules recently; it was just asked. Try again in a minute." };
  const rules = known.rules;
  return {
    mailboxes: mailboxes.map((mailbox) => {
      const applies = (entry: { mailbox: string | null }) => entry.mailbox === null || entry.mailbox === mailbox;
      return {
        mailbox,
        inbound: { requireAuth: rules.inbound.requireAuth, senders: rules.inbound.senders.filter(applies).map((e) => e.value) },
        outbound: {
          mode: mailboxMode(rules, mailbox),
          recipients: rules.outbound.recipients.filter(applies).map((e) => e.value),
          repliesToSenders: rules.outbound.repliesToSenders,
          perHour: rules.outbound.perHour,
          perDay: rules.outbound.perDay,
        },
      };
    }),
    asOf: new Date(Date.now() - known.ageMs).toISOString(),
  };
}

/**
 * How the agent itself is doing, as its Home tab shows it: today's numbers (in its own time zone),
 * its last actions, and its latest CPU and memory sample. Read from what the console already stores,
 * so it asks the box nothing; what it is doing now, it knows itself. Its own only.
 */
export async function readMyStatus(caller: AgentRef) {
  const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, caller.id)).limit(1);
  const zone = (config?.metadata as { timeZone?: string } | null)?.timeZone;
  const [cards, lastActions, series] = await Promise.all([
    agentCards(caller.organizationId, caller.id, zone),
    agentLastActions(caller.organizationId, caller.id),
    resourceSeries(caller.organizationId, caller.id).catch(() => null),
  ]);
  return { agentId: caller.id, timeZone: zone ?? "UTC", today: cards, lastActions, latestSample: series?.latest ?? null };
}

/**
 * AI usage for an agent (docs/features/ai-usage.md): read as a member reads it, so in tokens, with
 * no dollars, no key hints and no top-up history. One agent's when `agentId` is given (checked to be
 * in the organization), else the organization's; this month, or `month` (YYYY-MM).
 */
export async function readAgentAiUsage(caller: AgentRef, agentId: string | undefined, month?: string) {
  if (month && !keptMonthStart(month, new Date())) throw new AgentRequestError("BAD_REQUEST", MONTH_NOT_KEPT);
  const agent = agentId ? await agentInOrg(caller, agentId) : null;
  const data = await readAiUsage(caller.organizationId, "member", { ...(agent ? { agentId: agent.id } : {}), month });
  const { topupAmountsUsd: _amounts, ...summary } = usageSummary(data);
  return summary;
}

/** The organization's open problems, or one agent's and the organization's own, as the console lists them. */
export async function readProblems(caller: AgentRef, agentId: string | undefined) {
  const agent = agentId ? await agentInOrg(caller, agentId) : null;
  return { problems: await listProblems(caller.organizationId, agent ? { vmId: agent.id } : {}) };
}

/**
 * The Integrations rules that apply to an agent (docs/plans/connector-inspection.md): for every agent, and
 * for that agent. Read from the firewall, which holds them. `yoursOnly` marks the rules for that
 * agent alone, the ones it may ask to remove.
 */
/**
 * Each read asks the firewall (a queued command, up to 25 s). Agents of one organization share one
 * read for this long, and a read in flight, so a busy agent cannot fill the firewall's queue.
 */
const APP_RULES_FRESH_MS = 15_000;
const appRulesReads = new Map<string, { at: number; read: ReturnType<typeof readAppRulesOf> }>();

function cachedAppRules(organizationId: string): ReturnType<typeof readAppRulesOf> {
  const hit = appRulesReads.get(organizationId);
  if (hit && Date.now() - hit.at < APP_RULES_FRESH_MS) return hit.read;
  const read = readAppRulesOf(organizationId);
  appRulesReads.set(organizationId, { at: Date.now(), read });
  // A read that failed is not kept: the next one asks again.
  read.catch(() => appRulesReads.get(organizationId)?.read === read && appRulesReads.delete(organizationId));
  if (appRulesReads.size > 500) appRulesReads.delete(appRulesReads.keys().next().value!);
  return read;
}

export async function readAppRulesFor(caller: AgentRef, agentId: string | undefined) {
  const agent = await agentInOrg(caller, agentId);
  const { rules, unreadable } = await cachedAppRules(caller.organizationId);
  return {
    ...(unreadable ? { unreadable: true, note: "The firewall could not read its Integrations rules, so it refuses every app and MCP tool call until a person repairs them." } : {}),
    defaultForOtherCalls: "allow, and recorded",
    rules: rules
      .filter((r) => r.agents.length === 0 || r.agents.includes(agent.id))
      .map((r) => ({ id: r.id, name: r.name, enabled: r.enabled, forAgents: r.agents.length === 0 ? "every agent" : r.agents.length === 1 ? "this agent only" : "several agents", app: r.service ?? "any app or MCP server", connectionId: r.connectionId, match: r.match, ...(r.sentence ? { sentence: r.sentence } : {}), then: r.then, yoursOnly: r.agents.length === 1 && r.agents[0] === agent.id })),
  };
}

/**
 * The outside AI apps on the organization's brain (T-219): names, who connected them, access and
 * status. Never tokens, never what is in the brain. Changing them is for people, in the console.
 */
export async function readBrainApps(caller: AgentRef) {
  const row = await db.query.brain.findFirst({ where: eq(brain.organizationId, caller.organizationId), columns: { id: true, vmId: true } });
  if (!row) return { brain: false, apps: [] };
  const apps = await brainClientsView(caller.organizationId, row.id, row.vmId);
  return { brain: true, apps: apps.map(({ userId: _u, ...a }) => a) };
}

/**
 * The agent's own model sign-in or key, checked at its provider now (`llm.check` on the firewall),
 * for the slot asked (the main model when left out). Only the credential this agent's own slot uses:
 * an agent cannot check another's. The secret never comes back, only the line a person reads on the
 * Model tab. Like the console, the first call answers `pending` with a commandId to ask again with.
 */
export async function checkOwnModel(caller: AgentRef, input: { slot?: "primary" | "secondary"; commandId?: string }) {
  const role = input.slot ?? "primary";
  const [binding] = await db
    .select({ credentialId: agentLlmBinding.credentialId })
    .from(agentLlmBinding)
    .innerJoin(llmCredential, eq(llmCredential.id, agentLlmBinding.credentialId))
    .where(and(eq(agentLlmBinding.vmId, caller.id), eq(agentLlmBinding.role, role), ne(agentLlmBinding.state, "removed"), eq(llmCredential.organizationId, caller.organizationId)))
    .limit(1);
  if (!binding) throw new AgentRequestError("NOT_FOUND", role === "primary" ? "You have no main model set in ControlClaw." : "You have no fallback model set in ControlClaw.");
  return checkLlmCredential(caller.organizationId, null, { credentialId: binding.credentialId, commandId: input.commandId });
}
