import "server-only";
import { oauthRedirectUri } from "./oauth-redirect";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import {
  connectorAssignment,
  connectorChange,
  connectorConnection,
  type ConnectorAuthType,
  type ConnectorChangeKind,
  type ConnectorChangeStatus,
} from "@/lib/db/schema/connectors";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { findOrgMitmBox, listOpenCommands, queueFirewallCommand, type FirewallCommandRow } from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import { applyConnectorGuides } from "./connector-guides";
import { catalogProvider, pinnedSetup, serviceName } from "./connector-catalog";
import {
  CONNECTOR_CHANGE_STUCK_MS,
  CONNECTOR_OAUTH_TTL_MS,
  fieldsOf,
  plainKeysOf,
  secretKeysOf,
  type AgentConnectorsView,
  type AssignInput,
  type ConnectInput,
  type ConnectorAuthDescriptor,
  type ConnectorChangeView,
  type ConnectorConnectionView,
  type ConnectorFirewallView,
  type ConnectorSetupView,
  type ConnectorsView,
  type OauthConnectInput,
  type ReplaceInput,
} from "./connectors.schema";

/**
 * App integrations, control-plane side (apps/saas/docs/features/integrations.md).
 *
 * The console collects a credential and hands it to the org's firewall as a `connectors.propose`
 * command. The firewall passes it to OpenConnector, which is the only process that ever holds it,
 * decides whether the change needs a confirmation code (it does once anyone is approved to talk
 * to any agent of the org), sends the code through that agent, mints each agent's runtime token
 * and pushes the MCP entry to its box. What comes back through the heartbeat updates the rows
 * here.
 *
 * Deliberately absent: any route that reads a credential back, and any route that mints a token.
 * `connectors.read` is a fixed two-kind enum and returns labels and states, and the firewall
 * computes every token's grant from its own store. A compromised control plane can propose a
 * change and, once anyone is approved, cannot confirm one.
 */

type VmRow = typeof vm.$inferSelect;
type ChangeRow = typeof connectorChange.$inferSelect;
type ConnectionRow = typeof connectorConnection.$inferSelect;
type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: ConnectorChangeStatus[] = ["queued", "awaiting_code", "awaiting_authorization"];

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageIntegrations");
}

function requireManage(actor: Actor): void {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
}

export { oauthRedirectUri };

async function loadAgent(organizationId: string, vmId: string): Promise<VmRow & { displayName: string | null }> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  return { ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null };
}

async function listAgents(organizationId: string): Promise<Array<VmRow & { displayName: string | null }>> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map((row) => ({ ...row, displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null }));
}

function agentRef(agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "privateIp"> & { displayName?: string | null }) {
  return { vmId: agent.id, name: agent.displayName || agent.name, hostname: agentHostname(agent), privateIp: agent.privateIp ?? null };
}

function changeView(row: ChangeRow, now: Date): ConnectorChangeView {
  return {
    id: row.id,
    vmId: row.vmId,
    connectionId: row.connectionId,
    service: row.service,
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
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > CONNECTOR_CHANGE_STUCK_MS,
  };
}

function connectionView(row: ConnectionRow, agents: ConnectorConnectionView["agents"]): ConnectorConnectionView {
  return {
    id: row.id,
    service: row.service,
    serviceName: serviceName(row.service),
    home: catalogProvider(row.service)?.home,
    icon: catalogProvider(row.service)?.icon,
    authType: row.authType,
    label: row.label,
    accountLabel: row.accountLabel,
    state: row.state,
    runtimeState: row.runtimeState,
    lastError: row.lastError,
    agents,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function firewallView(box: VmRow | null | undefined, now: Date): ConnectorFirewallView {
  return {
    state: (!box ? "inactive" : box.status === "running" ? "active" : "starting") as ConnectorFirewallView["state"],
    reachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
    supported: !!box?.connectorsSeenAt,
  };
}

// ---- the change in flight ----

/** Whether a queued change has waited too long for the firewall, and for what. */
async function staleCommandError(row: ChangeRow, now: Date): Promise<string | null> {
  const command = row.commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  return command?.sentAt ? "Your firewall received this but never reported back. Try again." : "Your firewall never received this. Try again.";
}

/**
 * A change whose code ran out, whose sign-in was never finished, or whose command the firewall
 * never picked up is expired here, and its rows settled with it. Read-driven, no cron.
 */
async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "awaiting_authorization" && now.getTime() - row.createdAt.getTime() > CONNECTOR_OAUTH_TTL_MS) error = "The sign-in wasn’t finished in time";
  else if (row.status === "queued") error = await staleCommandError(row, now);
  if (!error) return row;
  // Claim it before settling: the firewall's own beat asks this too, so two callers routinely
  // find the same change due at the same moment and `settleRowsAfter` is not idempotent.
  const claimed = await db
    .update(connectorChange)
    .set({ status: "expired", error })
    .where(and(eq(connectorChange.id, row.id), inArray(connectorChange.status, OPEN_STATUSES)))
    .returning({ id: connectorChange.id });
  const expired = { ...row, status: "expired" as const, error };
  if (!claimed.length) return expired;
  await settleRowsAfter(expired, "expired", null);
  return expired;
}

async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.connectorChange.findMany({
    where: and(eq(connectorChange.organizationId, organizationId), inArray(connectorChange.status, OPEN_STATUSES)),
    orderBy: [desc(connectorChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

/** Asking this is also what clears a change nobody ever picked up; the firewall's beat asks it. */
export async function hasOpenConnectorChange(organizationId: string, now: Date = new Date()): Promise<boolean> {
  return !!(await openChange(organizationId, now));
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "App connections are stored on your firewall, and it isn’t running yet." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t accept changes. Try again once it’s back online." });
  }
  if (!box.connectorsSeenAt) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall doesn’t have the app connector yet. Update it from the Firewall page." });
  }
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "Another app connection change is in progress. Finish or cancel it first." });
  }
}

// ---- reads ----

async function assignmentsByConnection(organizationId: string): Promise<Map<string, ConnectorConnectionView["agents"]>> {
  const rows = await db.query.connectorAssignment.findMany({
    where: and(eq(connectorAssignment.organizationId, organizationId), ne(connectorAssignment.state, "removed")),
    with: { vm: { columns: { id: true, name: true, status: true }, with: { config: { columns: { metadata: true } } } } },
  });
  const map = new Map<string, ConnectorConnectionView["agents"]>();
  for (const r of rows) {
    if (!r.vm || r.vm.status === "deleting") continue;
    const name = (r.vm.config?.metadata as { displayName?: string } | null)?.displayName || r.vm.name;
    const list = map.get(r.connectionId) ?? [];
    list.push({ vmId: r.vmId, name, state: r.state, lastError: r.lastError });
    map.set(r.connectionId, list);
  }
  return map;
}

export async function runListConnectors(organizationId: string, memberRole: string, now: Date = new Date()): Promise<ConnectorsView> {
  const [box, connections, assignments, agents, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.connectorConnection.findMany({
      where: and(eq(connectorConnection.organizationId, organizationId), ne(connectorConnection.state, "removed")),
      orderBy: [asc(connectorConnection.createdAt)],
    }),
    assignmentsByConnection(organizationId),
    listAgents(organizationId),
    openChange(organizationId, now),
    db.query.connectorChange.findMany({ where: eq(connectorChange.organizationId, organizationId), orderBy: [desc(connectorChange.createdAt)], limit: 10 }),
  ]);
  const counts = new Map<string, number>();
  for (const [connectionId, list] of assignments) for (const a of list) counts.set(a.vmId, (counts.get(a.vmId) ?? 0) + (connectionId ? 1 : 0));
  return {
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    connections: connections.map((c) => connectionView(c, assignments.get(c.id) ?? [])),
    agents: agents.map((a) => ({ vmId: a.id, name: a.name, displayName: a.displayName, status: a.status, connections: counts.get(a.id) ?? 0 })),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
    oauthRedirectUri: oauthRedirectUri(),
  };
}

export async function runListAgentConnectors(organizationId: string, vmId: string, memberRole: string, now: Date = new Date()): Promise<AgentConnectorsView> {
  const agent = await loadAgent(organizationId, vmId);
  const [box, connections, assignments, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    db.query.connectorConnection.findMany({
      where: and(eq(connectorConnection.organizationId, organizationId), ne(connectorConnection.state, "removed")),
      orderBy: [asc(connectorConnection.createdAt)],
    }),
    assignmentsByConnection(organizationId),
    openChange(organizationId, now),
    db.query.connectorChange.findMany({
      where: and(eq(connectorChange.organizationId, organizationId), eq(connectorChange.vmId, vmId)),
      orderBy: [desc(connectorChange.createdAt)],
      limit: 8,
    }),
  ]);
  return {
    vm: { id: agent.id, name: agent.name, displayName: agent.displayName, status: agent.status },
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    connections: connections.map((c) => {
      const holders = assignments.get(c.id) ?? [];
      return { ...connectionView(c, holders), assigned: holders.some((h) => h.vmId === vmId) };
    }),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
  };
}

export async function runGetConnectorChange(organizationId: string, changeId: string, now = new Date()): Promise<ConnectorChangeView> {
  const row = await db.query.connectorChange.findFirst({ where: and(eq(connectorChange.id, changeId), eq(connectorChange.organizationId, organizationId)) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  return changeView(await expireIfDue(row, now), now);
}

/**
 * What a connect dialog needs, from the pinned catalog.
 *
 * This is the output of the runtime's own `GET /v1/providers/:service/setup`, captured at the
 * version we pin (`scripts/gen-connector-catalog.ts`) — the endpoint exists precisely because a
 * host should be able to build its own form, and its answer holds no saved value, so reading a
 * pinned copy is the same data without a five-second round trip through the command queue for
 * every dialog. The live parts of that answer are `oauthClient.configured` and its
 * `missingFields`, and those we know from our own rows: an OAuth client only ever gets to the
 * firewall through a change of ours.
 *
 * Behind the manage permission even though the descriptor itself is public: only someone who can
 * connect an app has a reason to ask, and `oauthClient.configured` is organisation state.
 */
export async function runGetSetup(organizationId: string, service: string, memberRole: string): Promise<ConnectorSetupView> {
  requireManage({ userId: "", memberRole });
  const provider = catalogProvider(service);
  if (!provider) throw new ORPCError("NOT_FOUND", { message: "That app isn’t in this version’s catalog." });
  // Our own setup guides go on here, never into the generated `connector-setup.json`: that file
  // is regenerated from the pinned runtime whenever the catalog version moves.
  const auth = applyConnectorGuides(service, (await pinnedSetup(service)) as ConnectorAuthDescriptor[]);
  const configured = await db.query.connectorConnection.findFirst({
    where: and(eq(connectorConnection.organizationId, organizationId), eq(connectorConnection.service, service), eq(connectorConnection.authType, "oauth2"), ne(connectorConnection.state, "removed")),
    columns: { id: true },
  });
  const hasOauth = auth.some((a) => a.type === "oauth2");
  return {
    service,
    serviceName: provider.name,
    auth,
    oauthClient: hasOauth
      ? { configured: !!configured, expectedRedirectUri: oauthRedirectUri(), missingFields: configured ? [] : ["clientId", "clientSecret"] }
      : null,
  };
}

// ---- proposing ----

/** Provisional summary until the firewall's own arrives (`summarizeConnector` on the firewall). */
export function summarizeChange(kind: ConnectorChangeKind, service: string, d: { label?: string | null; agentName?: string | null; agents?: number }): string {
  const name = serviceName(service);
  const named = d.label ? `${name} (${d.label})` : name;
  const on = d.agentName ? ` to ${d.agentName}` : d.agents && d.agents > 1 ? ` to ${d.agents} agents` : "";
  switch (kind) {
    case "connect":
    case "oauth_connect":
      return `Connect ${named}${on}`;
    case "replace":
      return `Replace the credentials of ${named}`;
    case "oauth_reconnect":
      return `Sign in to ${named} again`;
    case "remove":
      return `Remove ${named} from the organization`;
    case "assign":
      return `Let ${d.agentName ?? "the agent"} use ${named}`;
    case "unassign":
      return `Stop ${d.agentName ?? "the agent"} using ${named}`;
  }
}

async function insertChange(
  organizationId: string,
  actor: Actor | null,
  input: { kind: ConnectorChangeKind; service: string; connectionId: string | null; vmId: string | null; summary: string },
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.insert(connectorChange).values({
    id,
    organizationId,
    vmId: input.vmId,
    connectionId: input.connectionId,
    service: input.service,
    kind: input.kind,
    summary: input.summary,
    status: "queued",
    requestedByUserId: actor?.userId ?? null,
    createdAt: now,
  });
  return id;
}

async function queueProposal(
  organizationId: string,
  boxId: string,
  changeId: string,
  payload: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  actor: Actor | null,
  now: Date,
): Promise<void> {
  const command = await queueFirewallCommand({ organizationId, mitmVmId: boxId, action: "connectors.propose", payload, secret, requestedByUserId: actor?.userId ?? null, now });
  await db.update(connectorChange).set({ commandId: command.id, status: "queued" }).where(eq(connectorChange.id, changeId));
  const row = await db.query.connectorChange.findFirst({ where: eq(connectorChange.id, changeId), columns: { summary: true } });
  await emit({
    type: "connector.proposed",
    organizationId,
    actorUserId: actor?.userId,
    payload: { changeId, kind: payload.kind, service: payload.service, summary: row?.summary, vmId: Array.isArray(payload.agents) && payload.agents.length === 1 ? (payload.agents[0] as { vmId: string }).vmId : null },
  });
}

/** The fields of a form split the way the command carries them: secrets encrypted, the rest plain. */
async function splitFields(service: string, authType: ConnectorAuthType | "oauth2", secrets: Record<string, string>, extra: Record<string, string>) {
  const descriptors = (await pinnedSetup(service)) as ConnectorAuthDescriptor[];
  const descriptor = descriptors.find((a) => a.type === authType);
  if (!descriptor) throw new ORPCError("BAD_REQUEST", { message: `${serviceName(service)} does not accept those credentials.` });
  const secretKeys = new Set(secretKeysOf(descriptor));
  const plainKeys = new Set(plainKeysOf(descriptor));
  const unknown = [...Object.keys(secrets), ...Object.keys(extra)].find((k) => !secretKeys.has(k) && !plainKeys.has(k));
  if (unknown) throw new ORPCError("BAD_REQUEST", { message: `${serviceName(service)} has no field called ${unknown}.` });
  // A field the provider marks secret must never travel in the plain part, whatever the client
  // put it in; and a required field that is missing is refused here rather than by the provider.
  const secretPart: Record<string, string> = {};
  const plainPart: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...extra, ...secrets })) {
    if (!v) continue;
    if (secretKeys.has(k)) secretPart[k] = v;
    else plainPart[k] = v;
  }
  const missing = fieldsOf(descriptor).find((f) => f.required && !secretPart[f.key] && !plainPart[f.key]);
  if (missing) throw new ORPCError("BAD_REQUEST", { message: `${missing.label} is required.` });
  return { secretPart, plainPart };
}

/**
 * Hand a credential to the firewall. It rides the command's encrypted part and is wiped when the
 * firewall picks the command up; the rows here never see it, and nothing keeps a hint of it —
 * OpenConnector reads the provider-side account back itself and that label is what the card shows.
 */
export async function runConnect(organizationId: string, actor: Actor, input: ConnectInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const provider = catalogProvider(input.service);
  if (!provider) throw new ORPCError("NOT_FOUND", { message: "That app isn’t in this version’s catalog." });
  if (!provider.authTypes.includes(input.authType)) throw new ORPCError("BAD_REQUEST", { message: `${provider.name} does not accept ${input.authType === "api_key" ? "an API key" : "custom credentials"}.` });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const { secretPart, plainPart } = await splitFields(input.service, input.authType, input.secrets, input.extra);
  const agents = await resolveAgents(organizationId, input.vmIds);

  const connectionId = cuid();
  await db.insert(connectorConnection).values({
    id: connectionId,
    organizationId,
    service: input.service,
    authType: input.authType,
    label: input.label ?? null,
    state: "pending",
  });
  for (const a of agents) {
    await db
      .insert(connectorAssignment)
      .values({ id: cuid(), organizationId, vmId: a.vmId, connectionId, state: "pending" })
      .onConflictDoUpdate({ target: [connectorAssignment.vmId, connectorAssignment.connectionId], set: { state: "pending", lastError: null } });
  }
  const summary = summarizeChange("connect", input.service, { label: input.label, agentName: agents.length === 1 ? agents[0].name : null, agents: agents.length });
  const changeId = await insertChange(organizationId, actor, { kind: "connect", service: input.service, connectionId, vmId: null, summary }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    {
      changeId,
      kind: "connect",
      service: input.service,
      serviceName: provider.name,
      label: input.label ?? null,
      extra: plainPart,
      agents,
    },
    { secret: input.authType === "api_key" ? { apiKey: secretPart.apiKey } : { values: secretPart } },
    actor,
    now,
  );
  return { changeId };
}

export async function runReplace(organizationId: string, actor: Actor, input: ReplaceInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const conn = await loadConnection(organizationId, input.connectionId);
  if (conn.authType === "oauth2") throw new ORPCError("BAD_REQUEST", { message: "Sign in to this app again instead of replacing its credentials." });
  if (!conn.runtimeId) throw new ORPCError("BAD_REQUEST", { message: "This app isn’t connected on the firewall yet. Wait for it to finish, then try again." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const { secretPart, plainPart } = await splitFields(conn.service, conn.authType, input.secrets, input.extra);
  const summary = summarizeChange("replace", conn.service, { label: conn.label });
  const changeId = await insertChange(organizationId, actor, { kind: "replace", service: conn.service, connectionId: conn.id, vmId: null, summary }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    { changeId, kind: "replace", service: conn.service, serviceName: serviceName(conn.service), connectionId: conn.runtimeId, label: conn.label, extra: plainPart, agents: [] },
    { secret: conn.authType === "api_key" ? { apiKey: secretPart.apiKey } : { values: secretPart } },
    actor,
    now,
  );
  return { changeId };
}

/**
 * Connect an OAuth provider with the customer's own OAuth app. The client id and secret go to
 * the firewall like any other credential; the firewall stores them in the runtime and starts the
 * authorization, and its reply carries the URL to send the person to.
 */
export async function runOauthConnect(organizationId: string, actor: Actor, input: OauthConnectInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const provider = catalogProvider(input.service);
  if (!provider) throw new ORPCError("NOT_FOUND", { message: "That app isn’t in this version’s catalog." });
  if (!provider.authTypes.includes("oauth2")) throw new ORPCError("BAD_REQUEST", { message: `${provider.name} does not use OAuth.` });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  // The whole client form, split by the provider's own descriptor: `clientId` and the plain
  // extras (a tenant, an instance URL, a subdomain) travel in the payload, `clientSecret` and any
  // secret extra (Google Ads' developer token) in the encrypted part.
  const { secretPart, plainPart } = await splitFields(input.service, "oauth2", input.clientFields, {});
  const { clientId, ...extra } = plainPart;
  const { clientSecret, ...extraSecret } = secretPart;
  if (!clientId || !clientSecret) throw new ORPCError("BAD_REQUEST", { message: `${provider.name} needs its OAuth app's client id and secret.` });
  const agents = await resolveAgents(organizationId, input.vmIds);

  const connectionId = cuid();
  await db.insert(connectorConnection).values({
    id: connectionId,
    organizationId,
    service: input.service,
    authType: "oauth2",
    label: input.label ?? null,
    state: "pending",
  });
  for (const a of agents) {
    await db
      .insert(connectorAssignment)
      .values({ id: cuid(), organizationId, vmId: a.vmId, connectionId, state: "pending" })
      .onConflictDoUpdate({ target: [connectorAssignment.vmId, connectorAssignment.connectionId], set: { state: "pending", lastError: null } });
  }
  const summary = summarizeChange("oauth_connect", input.service, { label: input.label, agentName: agents.length === 1 ? agents[0].name : null, agents: agents.length });
  const changeId = await insertChange(organizationId, actor, { kind: "oauth_connect", service: input.service, connectionId, vmId: null, summary }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    {
      changeId,
      kind: "oauth_connect",
      service: input.service,
      serviceName: provider.name,
      label: input.label ?? null,
      clientId,
      extra,
      authorizationOptionIds: input.authorizationOptionIds,
      agents,
    },
    { secret: { clientSecret, ...(Object.keys(extraSecret).length ? { extraSecret } : {}) } },
    actor,
    now,
  );
  return { changeId };
}

/** Sign in to an OAuth connection again (its token expired, or its scopes changed). */
export async function runOauthReconnect(organizationId: string, actor: Actor, connectionId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const conn = await loadConnection(organizationId, connectionId);
  if (conn.authType !== "oauth2" || !conn.runtimeId) throw new ORPCError("BAD_REQUEST", { message: "This app doesn’t use OAuth." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const summary = summarizeChange("oauth_reconnect", conn.service, { label: conn.label });
  const changeId = await insertChange(organizationId, actor, { kind: "oauth_reconnect", service: conn.service, connectionId: conn.id, vmId: null, summary }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    { changeId, kind: "oauth_reconnect", service: conn.service, serviceName: serviceName(conn.service), connectionId: conn.runtimeId, label: conn.label, agents: [] },
    undefined,
    actor,
    now,
  );
  return { changeId };
}

export async function runRemoveConnection(organizationId: string, actor: Actor, connectionId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const conn = await loadConnection(organizationId, connectionId);
  // A connection with no runtime id never reached the firewall: the connect failed, or it is
  // still in flight. There is nothing there to delete, and asking the firewall to delete a
  // connection it has never heard of only fails — which used to leave the failed card on the
  // page with no way to clear it. Drop the rows and be done.
  if (!conn.runtimeId) {
    await db.update(connectorConnection).set({ state: "removed", lastError: null }).where(eq(connectorConnection.id, conn.id));
    await db.update(connectorAssignment).set({ state: "removed" }).where(eq(connectorAssignment.connectionId, conn.id));
    const id = await insertChange(organizationId, actor, { kind: "remove", service: conn.service, connectionId: conn.id, vmId: null, summary: summarizeChange("remove", conn.service, { label: conn.label }) }, now);
    await db.update(connectorChange).set({ status: "applied", tofu: true }).where(eq(connectorChange.id, id));
    await emit({ type: "connector.applied", organizationId, actorUserId: actor.userId, payload: { changeId: id, kind: "remove", service: conn.service, summary: summarizeChange("remove", conn.service, { label: conn.label }), tofu: true, error: null } });
    return { changeId: id };
  }
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const summary = summarizeChange("remove", conn.service, { label: conn.label });
  const changeId = await insertChange(organizationId, actor, { kind: "remove", service: conn.service, connectionId: conn.id, vmId: null, summary }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    { changeId, kind: "remove", service: conn.service, serviceName: serviceName(conn.service), connectionId: conn.runtimeId, label: conn.label, agents: [] },
    undefined,
    actor,
    now,
  );
  return { changeId };
}

/** Let an agent use one of the organization's connections, or take it away. */
export async function runAssign(organizationId: string, actor: Actor, input: AssignInput, now: Date = new Date()): Promise<{ changeId: string }> {
  requireManage(actor);
  const conn = await loadConnection(organizationId, input.connectionId);
  if (!conn.runtimeId) throw new ORPCError("BAD_REQUEST", { message: "This app isn’t connected on the firewall yet. Wait for it to finish, then try again." });
  const agent = await loadAgent(organizationId, input.vmId);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const existing = await db.query.connectorAssignment.findFirst({
    where: and(eq(connectorAssignment.vmId, agent.id), eq(connectorAssignment.connectionId, conn.id)),
  });
  const live = !!existing && existing.state !== "removed";
  if (input.on && live) throw new ORPCError("CONFLICT", { message: `${agent.displayName || agent.name} can already use this app.` });
  if (!input.on && !live) throw new ORPCError("NOT_FOUND", { message: `${agent.displayName || agent.name} does not use this app.` });
  const agentName = agent.displayName || agent.name;
  const kind: ConnectorChangeKind = input.on ? "assign" : "unassign";
  if (input.on) {
    await db
      .insert(connectorAssignment)
      .values({ id: existing?.id ?? cuid(), organizationId, vmId: agent.id, connectionId: conn.id, state: "pending" })
      .onConflictDoUpdate({ target: [connectorAssignment.vmId, connectorAssignment.connectionId], set: { state: "pending", lastError: null } });
  }
  const summary = summarizeChange(kind, conn.service, { label: conn.label, agentName });
  const changeId = await insertChange(organizationId, actor, { kind, service: conn.service, connectionId: conn.id, vmId: agent.id, summary }, now);
  await queueProposal(
    organizationId,
    box.id,
    changeId,
    { changeId, kind, service: conn.service, serviceName: serviceName(conn.service), connectionId: conn.runtimeId, label: conn.label, agents: [agentRef(agent)] },
    undefined,
    actor,
    now,
  );
  return { changeId };
}

async function loadConnection(organizationId: string, connectionId: string): Promise<ConnectionRow> {
  const row = await db.query.connectorConnection.findFirst({
    where: and(eq(connectorConnection.id, connectionId), eq(connectorConnection.organizationId, organizationId)),
  });
  if (!row || row.state === "removed") throw new ORPCError("NOT_FOUND", { message: "This app isn’t connected." });
  return row;
}

async function resolveAgents(organizationId: string, vmIds: string[]) {
  const unique = [...new Set(vmIds)];
  const agents = [];
  for (const id of unique) agents.push(agentRef(await loadAgent(organizationId, id)));
  return agents;
}

// ---- confirm / cancel ----

export async function runConfirmConnectorChange(organizationId: string, actor: Actor, changeId: string, code: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const change = await db.query.connectorChange.findFirst({ where: and(eq(connectorChange.id, changeId), eq(connectorChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (change.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t waiting for a code." });
  if (change.expiresAt && change.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(change, now);
    throw new ORPCError("BAD_REQUEST", { message: "The code expired. Start the change again." });
  }
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "connectors.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "The firewall is still checking the previous code." });
  }
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "connectors.confirm", payload: { changeId }, secret: { code }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

export async function runCancelConnectorChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const change = await db.query.connectorChange.findFirst({ where: and(eq(connectorChange.id, changeId), eq(connectorChange.organizationId, organizationId)) });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (!OPEN_STATUSES.includes(change.status)) return { ok: true };
  await db.update(connectorChange).set({ status: "cancelled" }).where(eq(connectorChange.id, changeId));
  await settleRowsAfter(change, "cancelled", null);
  const box = await findOrgMitmBox(organizationId);
  if (box) await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "connectors.cancel", payload: { changeId }, requestedByUserId: actor.userId, now });
  await emit({ type: "connector.cancelled", organizationId, actorUserId: actor.userId, payload: { changeId, kind: change.kind, service: change.service, summary: change.summary, vmId: change.vmId } });
  return { ok: true };
}

/** Ask the firewall for its own view of the connections, so the rows here catch up with it. */
export async function runRefreshConnectors(organizationId: string, actor: Actor, now: Date = new Date()): Promise<{ ok: true }> {
  requireManage(actor);
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "connectors.read")) return { ok: true };
  await queueFirewallCommand({ organizationId, mitmVmId: box.id, action: "connectors.read", payload: { kind: "connections" }, requestedByUserId: actor.userId, now });
  return { ok: true };
}

// ---- the OAuth callback relay ----

/**
 * The provider redirected the person's browser to us. The firewall has the state, the PKCE
 * verifier and the client secret, so all this does is carry `state` and `code` to the right
 * firewall through the queue; the code alone buys nothing, here or anywhere else.
 *
 * The state row is what routes it, and the caller must be a member of that organization who may
 * manage integrations — so a stolen `state` cannot be spent by a stranger to bind their own
 * provider account to somebody else's agents.
 */
export async function runOauthCallback(
  input: { state: string; code: string | null; error: string | null },
  session: { organizationId: string; userId: string; memberRole: string } | null,
  now: Date = new Date(),
): Promise<{ ok: boolean; changeId: string | null; message: string }> {
  const change = await db.query.connectorChange.findFirst({ where: eq(connectorChange.oauthState, input.state) });
  if (!change) return { ok: false, changeId: null, message: "This sign-in is no longer waiting. Start it again from the Integrations page." };
  if (change.status !== "awaiting_authorization") {
    return { ok: false, changeId: change.id, message: change.status === "applied" ? "This app is already connected." : "This sign-in is no longer waiting. Start it again." };
  }
  if (!session || session.organizationId !== change.organizationId || !canManage(session.memberRole)) {
    return { ok: false, changeId: change.id, message: "Sign in to ControlClaw in this browser, with the organization that started the connection, to finish it." };
  }
  const box = await findOrgMitmBox(change.organizationId);
  if (!box) return { ok: false, changeId: change.id, message: "Your firewall isn’t available. Start again once it’s back." };
  await queueFirewallCommand({
    organizationId: change.organizationId,
    mitmVmId: box.id,
    action: "connectors.callback",
    payload: { changeId: change.id, state: input.state, ...(input.error ? { error: input.error } : {}) },
    // The authorization code is short-lived and single-use, but it is still a bearer of sorts:
    // it rides the encrypted part and is wiped the moment the firewall takes the command.
    ...(input.code ? { secret: { code: input.code } } : {}),
    now,
  });
  return { ok: true, changeId: change.id, message: "Finishing the connection on your firewall…" };
}

// ---- boxes coming up, and going away ----

/** Ask the firewall to re-push what an agent should have. Queued when a box reports ready. */
export async function queueConnectorPush(agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "organizationId" | "privateIp">): Promise<void> {
  const has = await db.query.connectorAssignment.findFirst({
    where: and(eq(connectorAssignment.vmId, agent.id), inArray(connectorAssignment.state, ["active", "pending", "failed"])),
    columns: { id: true },
  });
  if (!has) return;
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box?.connectorsSeenAt) return;
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: box.id,
    action: "connectors.push",
    payload: { vmId: agent.id, name: agent.name, hostname: agentHostname(agent), privateIp: agent.privateIp ?? null },
  });
}

/**
 * An agent was deleted: have the firewall revoke its runtime token. Queued with no code — this
 * only takes access away, and a live token for a box that no longer exists is the worse outcome.
 */
export async function queueConnectorForget(agent: Pick<VmRow, "id" | "organizationId">): Promise<void> {
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box?.connectorsSeenAt) return;
  await queueFirewallCommand({ organizationId: agent.organizationId, mitmVmId: box.id, action: "connectors.forget", payload: { vmId: agent.id } });
}

// ---- results from the firewall ----

type Outcome = "applied" | "failed" | "cancelled" | "expired";

/**
 * The rows after a change settles. `data` is the firewall's result data — for a connect it
 * carries the runtime's own view of the connection (its stable id, its alias and the
 * provider-side account it validated against), which is the only place those come from.
 */
async function settleRowsAfter(change: ChangeRow, outcome: Outcome, data: Record<string, unknown> | null): Promise<void> {
  const conn = change.connectionId ? await db.query.connectorConnection.findFirst({ where: eq(connectorConnection.id, change.connectionId) }) : null;
  const applied = new Set(Array.isArray(data?.applied) ? (data!.applied as string[]) : []);
  const failed = new Map((Array.isArray(data?.failed) ? (data!.failed as Array<{ vmId: string; error: string }>) : []).map((f) => [f.vmId, f.error]));
  const runtime = (data?.connection ?? null) as { id?: string; alias?: string; accountLabel?: string | null; state?: string } | null;

  if (conn) {
    const set: Partial<typeof connectorConnection.$inferInsert> = {};
    if (outcome === "applied") {
      if (change.kind === "remove") {
        set.state = "removed";
        set.runtimeId = null;
        set.runtimeAlias = null;
      } else {
        set.state = "active";
        set.lastError = null;
        if (runtime?.id) set.runtimeId = runtime.id;
        if (runtime?.alias) set.runtimeAlias = runtime.alias;
        if (runtime?.accountLabel !== undefined) set.accountLabel = runtime.accountLabel ?? null;
        if (runtime?.state) set.runtimeState = runtime.state;
      }
    } else if (outcome === "failed") {
      if (change.kind === "connect" || change.kind === "oauth_connect") {
        set.state = "failed";
        set.lastError = change.error ?? "The firewall couldn’t connect this app";
      } else if (change.kind === "replace" || change.kind === "oauth_reconnect") {
        set.lastError = change.error ?? "The new credentials weren’t applied";
      }
    } else if (conn.state === "pending" && (change.kind === "connect" || change.kind === "oauth_connect")) {
      // Never applied: leave nothing half set up.
      set.state = "removed";
    }
    if (Object.keys(set).length) await db.update(connectorConnection).set(set).where(eq(connectorConnection.id, conn.id));
  }

  // Assignments this change touched. A removal takes every one of them with it.
  const where = (vmId: string) => and(eq(connectorAssignment.vmId, vmId), eq(connectorAssignment.connectionId, change.connectionId!));
  if (!change.connectionId) return;
  if (change.kind === "remove" && outcome === "applied") {
    await db.update(connectorAssignment).set({ state: "removed" }).where(eq(connectorAssignment.connectionId, change.connectionId));
    return;
  }
  // Which agents this change touched. A connect names none (it is an organisation-level change),
  // and on anything but `applied` the firewall sent no `applied`/`failed` lists either — so the
  // pending rows `runConnect` inserted would never settle and would sit on the agent cards for
  // good. Fall back to every assignment of the connection, which is exactly what it created.
  const named = change.vmId ? [change.vmId] : [...new Set([...applied, ...failed.keys()])];
  const touched = named.length
    ? named
    : (await db.query.connectorAssignment.findMany({ where: eq(connectorAssignment.connectionId, change.connectionId), columns: { vmId: true } })).map((a) => a.vmId);
  for (const vmId of touched) {
    if (outcome === "applied") {
      if (change.kind === "unassign") await db.update(connectorAssignment).set({ state: "removed" }).where(where(vmId));
      else if (failed.has(vmId)) await db.update(connectorAssignment).set({ state: "failed", lastError: failed.get(vmId) ?? "not applied" }).where(where(vmId));
      else await db.update(connectorAssignment).set({ state: "active", lastError: null }).where(where(vmId));
    } else if (outcome === "failed") {
      await db.update(connectorAssignment).set({ state: "failed", lastError: change.error ?? "not applied" }).where(where(vmId));
    } else {
      // Cancelled or expired: an assignment that was only ever pending goes away again.
      await db.update(connectorAssignment).set({ state: "removed" }).where(and(where(vmId), eq(connectorAssignment.state, "pending")));
    }
  }
}

/**
 * A `connectors.*` command settled on the firewall's heartbeat. Called by
 * `recordFirewallHeartbeat`, which has no try/catch around its results loop — a throw in here
 * would abort the whole beat, so `last_seen_at` would not be stamped and no command would be
 * handed out. A settle that cannot be written is worth a log line, never the org's control
 * channel, so this swallows and reports.
 */
export async function onConnectorCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  try {
    await settleConnectorResult(box, row);
  } catch (error) {
    console.error("[connectors] could not settle a command result", { boxId: box.id, commandId: row.id, action: row.action, error });
  }
}

async function settleConnectorResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  if (row.action === "connectors.read") {
    if (result?.ok && data.kind === "connections") await reconcileFromFirewall(box.organizationId, data);
    return;
  }
  if (row.action === "connectors.push" || row.action === "connectors.forget") {
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : null;
    if (!vmId) return;
    const where = and(eq(connectorAssignment.vmId, vmId), ne(connectorAssignment.state, "removed"));
    if (row.action === "connectors.forget") {
      await db.update(connectorAssignment).set({ state: "removed" }).where(where);
      return;
    }
    const failed = Array.isArray(data.failed) ? (data.failed as Array<{ vmId: string; error: string }>) : [];
    // `empty` is the firewall saying it holds nothing for this agent, which is not success: we
    // only asked because our own rows say it has apps. A rebuilt firewall answers this way, and
    // the cards have to show it rather than turning green over an empty push.
    const ok = result?.ok && result.status !== "empty" && failed.length === 0;
    if (ok) await db.update(connectorAssignment).set({ state: "active", lastError: null }).where(where);
    else {
      const error = failed[0]?.error ?? result?.message ?? "not applied";
      await db.update(connectorAssignment).set({ state: "failed", lastError: error }).where(where);
      await emit({ type: "connector.failed", organizationId: box.organizationId, payload: { vmId, kind: "push", summary: "Re-apply app connections after the box came up", error } });
    }
    return;
  }

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.connectorChange.findFirst({ where: eq(connectorChange.id, changeId) });
  if (!change || !OPEN_STATUSES.includes(change.status)) return;

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof connectorChange.$inferInsert> = { summary };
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
      set.expiresAt = typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
      break;
    // The firewall stored the OAuth client and started the authorization: the person has to sign
    // in at the provider now, and the callback comes back to us.
    case "awaiting_authorization":
      set.status = "awaiting_authorization";
      set.oauthUrl = typeof data.authorizationUrl === "string" ? data.authorizationUrl : null;
      set.oauthState = typeof data.state === "string" ? data.state : null;
      set.oauthRequestId = typeof data.requestId === "string" ? data.requestId : null;
      set.tofu = data.tofu === true;
      // The clock for the sign-in runs from here, not from when the change was created: waiting
      // for a code first can easily have used most of the window.
      set.createdAt = new Date();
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
  await db.update(connectorChange).set(set).where(eq(connectorChange.id, change.id));
  if (!outcome) return;

  await settleRowsAfter({ ...change, ...set } as ChangeRow, outcome, data);
  if (outcome === "applied" || outcome === "failed") {
    await emit({
      type: outcome === "applied" ? "connector.applied" : "connector.failed",
      organizationId: box.organizationId,
      actorUserId: change.requestedByUserId,
      payload: {
        changeId: change.id,
        vmId: change.vmId,
        kind: change.kind,
        service: change.service,
        summary,
        sentVia: set.sentVia ?? change.sentVia,
        tofu: set.tofu ?? false,
        error: set.error ?? null,
      },
    });
  }
}

/**
 * The firewall's own list of connections, applied to the rows here. The runtime is the owner: a
 * connection it no longer has stops being offered, and a state it changed on its own (an OAuth
 * credential that needs a new sign-in) shows up on the card.
 */
async function reconcileFromFirewall(organizationId: string, data: Record<string, unknown>): Promise<void> {
  const live = Array.isArray(data.connections) ? (data.connections as Array<Record<string, unknown>>) : [];
  const byRuntimeId = new Map(live.filter((c) => typeof c.id === "string").map((c) => [c.id as string, c]));
  const rows = await db.query.connectorConnection.findMany({
    where: and(eq(connectorConnection.organizationId, organizationId), eq(connectorConnection.state, "active")),
  });
  for (const row of rows) {
    if (!row.runtimeId) continue;
    const l = byRuntimeId.get(row.runtimeId);
    if (!l) {
      await db.update(connectorConnection).set({ state: "removed", runtimeId: null, lastError: "Your firewall no longer has this connection." }).where(eq(connectorConnection.id, row.id));
      await db.update(connectorAssignment).set({ state: "removed" }).where(eq(connectorAssignment.connectionId, row.id));
      continue;
    }
    const set: Partial<typeof connectorConnection.$inferInsert> = {};
    const state = typeof l.state === "string" ? l.state : null;
    const accountLabel = typeof l.accountLabel === "string" ? l.accountLabel : null;
    const alias = typeof l.alias === "string" ? l.alias : null;
    if (state && state !== row.runtimeState) set.runtimeState = state;
    if (accountLabel && accountLabel !== row.accountLabel) set.accountLabel = accountLabel;
    if (alias && alias !== row.runtimeAlias) set.runtimeAlias = alias;
    if (Object.keys(set).length) await db.update(connectorConnection).set(set).where(eq(connectorConnection.id, row.id));
  }
}

/**
 * Every firewall heartbeat: remember whether this box runs a connector runtime. A box
 * provisioned before the service existed never reports the flag, and the Integrations page says
 * so rather than queueing changes nothing will ever answer.
 */
export function connectorsFeatureStamp(beat: { features?: string[] }, now: Date): { connectorsSeenAt: Date } | null {
  return beat.features?.includes("connectors") ? { connectorsSeenAt: now } : null;
}
