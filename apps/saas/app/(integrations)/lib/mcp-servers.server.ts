import "server-only";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne, or } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { mcpServer, mcpServerAssignment, mcpServerChange, type McpServerChangeKind, type McpServerChangeStatus, type McpServerTool } from "@/lib/db/schema/mcp-servers";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { oauthRedirectUri } from "./connectors.server";
import { hostOf } from "./mcp-host";
import type { ConnectorFirewallView } from "./connectors.schema";
import {
  MCP_CHANGE_STUCK_MS,
  MCP_OAUTH_TTL_MS,
  type AddMcpServerInput,
  type AgentMcpServersView,
  type AssignMcpServerInput,
  type McpServerChangeView,
  type McpServersView,
  type McpServerView,
  type ReconnectMcpServerInput,
  type ReplaceMcpServerInput,
} from "./mcp-servers.schema";

/**
 * The organization's MCP servers, control-plane side (docs/plans/mcp-servers.md).
 *
 * Same shape as the app connections (`connectors.server.ts`): the console proposes a change as a
 * `mcpservers.propose` command, the credential in its encrypted part; the firewall keeps the
 * credential, asks for its code when anyone is approved on a channel, and pushes each agent the
 * addresses of its gate. What comes back on the heartbeat settles the rows here.
 *
 * Nothing here reads a credential back: `mcpservers.read` answers with names, states and tools.
 */

type VmRow = typeof vm.$inferSelect;
type ChangeRow = typeof mcpServerChange.$inferSelect;
type ServerRow = typeof mcpServer.$inferSelect;
type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: McpServerChangeStatus[] = ["queued", "awaiting_code", "awaiting_authorization"];

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageIntegrations");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
}

type Agent = VmRow & { displayName: string | null };

async function loadAgent(organizationId: string, vmId: string): Promise<Agent> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  return { ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null };
}

async function listAgents(organizationId: string): Promise<Agent[]> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map((row) => ({ ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null }));
}

const agentRef = (a: Agent) => ({ vmId: a.id, name: a.displayName || a.name });


function changeView(row: ChangeRow, now: Date): McpServerChangeView {
  return {
    id: row.id,
    vmId: row.vmId,
    serverId: row.serverId,
    name: row.name,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    authorizationUrl: row.status === "awaiting_authorization" ? row.oauthUrl : null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > MCP_CHANGE_STUCK_MS,
  };
}

function serverView(row: ServerRow, agents: McpServerView["agents"]): McpServerView {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    host: hostOf(row.url),
    auth: row.auth,
    headerName: row.headerName,
    oauthIssuer: row.oauthIssuer,
    oauthAccount: row.oauthAccount,
    state: row.state,
    lastError: row.lastError,
    serverName: row.serverName,
    tools: row.tools,
    toolsAt: row.toolsAt?.toISOString() ?? null,
    agents,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function firewallView(box: VmRow | null | undefined, now: Date): ConnectorFirewallView {
  return {
    state: (!box ? "inactive" : box.status === "running" ? "active" : "starting") as ConnectorFirewallView["state"],
    reachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
    supported: box?.access?.mcpServers === true,
  };
}

// ---- the change in flight ----

async function staleCommandError(row: ChangeRow, now: Date): Promise<string | null> {
  const command = row.commandId ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } }) : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  return command?.sentAt ? "Your firewall received this but never reported back. Try again." : "Your firewall never received this. Try again.";
}

/** Expire a change whose code ran out, whose sign-in was not finished, or that the firewall never took. Read-driven. */
async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "awaiting_authorization" && now.getTime() - (row.oauthStartedAt ?? row.createdAt).getTime() > MCP_OAUTH_TTL_MS) error = "The sign-in wasn’t finished in time";
  else if (row.status === "queued") error = await staleCommandError(row, now);
  if (!error) return row;
  const claimed = await db
    .update(mcpServerChange)
    .set({ status: "expired", error })
    .where(and(eq(mcpServerChange.id, row.id), inArray(mcpServerChange.status, OPEN_STATUSES)))
    .returning({ id: mcpServerChange.id });
  const expired = { ...row, status: "expired" as const, error };
  if (claimed.length) await settleRowsAfter(expired, "expired", null);
  return expired;
}

async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.mcpServerChange.findMany({
    where: and(eq(mcpServerChange.organizationId, organizationId), inArray(mcpServerChange.status, OPEN_STATUSES)),
    orderBy: [desc(mcpServerChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") throw new ORPCError("BAD_REQUEST", { message: "MCP servers are stored on your firewall, and it isn’t running yet." });
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t accept changes. Try again once it’s back online." });
  }
  if (box.access?.mcpServers !== true) throw new ORPCError("BAD_REQUEST", { message: "Your firewall doesn’t support MCP servers yet. Update it from the Firewall page." });
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) throw new ORPCError("CONFLICT", { message: "Another MCP server change is in progress. Finish or cancel it first." });
}

// ---- reads ----

async function assignmentsByServer(organizationId: string): Promise<Map<string, McpServerView["agents"]>> {
  const rows = await db.query.mcpServerAssignment.findMany({
    where: and(eq(mcpServerAssignment.organizationId, organizationId), ne(mcpServerAssignment.state, "removed")),
    with: { vm: { columns: { id: true, name: true, status: true }, with: { config: { columns: { metadata: true } } } } },
  });
  const map = new Map<string, McpServerView["agents"]>();
  for (const r of rows) {
    if (!r.vm || r.vm.status === "deleting") continue;
    const name = (r.vm.config?.metadata as { displayName?: string } | null)?.displayName || r.vm.name;
    const list = map.get(r.serverId) ?? [];
    list.push({ vmId: r.vmId, name, state: r.state, lastError: r.lastError });
    map.set(r.serverId, list);
  }
  return map;
}

function liveServers(organizationId: string) {
  return db.query.mcpServer.findMany({ where: and(eq(mcpServer.organizationId, organizationId), ne(mcpServer.state, "removed")), orderBy: [asc(mcpServer.createdAt)] });
}

export async function runListMcpServers(organizationId: string, memberRole: string, now: Date = new Date()): Promise<McpServersView> {
  const [box, servers, assignments, agents, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    liveServers(organizationId),
    assignmentsByServer(organizationId),
    listAgents(organizationId),
    openChange(organizationId, now),
    db.query.mcpServerChange.findMany({ where: eq(mcpServerChange.organizationId, organizationId), orderBy: [desc(mcpServerChange.createdAt)], limit: 10 }),
  ]);
  return {
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    servers: servers.map((s) => serverView(s, assignments.get(s.id) ?? [])),
    agents: agents.map((a) => ({ vmId: a.id, name: a.name, displayName: a.displayName, status: a.status })),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
    oauthRedirectUri: oauthRedirectUri(),
  };
}

export async function runListAgentMcpServers(organizationId: string, vmId: string, memberRole: string, now: Date = new Date()): Promise<AgentMcpServersView> {
  const agent = await loadAgent(organizationId, vmId);
  const [box, servers, assignments, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    liveServers(organizationId),
    assignmentsByServer(organizationId),
    openChange(organizationId, now),
    // Its own changes, and the adds that gave it a server (an add names no one agent).
    db
      .select({ c: mcpServerChange })
      .from(mcpServerChange)
      .where(
        and(
          eq(mcpServerChange.organizationId, organizationId),
          or(
            eq(mcpServerChange.vmId, vmId),
            and(eq(mcpServerChange.kind, "add"), inArray(mcpServerChange.serverId, db.select({ id: mcpServerAssignment.serverId }).from(mcpServerAssignment).where(eq(mcpServerAssignment.vmId, vmId)))),
          ),
        ),
      )
      .orderBy(desc(mcpServerChange.createdAt))
      .limit(8)
      .then((rows) => rows.map((r) => r.c)),
  ]);
  return {
    vm: { id: agent.id, name: agent.name, displayName: agent.displayName, status: agent.status },
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    servers: servers.map((s) => {
      const holders = assignments.get(s.id) ?? [];
      return { ...serverView(s, holders), assigned: holders.some((h) => h.vmId === vmId) };
    }),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
  };
}

export async function runGetMcpServerChange(organizationId: string, changeId: string, now = new Date()): Promise<McpServerChangeView> {
  const row = await db.query.mcpServerChange.findFirst({ where: and(eq(mcpServerChange.id, changeId), eq(mcpServerChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  return changeView(await expireIfDue(row, now), now);
}

// ---- proposing ----

/** Provisional summary until the firewall's own arrives (`summarizeMcp` there). */
export function summarizeMcpChange(kind: McpServerChangeKind, name: string, url: string | null, d: { agentName?: string | null; agents?: number } = {}): string {
  const named = `the MCP server ${name}${url ? ` (${hostOf(url)})` : ""}`;
  const to = d.agentName ? ` and give it to ${d.agentName}` : d.agents && d.agents > 1 ? ` and give it to ${d.agents} agents` : "";
  switch (kind) {
    case "add":
      return `Add ${named}${to}`;
    case "replace":
      return `Replace the credential of ${named}`;
    case "reconnect":
      return `Sign in to ${named} again`;
    case "remove":
      return `Remove ${named} from the organization`;
    case "assign":
      return `Let ${d.agentName ?? "the agent"} use ${named}`;
    case "unassign":
      return `Stop ${d.agentName ?? "the agent"} using ${named}`;
  }
}

async function propose(
  organizationId: string,
  actor: Actor | null,
  box: VmRow,
  change: { kind: McpServerChangeKind; name: string; serverId: string | null; vmId: string | null; summary: string },
  payload: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  now: Date,
): Promise<{ changeId: string }> {
  const changeId = cuid();
  await db.insert(mcpServerChange).values({ id: changeId, organizationId, ...change, status: "queued", requestedByUserId: actor?.userId ?? null, createdAt: now });
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "mcpservers.propose",
    payload: { changeId, kind: change.kind, name: change.name, ...payload },
    ...(secret ? { secret: { secret } } : {}),
    requestedByUserId: actor?.userId ?? null,
    now,
  });
  await db.update(mcpServerChange).set({ commandId: command.id }).where(eq(mcpServerChange.id, changeId));
  await emit({ type: "mcp_server.proposed", organizationId, actorUserId: actor?.userId, payload: { changeId, kind: change.kind, name: change.name, summary: change.summary, vmId: change.vmId } });
  return { changeId };
}

async function loadServer(organizationId: string, serverId: string): Promise<ServerRow> {
  const row = await db.query.mcpServer.findFirst({ where: and(eq(mcpServer.id, serverId), eq(mcpServer.organizationId, organizationId)) });
  if (!row || row.state === "removed") throw new ORPCError("NOT_FOUND", { message: "This MCP server isn’t in your organization." });
  return row;
}

/** Add a server. Its credential rides the command's encrypted part and is wiped when the firewall takes it. */
export async function runAddMcpServer(organizationId: string, actor: Actor, input: AddMcpServerInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const taken = await db.query.mcpServer.findFirst({ where: and(eq(mcpServer.organizationId, organizationId), eq(mcpServer.name, input.name), ne(mcpServer.state, "removed")), columns: { id: true } });
  if (taken) throw new ORPCError("CONFLICT", { message: `Your organization already has an MCP server called ${input.name}.` });
  const agents = await Promise.all([...new Set(input.vmIds)].map((id) => loadAgent(organizationId, id)));
  const serverId = cuid();
  try {
    await db.insert(mcpServer).values({ id: serverId, organizationId, name: input.name, url: input.url, auth: input.auth, headerName: input.auth === "header" ? input.headerName! : null, state: "pending" });
  } catch (error) {
    // Two adds of one name at once: the unique index on live names says no to the second.
    if ((error as { code?: string; cause?: { code?: string } }).code === "23505" || (error as { cause?: { code?: string } }).cause?.code === "23505")
      throw new ORPCError("CONFLICT", { message: `Your organization already has an MCP server called ${input.name}.` });
    throw new Error("Failed to add the MCP server", { cause: error });
  }
  for (const a of agents) await db.insert(mcpServerAssignment).values({ id: cuid(), organizationId, vmId: a.id, serverId, state: "pending" });
  const summary = summarizeMcpChange("add", input.name, input.url, { agentName: agents.length === 1 ? agentRef(agents[0]).name : null, agents: agents.length });
  const secret = input.auth === "header" ? { headerValue: input.headerValue } : input.clientSecret ? { clientSecret: input.clientSecret } : undefined;
  try {
    return await propose(
      organizationId,
      actor,
      box,
      { kind: "add", name: input.name, serverId, vmId: null, summary },
      { url: input.url, auth: input.auth, headerName: input.auth === "header" ? input.headerName : null, clientId: input.auth === "oauth" ? (input.clientId ?? null) : null, agents: agents.map(agentRef) },
      secret,
      now,
    );
  } catch (error) {
    // Nothing reached the firewall: no half-made server keeps its name.
    await db.update(mcpServer).set({ state: "removed" }).where(eq(mcpServer.id, serverId));
    await db.update(mcpServerAssignment).set({ state: "removed" }).where(eq(mcpServerAssignment.serverId, serverId));
    throw error;
  }
}

export async function runReplaceMcpServer(organizationId: string, actor: Actor, input: ReplaceMcpServerInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const server = await loadServer(organizationId, input.serverId);
  if (server.auth !== "header") throw new ORPCError("BAD_REQUEST", { message: server.auth === "oauth" ? "Sign in to this server again instead." : "This server has no credential to replace." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const summary = summarizeMcpChange("replace", server.name, server.url);
  return propose(organizationId, actor, box, { kind: "replace", name: server.name, serverId: server.id, vmId: null, summary }, { auth: "header", headerName: server.headerName, agents: [] }, { headerValue: input.headerValue }, now);
}

export async function runReconnectMcpServer(organizationId: string, actor: Actor, input: ReconnectMcpServerInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const server = await loadServer(organizationId, input.serverId);
  if (server.auth !== "oauth") throw new ORPCError("BAD_REQUEST", { message: "This server doesn’t sign in with OAuth." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const summary = summarizeMcpChange("reconnect", server.name, server.url);
  return propose(
    organizationId,
    actor,
    box,
    { kind: "reconnect", name: server.name, serverId: server.id, vmId: null, summary },
    { auth: "oauth", clientId: input.clientId ?? null, agents: [] },
    input.clientSecret ? { clientSecret: input.clientSecret } : undefined,
    now,
  );
}

export async function runRemoveMcpServer(organizationId: string, actor: Actor, serverId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const server = await loadServer(organizationId, serverId);
  const summary = summarizeMcpChange("remove", server.name, server.url);
  // Never reached the firewall (an add that failed, or one whose change is gone): nothing there to
  // delete. An add still in flight is cancelled first, or the firewall's answer would bring it back.
  if (server.state === "pending" || server.state === "failed") {
    const inFlight = await db.query.mcpServerChange.findFirst({ where: and(eq(mcpServerChange.serverId, server.id), inArray(mcpServerChange.status, OPEN_STATUSES)), columns: { id: true } });
    if (inFlight) throw new ORPCError("CONFLICT", { message: "This server is still being added. Cancel that change first." });
    await db.update(mcpServer).set({ state: "removed" }).where(eq(mcpServer.id, server.id));
    await db.update(mcpServerAssignment).set({ state: "removed" }).where(eq(mcpServerAssignment.serverId, server.id));
    const id = cuid();
    await db.insert(mcpServerChange).values({ id, organizationId, serverId: server.id, name: server.name, kind: "remove", summary, status: "applied", tofu: true, requestedByUserId: actor.userId, createdAt: now });
    return { changeId: id };
  }
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  return propose(organizationId, actor, box, { kind: "remove", name: server.name, serverId: server.id, vmId: null, summary }, { agents: [] }, undefined, now);
}

export async function runAssignMcpServer(organizationId: string, actor: Actor, input: AssignMcpServerInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const server = await loadServer(organizationId, input.serverId);
  if (server.state === "pending" || server.state === "failed") throw new ORPCError("BAD_REQUEST", { message: "This server isn’t on the firewall yet. Wait for it to finish, then try again." });
  const agent = await loadAgent(organizationId, input.vmId);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const existing = await db.query.mcpServerAssignment.findFirst({ where: and(eq(mcpServerAssignment.vmId, agent.id), eq(mcpServerAssignment.serverId, server.id)) });
  const live = !!existing && existing.state !== "removed";
  const name = agentRef(agent).name;
  if (input.on && live) throw new ORPCError("CONFLICT", { message: `${name} already has this server.` });
  if (!input.on && !live) throw new ORPCError("NOT_FOUND", { message: `${name} does not have this server.` });
  if (input.on) {
    await db
      .insert(mcpServerAssignment)
      .values({ id: existing?.id ?? cuid(), organizationId, vmId: agent.id, serverId: server.id, state: "pending" })
      .onConflictDoUpdate({ target: [mcpServerAssignment.vmId, mcpServerAssignment.serverId], set: { state: "pending", lastError: null } });
  }
  const kind: McpServerChangeKind = input.on ? "assign" : "unassign";
  const summary = summarizeMcpChange(kind, server.name, server.url, { agentName: name });
  return propose(organizationId, actor, box, { kind, name: server.name, serverId: server.id, vmId: agent.id, summary }, { agents: [agentRef(agent)] }, undefined, now);
}

/** Read the tool list again. Changes nothing a code guards: no code. */
export async function runRefreshMcpServerTools(organizationId: string, actor: Actor, serverId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const server = await loadServer(organizationId, serverId);
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (!open.some((c) => c.action === "mcpservers.tools" && c.payload.name === server.name)) {
    await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "mcpservers.tools", payload: { name: server.name }, requestedByUserId: actor.userId, now });
  }
  return { ok: true };
}

/**
 * Ask the firewall for its own view of the servers: the console catches up with what it changed by
 * itself (a template gave a server, a sign-in ended). Changes nothing: no code.
 */
export async function runReadMcpServers(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (!open.some((c) => c.action === "mcpservers.read")) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "mcpservers.read", payload: {}, requestedByUserId: actor.userId, now });
  return { ok: true };
}

// ---- confirm / cancel ----

export async function runConfirmMcpServerChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const change = await db.query.mcpServerChange.findFirst({ where: and(eq(mcpServerChange.id, changeId), eq(mcpServerChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (change.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t waiting for a code." });
  if (change.expiresAt && change.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(change, now);
    throw new ORPCError("BAD_REQUEST", { message: "The code expired. Start the change again." });
  }
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "mcpservers.confirm" && c.payload.changeId === changeId)) throw new ORPCError("CONFLICT", { message: "The firewall is still checking the previous code." });
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "mcpservers.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

export async function runCancelMcpServerChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const change = await db.query.mcpServerChange.findFirst({ where: and(eq(mcpServerChange.id, changeId), eq(mcpServerChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (!OPEN_STATUSES.includes(change.status)) return { ok: true };
  await db.update(mcpServerChange).set({ status: "cancelled" }).where(eq(mcpServerChange.id, changeId));
  await settleRowsAfter(change, "cancelled", null);
  const box = await findOrgMitmBox(organizationId);
  if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "mcpservers.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  await emit({ type: "mcp_server.cancelled", organizationId, actorUserId: actor.userId, payload: { changeId, kind: change.kind, name: change.name, summary: change.summary, vmId: change.vmId } });
  return { ok: true };
}

// ---- the OAuth callback relay ----

/**
 * The server's sign-in sent the person back to `/oauth/callback`. The firewall holds the PKCE
 * verifier and the client secret, so this only carries `state` and `code` to it; the caller must be
 * a member of the organization that started it who may manage integrations.
 */
export async function runMcpOauthCallback(
  input: { state: string; code: string | null; error: string | null },
  session: { organizationId: string; userId: string; memberRole: string } | null,
  now: Date = new Date(),
): Promise<{ ok: boolean; changeId: string | null; message: string }> {
  const change = await db.query.mcpServerChange.findFirst({ where: eq(mcpServerChange.oauthState, input.state) });
  if (!change) return { ok: false, changeId: null, message: "This sign-in is no longer waiting. Start it again from the Integrations page." };
  if (change.status !== "awaiting_authorization") return { ok: false, changeId: change.id, message: change.status === "applied" ? "This server is already signed in." : "This sign-in is no longer waiting. Start it again." };
  if (!session || session.organizationId !== change.organizationId || !canManage(session.memberRole)) {
    return { ok: false, changeId: change.id, message: "Sign in to ControlClaw in this browser, with the organization that started the connection, to finish it." };
  }
  const box = await findOrgMitmBox(change.organizationId);
  if (!box) return { ok: false, changeId: change.id, message: "Your firewall isn’t available. Start again once it’s back." };
  await queueFirewallCommand({
    organizationId: change.organizationId,
    mitmVmId: box.id,
    action: "mcpservers.callback",
    payload: { changeId: change.id, state: input.state, ...(input.error ? { error: input.error.slice(0, 200) } : {}) },
    ...(input.code ? { secret: { code: input.code } } : {}),
    now,
  });
  return { ok: true, changeId: change.id, message: "Finishing the sign-in on your firewall…" };
}

// ---- boxes coming up, and going away ----

/** Ask the firewall to re-push an agent's servers when its box reports ready. */
export async function queueMcpServerPush(agent: Pick<VmRow, "id" | "organizationId">): Promise<void> {
  const has = await db.query.mcpServerAssignment.findFirst({ where: and(eq(mcpServerAssignment.vmId, agent.id), inArray(mcpServerAssignment.state, ["active", "pending", "failed"])), columns: { id: true } });
  if (!has) return;
  const box = await findOrgMitmBox(agent.organizationId);
  if (box?.access?.mcpServers !== true) return;
  await queueFirewallCommand({ organizationId: agent.organizationId, mitmVmId: box.id, action: "mcpservers.push", payload: { vmId: agent.id } });
}

/** An agent was deleted: off every server's list on the firewall, with no code (it only takes access away). */
export async function queueMcpServerForget(agent: Pick<VmRow, "id" | "organizationId">): Promise<void> {
  const box = await findOrgMitmBox(agent.organizationId);
  if (box?.access?.mcpServers !== true) return;
  await queueFirewallCommand({ organizationId: agent.organizationId, mitmVmId: box.id, action: "mcpservers.forget", payload: { vmId: agent.id } });
}

// ---- results from the firewall ----

type Outcome = "applied" | "failed" | "cancelled" | "expired";

/** The firewall's public view of one server (`publicServer` there), applied to its row. */
async function applyServerData(serverId: string, s: Record<string, unknown> | null): Promise<void> {
  if (!s) return;
  const set: Partial<typeof mcpServer.$inferInsert> = {};
  if (s.state === "active" || s.state === "reauth_required" || s.state === "failed") set.state = s.state;
  if ("lastError" in s) set.lastError = typeof s.lastError === "string" ? s.lastError : null;
  if (typeof s.serverName === "string") set.serverName = s.serverName.slice(0, 120);
  if (Array.isArray(s.tools)) set.tools = cleanTools(s.tools);
  if (typeof s.toolsAt === "string") set.toolsAt = new Date(s.toolsAt);
  const oauth = s.oauth as { issuer?: unknown; account?: unknown } | null | undefined;
  if (oauth && typeof oauth.issuer === "string") set.oauthIssuer = oauth.issuer.slice(0, 300);
  if (oauth && "account" in oauth) set.oauthAccount = typeof oauth.account === "string" ? oauth.account.slice(0, 120) : null;
  if (Object.keys(set).length) await db.update(mcpServer).set(set).where(eq(mcpServer.id, serverId));
}

/**
 * The firewall's own list, applied here. It is the owner: a server it no longer has goes, a state it
 * changed shows on the card, and an agent it gave a server to (a template's `managed: true` step,
 * under the apply's code) gets its row.
 */
async function reconcileFromFirewall(organizationId: string, live: Array<Record<string, unknown>>): Promise<void> {
  const byName = new Map(live.filter((s) => typeof s.name === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(s.name as string)).map((s) => [s.name as string, s]));
  // A server the firewall holds and nothing here lists (a change settled here before the firewall
  // answered): listed again, so it can be seen, given and removed.
  const known = new Set((await db.query.mcpServer.findMany({ where: and(eq(mcpServer.organizationId, organizationId), ne(mcpServer.state, "removed")), columns: { name: true } })).map((r) => r.name));
  for (const [name, l] of byName) {
    if (known.has(name) || typeof l.url !== "string") continue;
    const auth = l.auth === "header" || l.auth === "oauth" ? l.auth : "none";
    await db
      .insert(mcpServer)
      .values({ id: cuid(), organizationId, name, url: l.url.slice(0, 500), auth, headerName: typeof l.headerName === "string" ? l.headerName : null, state: "active" })
      .onConflictDoNothing();
  }
  const rows = await db.query.mcpServer.findMany({ where: and(eq(mcpServer.organizationId, organizationId), inArray(mcpServer.state, ["active", "reauth_required"])) });
  const agents = new Set((await listAgents(organizationId)).map((a) => a.id));
  for (const row of rows) {
    const l = byName.get(row.name);
    if (!l) {
      await db.update(mcpServer).set({ state: "removed", lastError: "Your firewall no longer has this server." }).where(eq(mcpServer.id, row.id));
      await db.update(mcpServerAssignment).set({ state: "removed" }).where(eq(mcpServerAssignment.serverId, row.id));
      continue;
    }
    await applyServerData(row.id, l);
    const holders = new Set((Array.isArray(l.agents) ? l.agents : []).filter((v): v is string => typeof v === "string" && agents.has(v)));
    const existing = await db.query.mcpServerAssignment.findMany({ where: eq(mcpServerAssignment.serverId, row.id) });
    for (const a of existing) {
      if (a.state === "pending") continue;
      if (holders.has(a.vmId) && a.state === "removed") await db.update(mcpServerAssignment).set({ state: "active", lastError: null }).where(eq(mcpServerAssignment.id, a.id));
      if (!holders.has(a.vmId) && a.state !== "removed") await db.update(mcpServerAssignment).set({ state: "removed" }).where(eq(mcpServerAssignment.id, a.id));
    }
    for (const vmId of holders) {
      if (!existing.some((a) => a.vmId === vmId)) await db.insert(mcpServerAssignment).values({ id: cuid(), organizationId, vmId, serverId: row.id, state: "active" }).onConflictDoNothing();
    }
  }
}

/** Only what the console shows, cut to size, from a list the firewall read off the server. */
export function cleanTools(raw: unknown[]): McpServerTool[] {
  const out: McpServerTool[] = [];
  for (const t of raw.slice(0, 500)) {
    if (!t || typeof t !== "object") continue;
    const r = t as Record<string, unknown>;
    if (typeof r.name !== "string" || !r.name) continue;
    const a = (r.annotations && typeof r.annotations === "object" ? r.annotations : {}) as Record<string, unknown>;
    const annotations: McpServerTool["annotations"] = {};
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) if (typeof a[k] === "boolean") annotations[k] = a[k] as boolean;
    if (typeof a.title === "string") annotations.title = a.title.slice(0, 120);
    out.push({ name: r.name.slice(0, 128), title: typeof r.title === "string" ? r.title.slice(0, 120) : null, description: typeof r.description === "string" ? r.description.slice(0, 500) : null, annotations });
  }
  return out;
}

async function settleRowsAfter(change: ChangeRow, outcome: Outcome, data: Record<string, unknown> | null): Promise<void> {
  if (!change.serverId) return;
  const server = await db.query.mcpServer.findFirst({ where: eq(mcpServer.id, change.serverId) });
  if (!server) return;
  const applied = new Set(Array.isArray(data?.applied) ? (data!.applied as string[]) : []);
  const failed = new Map((Array.isArray(data?.failed) ? (data!.failed as Array<{ vmId: string; error: string }>) : []).map((f) => [f.vmId, f.error]));

  if (outcome === "applied") {
    if (change.kind === "remove") {
      await db.update(mcpServer).set({ state: "removed" }).where(eq(mcpServer.id, server.id));
      await db.update(mcpServerAssignment).set({ state: "removed" }).where(eq(mcpServerAssignment.serverId, server.id));
      return;
    }
    if (server.state === "removed") return;
    await applyServerData(server.id, (data?.server as Record<string, unknown> | undefined) ?? null);
    if (change.kind === "add" || change.kind === "replace" || change.kind === "reconnect") await db.update(mcpServer).set({ state: "active", lastError: null }).where(and(eq(mcpServer.id, server.id), ne(mcpServer.state, "removed")));
  } else if (outcome === "failed") {
    if (change.kind === "add") await db.update(mcpServer).set({ state: "failed", lastError: change.error ?? "The firewall couldn’t add this server" }).where(eq(mcpServer.id, server.id));
    else if (change.kind === "replace" || change.kind === "reconnect") await db.update(mcpServer).set({ lastError: change.error ?? "Not applied" }).where(eq(mcpServer.id, server.id));
  } else if (server.state === "pending" && change.kind === "add") {
    // Never applied: leave nothing half set up.
    await db.update(mcpServer).set({ state: "removed" }).where(eq(mcpServer.id, server.id));
  }

  const where = (vmId: string) => and(eq(mcpServerAssignment.vmId, vmId), eq(mcpServerAssignment.serverId, server.id));
  const named = change.vmId ? [change.vmId] : [...new Set([...applied, ...failed.keys()])];
  const touched = named.length ? named : (await db.query.mcpServerAssignment.findMany({ where: eq(mcpServerAssignment.serverId, server.id), columns: { vmId: true } })).map((a) => a.vmId);
  for (const vmId of touched) {
    if (outcome === "applied") {
      if (change.kind === "unassign") await db.update(mcpServerAssignment).set({ state: "removed" }).where(where(vmId));
      else if (failed.has(vmId)) await db.update(mcpServerAssignment).set({ state: "failed", lastError: failed.get(vmId) ?? "not applied" }).where(where(vmId));
      else await db.update(mcpServerAssignment).set({ state: "active", lastError: null }).where(and(where(vmId), ne(mcpServerAssignment.state, "removed")));
    } else if (outcome === "failed") {
      await db.update(mcpServerAssignment).set({ state: "failed", lastError: change.error ?? "not applied" }).where(and(where(vmId), eq(mcpServerAssignment.state, "pending")));
    } else {
      await db.update(mcpServerAssignment).set({ state: "removed" }).where(and(where(vmId), eq(mcpServerAssignment.state, "pending")));
    }
  }
}

/**
 * A `mcpservers.*` command settled on the firewall's heartbeat. Never throws: a settle that cannot
 * be written is a log line, not the organization's control channel (`recordFirewallHeartbeat`).
 */
export async function onMcpServerCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  try {
    await settleResult(box, row);
  } catch (error) {
    console.error("[mcp-servers] could not settle a command result", { boxId: box.id, commandId: row.id, action: row.action, error });
  }
}

async function settleResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  if (row.action === "mcpservers.read") {
    if (result?.ok && Array.isArray(data.servers)) await reconcileFromFirewall(box.organizationId, data.servers as Array<Record<string, unknown>>);
    return;
  }
  if (row.action === "mcpservers.tools") {
    const s = data.server as Record<string, unknown> | undefined;
    const name = typeof row.payload.name === "string" ? row.payload.name : null;
    if (!name) return;
    const server = await db.query.mcpServer.findFirst({ where: and(eq(mcpServer.organizationId, box.organizationId), eq(mcpServer.name, name), ne(mcpServer.state, "removed")) });
    if (!server) return;
    if (s) await applyServerData(server.id, s);
    if (!result?.ok) await db.update(mcpServer).set({ lastError: result?.message || "Couldn’t load the tools" }).where(eq(mcpServer.id, server.id));
    return;
  }
  if (row.action === "mcpservers.push" || row.action === "mcpservers.forget") {
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : null;
    if (!vmId) return;
    const where = and(eq(mcpServerAssignment.vmId, vmId), ne(mcpServerAssignment.state, "removed"));
    if (row.action === "mcpservers.forget") return void (await db.update(mcpServerAssignment).set({ state: "removed" }).where(where));
    const failed = Array.isArray(data.failed) ? (data.failed as Array<{ error: string }>) : [];
    // A row still waiting for its own change (a code) is that change's to settle, not a push's.
    const settled = and(where, ne(mcpServerAssignment.state, "pending"));
    if (result?.ok && failed.length === 0) await db.update(mcpServerAssignment).set({ state: "active", lastError: null }).where(settled);
    else await db.update(mcpServerAssignment).set({ state: "failed", lastError: failed[0]?.error ?? result?.message ?? "not applied" }).where(settled);
    return;
  }

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.mcpServerChange.findFirst({ where: and(eq(mcpServerChange.id, changeId), eq(mcpServerChange.organizationId, box.organizationId)) });
  if (!change) return;
  if (!OPEN_STATUSES.includes(change.status)) {
    // Cancelled or expired here, but the firewall did it anyway (it had taken the change already):
    // its own list is the truth, so ask for it and catch up.
    if (status === "applied") await queueFirewallCommand({ organizationId: box.organizationId, mitmVmId: box.id, action: "mcpservers.read", payload: {} }).catch(() => undefined);
    return;
  }

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof mcpServerChange.$inferInsert> = { summary };
  let outcome: Outcome | null = null;
  switch (status) {
    case "applied": {
      set.status = "applied";
      set.tofu = data.tofu === true;
      const perAgent = Array.isArray(data.failed) ? (data.failed as Array<{ error: string }>).map((f) => f.error) : [];
      set.error = perAgent.length ? perAgent.join("; ") : null;
      outcome = "applied";
      break;
    }
    case "awaiting_code":
      set.status = "awaiting_code";
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
      set.expiresAt = typeof data.expiresAt === "string" || typeof data.expiresAt === "number" ? new Date(data.expiresAt) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      break;
    case "awaiting_authorization":
      set.status = "awaiting_authorization";
      set.oauthUrl = typeof data.authorizationUrl === "string" && data.authorizationUrl.startsWith("https://") ? data.authorizationUrl : null;
      set.oauthState = typeof data.state === "string" ? data.state : null;
      set.tofu = data.tofu === true;
      set.oauthStartedAt = new Date();
      if (!set.oauthUrl || !set.oauthState) {
        set.status = "failed";
        set.error = "Your firewall didn’t return a sign-in link.";
        outcome = "failed";
      }
      break;
    case "invalid_code": {
      const left = typeof data.attemptsLeft === "number" ? data.attemptsLeft : 0;
      set.attemptsLeft = left;
      if (left <= 0) {
        set.status = "failed";
        set.error = "Too many wrong codes. Start the change again.";
        outcome = "failed";
      }
      break;
    }
    case "expired":
      set.status = "expired";
      set.error = result?.message || "The code expired";
      outcome = "expired";
      break;
    case "cancelled":
      set.status = "cancelled";
      outcome = "cancelled";
      break;
    default:
      set.status = "failed";
      set.error = result?.message || "The firewall couldn’t apply this change";
      outcome = "failed";
  }
  await db.update(mcpServerChange).set(set).where(eq(mcpServerChange.id, change.id));
  if (!outcome) return;
  await settleRowsAfter({ ...change, ...set } as ChangeRow, outcome, data);
  if (outcome === "applied" || outcome === "failed") {
    await emit({
      type: outcome === "applied" ? "mcp_server.applied" : "mcp_server.failed",
      organizationId: box.organizationId,
      actorUserId: change.requestedByUserId,
      payload: { changeId: change.id, vmId: change.vmId, kind: change.kind, name: change.name, summary, sentVia: set.sentVia ?? change.sentVia, tofu: set.tofu ?? false, error: set.error ?? null },
    });
  }
}
