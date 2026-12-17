import "server-only";
import { agentTeamChat } from "@/app/(mitm)/lib/team-chat.server";
import { ORPCError } from "@orpc/server";
import { and, asc, desc, eq, inArray, ne, notInArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { firewallCommand, vm, type VmCodeRecipient } from "@/lib/db/schema/vm";
import {
  channelChange,
  channelConnection,
  type AgentChannelBoxStatus,
  type AgentChannelChangeKind,
  type AgentChannelChangeStatus,
  type AgentChannelType,
} from "@/lib/db/schema/channels";
import { emit } from "@/lib/events";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { agentHostname } from "@/app/(agents)/lib/agent-domain";
import { getVmChannelsStatus } from "@/app/(vm)/lib/vm-command";
import type { BoxRead, BoxReadOptions } from "@/app/(vm)/lib/box-read";
import {
  findOrgMitmBox,
  listOpenCommands,
  queueFirewallCommand,
  type FirewallCommandRow,
} from "@/app/(mitm)/lib/firewall-commands.server";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "@/app/(mitm)/lib/firewall.schema";
import {
  CHANNEL_CHANGE_STUCK_MS,
  channelName,
  type AddConnectionInput,
  type AgentChannelChangeView,
  type AgentChannelsLive,
  type AgentChannelsView,
  type AgentRefView,
  type ConnectionView,
  type CodeRecipientInput,
  type CodeRecipientsView,
  type CodeRecipientView,
  type ConnectionsView,
  type PendingPairingView,
  type ReplaceSecretInput,
  type WhatsappLoginInput,
} from "./channels.schema";
import { isReadableAgent, mergeAgentRead, type ConnectionsAgentRead } from "./connections-live";
import { approvedOnAgent } from "./approved-people";

/**
 * Channel connections, control-plane side (docs/features/channels.md).
 *
 * A connection — a Telegram bot, a Slack app, a WhatsApp number — belongs to the organization and
 * is live on at most one agent at a time. The console collects a change (a token, an assignment, a
 * pairing approval, a WhatsApp login) and hands it to the org's firewall as a `channels.propose`
 * command. The firewall holds the tokens, decides whether the change needs a confirmation code (it
 * does once anyone is approved on an assigned connection), sends the code through that connection,
 * and applies the change on the agent boxes with its own signature. What comes back through the
 * heartbeat updates the rows here. Reads of the live state (connected or not, pending pairings, the
 * WhatsApp QR) go to the agent boxes directly, since they change nothing.
 *
 * Same shape as the model providers (`app/(llm)/lib/llm.server.ts`): org-level thing, per-agent
 * assignment, one change in flight per organization.
 */

type VmRow = typeof vm.$inferSelect;
type Agent = VmRow & { displayName: string | null };
type ChangeRow = typeof channelChange.$inferSelect;
type ConnectionRow = typeof channelConnection.$inferSelect;
type Actor = { userId: string; memberRole: string };

const OPEN_STATUSES: AgentChannelChangeStatus[] = ["queued", "awaiting_code"];
const LIVE_STATES = ["active", "pending", "failed"] as const;

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageChannels");
}

export function tokenHint(token: string): string {
  return `…${token.slice(-4)}`;
}

/** "Telegram @marco_example_bot", or just "Telegram" when the connection has no label. */
function named(type: AgentChannelType, label: string | null | undefined): string {
  return label ? `${channelName(type)} ${label}` : channelName(type);
}

/**
 * Provisional one-line summary shown in the console until the firewall's own summary arrives
 * with the command result (the firewall's text is what the code message says; see
 * rust/bins/mitm-agent/src/channels/mod.rs `summarize`).
 */
export function summarizeChange(
  kind: AgentChannelChangeKind,
  type: AgentChannelType,
  detail: { hint?: string | null; label?: string | null; senderId?: string | null; agentName?: string | null; moving?: boolean; personal?: boolean },
): string {
  const name = channelName(type);
  const what = named(type, detail.label);
  const on = detail.agentName ? ` on ${detail.agentName}` : "";
  switch (kind) {
    case "add":
      return `Add a ${name} connection (${detail.hint ?? "token"})${on}`;
    case "replace":
      return `Replace the ${name} token (${detail.hint ?? "new token"})`;
    case "remove":
      return `Remove ${what} from the organization`;
    case "assign":
      return detail.moving ? `Move ${what} to ${detail.agentName ?? "another agent"}` : `Enable ${what}${on}`;
    case "unassign":
      return `Disable ${what}${on}`;
    case "approve_pairing":
      return `Approve ${name} sender ${detail.label ? `${detail.label} (${detail.senderId})` : detail.senderId}`;
    case "add_sender":
      return `Let ${name} ${detail.label ? `${detail.label} (${detail.senderId})` : detail.senderId} receive confirmation codes`;
    case "remove_sender":
      return `Stop sending confirmation codes to ${name} ${detail.label ? `${detail.label} (${detail.senderId})` : detail.senderId}`;
    case "whatsapp_login":
      if (detail.moving) return `Move WhatsApp to ${detail.agentName ?? "another agent"} (needs a new QR scan)`;
      return `${detail.personal ? "Connect WhatsApp by QR (personal number)" : "Connect WhatsApp by QR"}${on}`;
  }
}

// ---- loading ----

function withDisplayName(row: VmRow & { config?: { metadata: unknown } | null }): Agent {
  return { ...(row as VmRow), displayName: (row.config?.metadata as { displayName?: string } | null)?.displayName ?? null };
}

async function findAgent(organizationId: string, vmId: string): Promise<Agent | null> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
  });
  return row ? withDisplayName(row) : null;
}

async function loadAgent(organizationId: string, vmId: string): Promise<Agent> {
  const row = await findAgent(organizationId, vmId);
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });
  return row;
}

async function listAgents(organizationId: string): Promise<Agent[]> {
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    with: { config: { columns: { metadata: true } } },
    orderBy: [asc(vm.createdAt)],
  });
  return rows.map(withDisplayName);
}

function agentRefView(agent: Agent): AgentRefView {
  return { vmId: agent.id, name: agent.name, displayName: agent.displayName, status: agent.status };
}

/** What the firewall needs to reach an agent box. */
function agentRef(agent: Agent) {
  return { vmId: agent.id, name: agent.displayName || agent.name, hostname: agentHostname(agent) };
}

function agentLabel(agent: Agent): string {
  return agent.displayName || agent.name;
}

// ---- views ----

function changeView(row: ChangeRow, now: Date): AgentChannelChangeView {
  return {
    id: row.id,
    connectionId: row.connectionId,
    vmId: row.vmId,
    channelType: row.channelType,
    kind: row.kind,
    summary: row.summary,
    status: row.status,
    tofu: row.tofu,
    sentVia: row.sentVia,
    attemptsLeft: row.attemptsLeft,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    stuck: row.status === "queued" && now.getTime() - row.createdAt.getTime() > CHANNEL_CHANGE_STUCK_MS,
  };
}

function connectionView(row: ConnectionRow, agents: Map<string, Agent>): ConnectionView {
  const agent = row.vmId ? agents.get(row.vmId) : undefined;
  return {
    id: row.id,
    type: row.type,
    label: row.label,
    secretHint: row.secretHint,
    state: row.state,
    mode: row.mode,
    assignedVm: agent ? agentRefView(agent) : null,
    boxStatus: row.boxStatus,
    lastError: row.lastError,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function firewallView(box: VmRow | null | undefined, now: Date) {
  return {
    state: (!box ? "inactive" : box.status === "running" ? "active" : "starting") as "none" | "starting" | "active" | "inactive",
    reachable: !!box?.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS,
  };
}

// ---- the change in flight ----

/**
 * Whether a queued change has waited too long, measured from the command (not the change), so a
 * change that sat in the console before being queued is not declared stale the moment it is sent.
 */
async function staleCommandError(row: ChangeRow, now: Date): Promise<{ error: string; taken: boolean } | null> {
  const command = row.commandId
    ? await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId), columns: { createdAt: true, sentAt: true } })
    : null;
  const since = command?.sentAt ?? command?.createdAt ?? row.createdAt;
  if (now.getTime() - since.getTime() <= FIREWALL_COMMAND_STALE_MS) return null;
  // Taken but never answered is a different failure from never taken, and not only in wording:
  // a command the firewall took may have reached the agent, so the connection it created must
  // not be thrown away (T-86). One that was never picked up cannot have.
  return command?.sentAt
    ? { error: "Your firewall took this but never reported back. Try again.", taken: true }
    : { error: "Your firewall never picked this up. Try again.", taken: false };
}

/**
 * A change whose code ran out, or whose command the firewall never picked up, is expired here and
 * its connection row settled with it. Read-driven, no cron.
 */
async function expireIfDue(row: ChangeRow, now: Date): Promise<ChangeRow> {
  let error: string | null = null;
  /** The firewall took this command, so the agent may have it even though nobody said so. */
  let taken = false;
  if (row.status === "awaiting_code" && row.expiresAt && row.expiresAt.getTime() < now.getTime()) error = "The code expired";
  else if (row.status === "queued") {
    const stale = await staleCommandError(row, now);
    error = stale?.error ?? null;
    taken = stale?.taken ?? false;
  }
  if (!error) return row;
  await db.update(channelChange).set({ status: "expired", error }).where(eq(channelChange.id, row.id));
  const expired = { ...row, status: "expired" as const, error };
  // A command the firewall took is settled as unconfirmed rather than expired, so the row it
  // created survives for the live read of the box to repair — the agent may well be running it.
  await settleRowsAfter(expired, taken ? "unconfirmed" : "expired", null, null);
  return expired;
}

/** Expire what ran out; return the change still in flight for this org, if any (one per org). */
async function openChange(organizationId: string, now: Date): Promise<ChangeRow | null> {
  const rows = await db.query.channelChange.findMany({
    where: and(eq(channelChange.organizationId, organizationId), inArray(channelChange.status, OPEN_STATUSES)),
    orderBy: [desc(channelChange.createdAt)],
  });
  for (const row of rows) {
    const live = await expireIfDue(row, now);
    if (OPEN_STATUSES.includes(live.status)) return live;
  }
  return null;
}

async function requireFirewall(organizationId: string, now: Date) {
  const box = await findOrgMitmBox(organizationId);
  if (!box || box.status !== "running") {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall isn’t running yet. Channel changes go through it." });
  }
  if (!box.lastSeenAt || now.getTime() - box.lastSeenAt.getTime() > FIREWALL_REACHABLE_MS) {
    throw new ORPCError("BAD_REQUEST", { message: "Your firewall hasn’t reported in recently, so it can’t take changes right now." });
  }
  return box;
}

async function requireNoOpenChange(organizationId: string, now: Date) {
  if (await openChange(organizationId, now)) {
    throw new ORPCError("CONFLICT", { message: "Another channel change is in progress. Finish or cancel it first." });
  }
}

// ---- reads ----

async function liveConnections(organizationId: string): Promise<ConnectionRow[]> {
  return db.query.channelConnection.findMany({
    where: and(eq(channelConnection.organizationId, organizationId), ne(channelConnection.state, "removed")),
    orderBy: [asc(channelConnection.createdAt)],
  });
}

/**
 * Read one agent box: what it reports per channel, who is waiting for approval, the WhatsApp QR.
 * Nothing here changes anything, so it bypasses the firewall.
 */
async function liveRead(agent: Agent, connections: ConnectionRow[], now: Date, readBox = true): Promise<AgentChannelsLive> {
  // Connections with a change still in flight. Repairing one of those would settle a change that
  // has not settled — including an `add` whose owner has not typed the code yet.
  const open = await db.query.channelChange.findMany({
    where: and(eq(channelChange.organizationId, agent.organizationId), inArray(channelChange.status, OPEN_STATUSES)),
    columns: { connectionId: true },
  });
  const openForConnection = new Set(open.map((o) => o.connectionId).filter((id): id is string => !!id));
  const nothing = (boxRead: BoxRead): AgentChannelsLive => ({ boxRead, status: {}, pairings: [], pairingsError: null, whatsappLogin: null });
  // Nothing listens on a box that is not running, so not asking is the answer, not a deferral.
  if (!isReadableAgent(agent)) return nothing("unreachable");
  if (!readBox) return nothing("deferred");
  const byType = new Map(connections.filter((c) => c.vmId === agent.id).map((c) => [c.type, c.id]));
  try {
    const s = await getVmChannelsStatus(agent);
    let whatsappLogin: AgentChannelsLive["whatsappLogin"] = null;
    // The QR is a credential while the login is open; the box shows it on its own page, to an
    // owner's session there, and refuses it to this server's key. Only the state comes here.
    if (s.whatsappLogin && s.whatsappLogin.state !== "idle") {
      whatsappLogin = { state: s.whatsappLogin.state, qrDataUrl: null, message: null, onBox: true };
    }
    // Remember what the box said, so a card still reads right when the box is asleep.
    for (const [type, id] of byType) {
      const st = s.channels[type];
      if (!st) continue;
      const boxStatus: AgentChannelBoxStatus = {
        configured: st.configured,
        running: st.running,
        connected: st.connected,
        lastError: st.lastError,
        at: now.toISOString(),
        setup: st.setup ?? null,
      };
      const row = connections.find((c) => c.id === id);
      // The linked WhatsApp number goes to the page with this read and is not written to the row.
      if (row) row.boxStatus = st.self ? { ...boxStatus, self: st.self } : boxStatus;
      // Only a row that was actually written to this box, and only while nothing is in flight
      // for it. `st.configured` alone is not enough evidence:
      //
      //  - an `add` still waiting for its confirmation code is inserted `pending` with the agent
      //    already set, and the box may be configured for that type from an earlier connection;
      //  - `runWhatsappLogin` inserts a `pending` row and the box reports WhatsApp configured as
      //    soon as the block is written, which is before anybody has scanned the QR.
      //
      // A `lastError` is what says a write was attempted and did not come back clean — which is
      // the failed row this repairs, and the `unconfirmed` row `settleRowsAfter` leaves behind.
      const written = row && row.lastError !== null && (row.state === "failed" || row.state === "pending");
      const repair = written && st.configured && !openForConnection.has(id);
      if (repair) {
        // The box has the channel. Whatever the console was told when the change settled, this is
        // the truth — and it is the way out for a row left behind by a write nobody heard the end
        // of (T-86: a 33 s Telegram apply reported as "agent 500: gateway call config.patch timed
        // out", the bot running all along).
        row.state = "active";
        row.lastError = null;
        await emit({
          type: "channel.applied",
          organizationId: agent.organizationId,
          payload: { connectionId: id, vmId: agent.id, kind: "repair", type, summary: `${type} is on ${agentLabel(agent)} after all`, repaired: true },
        });
      }
      const write = db
        .update(channelConnection)
        .set(repair ? { boxStatus, state: "active", lastError: null } : { boxStatus })
        .where(eq(channelConnection.id, id))
        .catch(() => undefined);
      // The plain `boxStatus` write is a cache and nobody waits for it. A repair changes what the
      // page is about to render and what the next reader sees, so that one is awaited.
      if (repair) await write;
      else void write;
    }
    const pairings: PendingPairingView[] = s.pairings.map((p) => ({ ...p, connectionId: byType.get(p.type) ?? null }));
    return { boxRead: "ok", status: s.channels, pairings, pairingsError: s.pairingsError ?? null, whatsappLogin };
  } catch (error) {
    console.warn("[channels] live read failed", { vmId: agent.id, error: (error as Error).message });
    return nothing("unreachable");
  }
}

/** One agent's box as the organization's Channels page folds it in (`connections-live.ts`). */
async function connectionsAgentRead(agent: Agent, connections: ConnectionRow[], now: Date): Promise<ConnectionsAgentRead> {
  const live = await liveRead(agent, connections, now);
  // `liveRead` writes what the box said onto the rows it was handed; pass those on to the cards.
  const boxStatuses = Object.fromEntries(connections.filter((c) => c.vmId === agent.id).map((c) => [c.id, c.boxStatus ?? null]));
  return { vmId: agent.id, live, boxStatuses };
}

export async function runListConnections(
  organizationId: string,
  memberRole: string,
  now: Date = new Date(),
  { readBox = true }: BoxReadOptions = {},
): Promise<ConnectionsView> {
  const [box, connections, agents, pending, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    liveConnections(organizationId),
    listAgents(organizationId),
    openChange(organizationId, now),
    db.query.channelChange.findMany({ where: eq(channelChange.organizationId, organizationId), orderBy: [desc(channelChange.createdAt)], limit: 10 }),
  ]);
  const byId = new Map(agents.map((a) => [a.id, a]));
  // Only boxes that carry a connection are worth reading. Nothing listens on one that is not
  // running, so for those not asking is the answer, not a deferral.
  const hosts = agents.filter((a) => connections.some((c) => c.vmId === a.id));
  const base: ConnectionsView = {
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    connections: connections.map((c) => connectionView(c, byId)),
    agents: agents.map((a) => ({
      ...agentRefView(a),
      connections: connections.filter((c) => c.vmId === a.id).map((c) => ({ id: c.id, type: c.type, label: c.label })),
    })),
    pairings: [],
    pairingsError: null,
    whatsappLogins: {},
    boxReads: Object.fromEntries(hosts.map((a) => [a.id, { boxRead: isReadableAgent(a) ? "deferred" : "unreachable", pairingsError: null }])),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
  };
  if (!readBox) return base;
  const reads = await Promise.all(hosts.map((a) => connectionsAgentRead(a, connections, now)));
  // Rebuilt after the reads, not before: `liveRead` repairs a row the box turns out to have
  // (T-86) by writing to the row objects it was handed, and a view built beforehand would show
  // this request's caller the state we have just corrected.
  base.connections = connections.map((c) => connectionView(c, byId));
  return reads.reduce(mergeAgentRead, base);
}

/**
 * One agent's box for the organization's Channels page. The page asks each agent separately, so a
 * box that never answers costs its own cards 12s and nobody else's.
 */
export async function runReadConnectionsAgent(organizationId: string, vmId: string, now: Date = new Date()): Promise<ConnectionsAgentRead> {
  const [agent, connections] = await Promise.all([loadAgent(organizationId, vmId), liveConnections(organizationId)]);
  return connectionsAgentRead(agent, connections, now);
}

export async function runListAgentChannels(
  organizationId: string,
  vmId: string,
  memberRole: string,
  now: Date = new Date(),
  { readBox = true }: BoxReadOptions = {},
): Promise<AgentChannelsView> {
  // None of these four needs the agent row, so the "does this agent exist" read is one of them
  // rather than a round of its own.
  const [agent, box, connections, pending, recent, teamChat] = await Promise.all([
    loadAgent(organizationId, vmId),
    findOrgMitmBox(organizationId),
    liveConnections(organizationId),
    openChange(organizationId, now),
    db.query.channelChange.findMany({
      where: and(eq(channelChange.organizationId, organizationId), eq(channelChange.vmId, vmId)),
      orderBy: [desc(channelChange.createdAt)],
      limit: 8,
    }),
    // Team chat is not a connection: the firewall puts every agent in it when the org has it on.
    agentTeamChat(organizationId, vmId),
  ]);
  const live = await liveRead(agent, connections, now, readBox);
  const agents = new Map([[agent.id, agent]]);
  const assigned = connections.filter((c) => c.vmId === vmId);
  const taken = new Set(assigned.map((c) => c.type));
  return {
    vm: agentRefView(agent),
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    assigned: assigned.map((c) => connectionView(c, agents)),
    // One connection of each type per agent (OpenClaw holds one block per type), so a type this
    // agent already answers on has nothing to offer.
    available: connections.filter((c) => !c.vmId && c.state !== "orphaned" && !taken.has(c.type)).map((c) => connectionView(c, agents)),
    orgHasChannelOnAgent: connections.some((c) => !!c.vmId && c.state !== "orphaned"),
    approved: approvedOnAgent(box?.codeRecipients, new Set(assigned.map((c) => c.id))),
    pending: pending ? changeView(pending, now) : null,
    recent: recent.filter((r) => r.id !== pending?.id).map((r) => changeView(r, now)),
    live,
    teamChat,
  };
}

export async function runGetChannelChange(organizationId: string, changeId: string, now = new Date()): Promise<AgentChannelChangeView> {
  const row = await db.query.channelChange.findFirst({
    where: and(eq(channelChange.id, changeId), eq(channelChange.organizationId, organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  return changeView(await expireIfDue(row, now), now);
}

// ---- proposing ----

async function loadConnection(organizationId: string, connectionId: string): Promise<ConnectionRow> {
  const row = await db.query.channelConnection.findFirst({
    where: and(eq(channelConnection.id, connectionId), eq(channelConnection.organizationId, organizationId)),
  });
  if (!row || row.state === "removed") throw new ORPCError("NOT_FOUND", { message: "This connection doesn’t exist." });
  return row;
}

/**
 * Everything but Remove needs the firewall to still hold the token, and an orphaned connection is
 * exactly the case where it does not (see `AgentChannelState`).
 */
function requireUsable(conn: ConnectionRow): ConnectionRow {
  if (conn.state === "orphaned") {
    throw new ORPCError("BAD_REQUEST", {
      message: "The firewall that kept this token no longer exists, so there is nothing to change. Remove the channel and connect it again.",
    });
  }
  return conn;
}

/** OpenClaw holds one block per channel type, so an agent takes one connection of each. */
async function requireTypeFree(organizationId: string, vmId: string, type: AgentChannelType, exceptId?: string) {
  const taken = await db.query.channelConnection.findFirst({
    where: and(
      eq(channelConnection.organizationId, organizationId),
      eq(channelConnection.vmId, vmId),
      eq(channelConnection.type, type),
      inArray(channelConnection.state, [...LIVE_STATES]),
    ),
  });
  if (taken && taken.id !== exceptId) {
    throw new ORPCError("CONFLICT", { message: `This agent already has a ${channelName(type)} connection. Remove that one from the agent first.` });
  }
}

/**
 * The same bot connected twice would be polled twice (Telegram answers the second poll 409), and the
 * first connection would stay on no agent after its agent was deleted (F4). A connection of this type
 * whose token ends the same is taken as this bot: the person is pointed at it. The four characters of
 * the hint make another bot with the same ending very unlikely. Only an active connection counts:
 * one failed or never confirmed is how a person retries it (a change still open is refused before).
 */
async function requireNotConnected(organizationId: string, type: AgentChannelType, hint: string, vmId: string | null, exceptId?: string) {
  if (type === "whatsapp") return;
  const same = await db.query.channelConnection.findFirst({
    where: and(
      eq(channelConnection.organizationId, organizationId),
      eq(channelConnection.type, type),
      eq(channelConnection.secretHint, hint),
      eq(channelConnection.state, "active"),
      ...(exceptId ? [ne(channelConnection.id, exceptId)] : []),
    ),
    columns: { id: true, vmId: true },
  });
  if (!same) return;
  const what = `${channelName(type)} connection with the token ending ${hint}`;
  if (!same.vmId) {
    throw new ORPCError("CONFLICT", {
      message: `This ${channelName(type)} bot is connected already and is on no agent (the ${what}). ${vmId ? "Add that one here from Add channel" : "Put it on an agent"} instead of connecting it again.`,
    });
  }
  if (same.vmId === vmId) throw new ORPCError("CONFLICT", { message: `This agent has this ${channelName(type)} bot already (the ${what}).` });
  throw new ORPCError("CONFLICT", { message: `This ${channelName(type)} bot is connected already, on another agent (the ${what}). Move it from All channels instead of connecting it again.` });
}

async function insertChange(
  organizationId: string,
  actor: Actor | null,
  input: { kind: AgentChannelChangeKind; type: AgentChannelType; connectionId: string; vmId: string | null; summary: string },
  now: Date,
): Promise<string> {
  const id = cuid();
  await db.insert(channelChange).values({
    id,
    organizationId,
    vmId: input.vmId,
    connectionId: input.connectionId,
    channelType: input.type,
    kind: input.kind,
    summary: input.summary,
    status: "queued",
    requestedByUserId: actor?.userId ?? null,
    createdAt: now,
  });
  return id;
}

/** The command payload every channel change carries; the token rides in the encrypted part. */
function proposalPayload(input: {
  changeId: string;
  kind: AgentChannelChangeKind;
  connectionId: string;
  type: AgentChannelType;
  hint: string | null;
  label: string | null;
  agent: Agent | null;
  from?: Agent | null;
  pairing?: { code: string; senderId: string; label: string | null };
  /** `add_sender` / `remove_sender`: who the firewall should, or should no longer, send codes to. */
  sender?: { id: string; label: string | null };
  settings?: { personal?: boolean };
}): Record<string, unknown> {
  return {
    changeId: input.changeId,
    kind: input.kind,
    connectionId: input.connectionId,
    type: input.type,
    hint: input.hint,
    label: input.label,
    agent: input.agent ? agentRef(input.agent) : null,
    ...(input.from ? { from: { vmId: input.from.id, hostname: agentHostname(input.from) } } : {}),
    ...(input.pairing ? { pairing: input.pairing } : {}),
    ...(input.sender ? { sender: input.sender } : {}),
    ...(input.settings ? { settings: input.settings } : {}),
  };
}

async function queueProposal(
  organizationId: string,
  boxId: string,
  changeId: string,
  payload: Record<string, unknown>,
  secret: Record<string, unknown> | undefined,
  actor: Actor | null,
  summary: string,
  now: Date,
): Promise<void> {
  const command = await queueFirewallCommand({
    organizationId,
    mitmVmId: boxId,
    action: "channels.propose",
    payload,
    secret,
    requestedByUserId: actor?.userId ?? null,
    now,
  });
  await db.update(channelChange).set({ commandId: command.id }).where(eq(channelChange.id, changeId));
  await emit({
    type: "channel.proposed",
    organizationId,
    actorUserId: actor?.userId,
    payload: { changeId, connectionId: payload.connectionId, vmId: payload.agent ? (payload.agent as { vmId: string }).vmId : null, kind: payload.kind, type: payload.type, summary },
  });
}

/**
 * Connect a bot or a Slack app for the organization, optionally live on an agent at once. The
 * token goes into the command's encrypted part and is wiped when the firewall picks the command
 * up; the row here keeps only a hint.
 */
export async function runAddConnection(organizationId: string, actor: Actor, input: AddConnectionInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  if (input.type === "slack" && !input.appToken) throw new ORPCError("BAD_REQUEST", { message: "Slack needs both a bot token and an app-level token." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agent = input.vmId ? await loadAgent(organizationId, input.vmId) : null;
  if (agent) await requireTypeFree(organizationId, agent.id, input.type);

  const hint = tokenHint(input.botToken);
  await requireNotConnected(organizationId, input.type, hint, agent?.id ?? null);
  const label = input.label ?? null;
  const connectionId = cuid();
  await db.insert(channelConnection).values({
    id: connectionId,
    organizationId,
    vmId: agent?.id ?? null,
    type: input.type,
    label,
    state: "pending",
    secretHint: hint,
  });

  const summary = summarizeChange("add", input.type, { hint, label, agentName: agent ? agentLabel(agent) : null });
  const changeId = await insertChange(organizationId, actor, { kind: "add", type: input.type, connectionId, vmId: agent?.id ?? null, summary }, now);
  const payload = proposalPayload({ changeId, kind: "add", connectionId, type: input.type, hint, label, agent });
  const secret = { secret: { botToken: input.botToken, ...(input.appToken ? { appToken: input.appToken } : {}) } };
  await queueProposal(organizationId, box.id, changeId, payload, secret, actor, summary, now);
  return { changeId };
}

/** A new token for a connection that already exists. It keeps its assignment and its senders. */
export async function runReplaceSecret(organizationId: string, actor: Actor, input: ReplaceSecretInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const conn = requireUsable(await loadConnection(organizationId, input.connectionId));
  if (conn.type === "whatsapp") throw new ORPCError("BAD_REQUEST", { message: "WhatsApp has no token. Link the number again instead." });
  if (conn.type === "slack" && !input.appToken) throw new ORPCError("BAD_REQUEST", { message: "Slack needs both a bot token and an app-level token." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);

  const hint = tokenHint(input.botToken);
  // Another connection's bot would then be polled twice (F4).
  await requireNotConnected(organizationId, conn.type, hint, conn.vmId, conn.id);
  const label = input.label ?? conn.label;
  const agent = conn.vmId ? await loadAgent(organizationId, conn.vmId) : null;
  const summary = summarizeChange("replace", conn.type, { hint, label });
  const changeId = await insertChange(organizationId, actor, { kind: "replace", type: conn.type, connectionId: conn.id, vmId: conn.vmId, summary }, now);
  const payload = proposalPayload({ changeId, kind: "replace", connectionId: conn.id, type: conn.type, hint, label, agent });
  const secret = { secret: { botToken: input.botToken, ...(input.appToken ? { appToken: input.appToken } : {}) } };
  await queueProposal(organizationId, box.id, changeId, payload, secret, actor, summary, now);
  return { changeId };
}

/**
 * Delete a connection: it leaves its agent and the token is dropped from the firewall. An agent
 * that is already gone does not block the removal — the firewall tolerates a box it can no longer
 * reach, and the point of a removal is to end up with nothing.
 */
export async function runRemoveConnection(organizationId: string, actor: Actor, connectionId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const conn = await loadConnection(organizationId, connectionId);
  // Nothing to ask a firewall for: an orphaned connection's token died with the box that held it,
  // and an organization with no firewall at all has nowhere to send the command. Either way the
  // row is the only thing left, and leaving it on the page with a dead Remove button is the bug
  // this exists to fix. Deliberately not behind `requireNoOpenChange`: clearing a dead card is
  // most wanted exactly when some other change is stuck waiting for a code that cannot arrive.
  // `removeLocally` settles this connection's own open change rather than leaving it to expire.
  if (conn.state === "orphaned" || !(await findOrgMitmBox(organizationId))) return removeLocally(organizationId, actor, conn, now);
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agent = conn.vmId ? await findAgent(organizationId, conn.vmId) : null;
  const summary = summarizeChange("remove", conn.type, { label: conn.label });
  const changeId = await insertChange(organizationId, actor, { kind: "remove", type: conn.type, connectionId: conn.id, vmId: conn.vmId, summary }, now);
  const payload = proposalPayload({ changeId, kind: "remove", connectionId: conn.id, type: conn.type, hint: conn.secretHint, label: conn.label, agent });
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

/**
 * Put a connection on an agent, moving it off whichever agent has it. One at a time, because
 * Telegram takes one poller per token, Slack spreads Socket Mode events over an app's connections
 * and a WhatsApp session is bound to one device — so a WhatsApp move is a fresh QR scan instead.
 */
export async function runAssignConnection(
  organizationId: string,
  actor: Actor,
  input: { connectionId: string; vmId: string },
  now: Date = new Date(),
): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const conn = requireUsable(await loadConnection(organizationId, input.connectionId));
  if (conn.vmId === input.vmId) throw new ORPCError("BAD_REQUEST", { message: "This connection is already on that agent." });
  // A WhatsApp session is bound to a device: moving the number means scanning again on the
  // target. `personal` is left out so the number keeps what it was linked as.
  if (conn.type === "whatsapp") {
    return runWhatsappLogin(organizationId, actor, { vmId: input.vmId, connectionId: conn.id }, now);
  }
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agent = await loadAgent(organizationId, input.vmId);
  await requireTypeFree(organizationId, agent.id, conn.type, conn.id);
  const from = conn.vmId ? await loadAgent(organizationId, conn.vmId).catch(() => null) : null;

  const summary = summarizeChange("assign", conn.type, { label: conn.label, agentName: agentLabel(agent), moving: !!from });
  const changeId = await insertChange(organizationId, actor, { kind: "assign", type: conn.type, connectionId: conn.id, vmId: agent.id, summary }, now);
  const payload = proposalPayload({ changeId, kind: "assign", connectionId: conn.id, type: conn.type, hint: conn.secretHint, label: conn.label, agent, from });
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

/** Take a connection off its agent. It stays in the organization, with its approved senders. */
export async function runUnassignConnection(organizationId: string, actor: Actor, connectionId: string, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const conn = requireUsable(await loadConnection(organizationId, connectionId));
  if (!conn.vmId) throw new ORPCError("BAD_REQUEST", { message: "This connection isn’t on an agent." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agent = await loadAgent(organizationId, conn.vmId);

  const summary = summarizeChange("unassign", conn.type, { label: conn.label, agentName: agentLabel(agent) });
  const changeId = await insertChange(organizationId, actor, { kind: "unassign", type: conn.type, connectionId: conn.id, vmId: agent.id, summary }, now);
  const payload = proposalPayload({ changeId, kind: "unassign", connectionId: conn.id, type: conn.type, hint: conn.secretHint, label: conn.label, agent });
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

/** Let someone talk to the agent. The pairing was read from the box the connection is on. */
export async function runApprovePairing(
  organizationId: string,
  actor: Actor,
  input: { connectionId: string; code: string; senderId: string; label?: string; vmId?: string },
  now: Date = new Date(),
): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const conn = requireUsable(await loadConnection(organizationId, input.connectionId));
  if (!conn.vmId) throw new ORPCError("BAD_REQUEST", { message: "This connection isn’t on an agent, so nobody can be approved on it." });
  // An agent's ask names itself: it may only ask for a channel it answers on.
  if (input.vmId && input.vmId !== conn.vmId) throw new ORPCError("BAD_REQUEST", { message: "That channel isn’t on this agent." });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agent = await loadAgent(organizationId, conn.vmId);
  if (agent.status !== "running") throw new ORPCError("BAD_REQUEST", { message: "The agent isn’t running, so it can’t approve anyone. Start the agent and try again." });

  const summary = summarizeChange("approve_pairing", conn.type, { senderId: input.senderId, label: input.label ?? null });
  const changeId = await insertChange(organizationId, actor, { kind: "approve_pairing", type: conn.type, connectionId: conn.id, vmId: agent.id, summary }, now);
  const payload = proposalPayload({
    changeId,
    kind: "approve_pairing",
    connectionId: conn.id,
    type: conn.type,
    hint: conn.secretHint,
    label: conn.label,
    agent,
    pairing: { code: input.code, senderId: input.senderId, label: input.label ?? null },
  });
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

// ---- who gets confirmation codes (T-83) ----

/**
 * The firewall is the only thing that knows this list: it is in the firewall's own encrypted store,
 * and the firewall is the only thing that ever sends a code. So the console neither asks an agent
 * box nor keeps a copy — the firewall puts both lists on every heartbeat and they land in
 * `vm.codeRecipients` (`app/(mitm)/lib/firewall.rpc.ts`), which is what this reads.
 *
 * `approved` is the recipients. Empty is the state the card exists to show: an organization that
 * cannot confirm any change, and with no way out through the Inbound queue either, because a sender
 * the agent approved itself leaves no pending pairing request behind.
 *
 * `allowed` is what the agent boxes read out of OpenClaw's own DM allow list — people who can
 * already talk to the agent but whom nobody has confirmed. It is a SUGGESTION: an agent box is
 * untrusted, so a compromised agent could put an attacker there, and each one has to be added
 * deliberately. `null` means the firewall has not managed to read a box, which is not the same as
 * there being nobody to add.
 */
function codeRecipientView(r: VmCodeRecipient): CodeRecipientView | null {
  // A channel type this build does not know about is not something the console can render.
  const type = r.type === "telegram" || r.type === "slack" || r.type === "whatsapp" ? r.type : null;
  if (!type) return null;
  return {
    connectionId: r.connectionId,
    type,
    connectionLabel: r.connectionLabel,
    senderId: r.senderId,
    senderLabel: r.senderLabel,
    at: r.at,
    vmId: r.vmId,
    agentName: r.agentName,
  };
}

function codeRecipientViews(rows: VmCodeRecipient[] | undefined): CodeRecipientView[] {
  return (rows ?? []).map(codeRecipientView).filter((v): v is CodeRecipientView => v !== null);
}

export async function runGetCodeRecipients(organizationId: string, memberRole: string, now: Date = new Date()): Promise<CodeRecipientsView> {
  const [box, open, recent] = await Promise.all([
    findOrgMitmBox(organizationId),
    openChange(organizationId, now),
    // Only this card's own history. The Channels page already shows the rest, and a token
    // replacement listed under "who gets the codes" would be noise.
    db.query.channelChange.findMany({
      where: and(eq(channelChange.organizationId, organizationId), inArray(channelChange.kind, ["add_sender", "remove_sender"])),
      orderBy: [desc(channelChange.createdAt)],
      limit: 8,
    }),
  ]);
  const reported = box?.codeRecipients ?? null;
  // Only OUR change. `openChange` is org-wide and one change is in flight at a time, so without
  // this the card would adopt a Telegram token being connected on the Channels page and open its
  // code dialog over the Firewall page. It still has to know that something is in flight, or the
  // buttons would invite a change the server can only answer CONFLICT.
  const mine = open && (open.kind === "add_sender" || open.kind === "remove_sender") ? open : null;
  return {
    canManage: canManage(memberRole),
    firewall: firewallView(box, now),
    reported: reported !== null,
    approved: codeRecipientViews(reported?.approved),
    allowed: reported?.allowed ? codeRecipientViews(reported.allowed) : null,
    allowedError: reported?.allowedError ?? null,
    at: reported?.at ?? null,
    pending: mine ? changeView(mine, now) : null,
    busyElsewhere: !!open && !mine,
    recent: recent.filter((r) => r.id !== mine?.id).map((r) => changeView(r, now)),
  };
}

/**
 * Let somebody the agent has allowed receive confirmation codes, or stop sending them to somebody.
 *
 * The same machinery as every other channel change: one in flight per organization, a code to an
 * existing recipient, trust-on-first-use while there is nobody to ask. What the console shows of the
 * agent's list is only a suggestion, and this does not make it more than that — the firewall reads
 * the box again at the moment it would add anybody and refuses if OpenClaw has dropped them since
 * (`rust/bins/mitm-agent/src/channels/mod.rs`, `add_sender`).
 *
 * Taking the last recipient off returns the organization to trust-on-first-use, which the confirm
 * dialog says before it asks.
 */
export async function runChangeCodeRecipient(
  kind: "add_sender" | "remove_sender",
  organizationId: string,
  actor: Actor,
  input: CodeRecipientInput,
  now: Date = new Date(),
): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const conn = requireUsable(await loadConnection(organizationId, input.connectionId));
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  // Adding needs the agent, because the firewall has to ask it who OpenClaw allows. Removing does
  // not: it only takes a name off the firewall's own list, and an agent that is off — or being torn
  // down, which `findAgent` already hides — must never be able to strand a recipient nobody can
  // take away. Hence `findAgent`, which answers null, rather than `loadAgent`, which throws.
  const agent = conn.vmId ? await findAgent(organizationId, conn.vmId) : null;
  if (kind === "add_sender") {
    if (!agent) throw new ORPCError("BAD_REQUEST", { message: "This connection isn’t on an agent, so nobody can be added on it." });
    if (agent.status !== "running") {
      throw new ORPCError("BAD_REQUEST", { message: "The agent isn’t running, so ControlClaw can’t check who it allows. Start the agent and try again." });
    }
  }

  const label = input.label ?? null;
  const summary = summarizeChange(kind, conn.type, { senderId: input.senderId, label });
  const changeId = await insertChange(organizationId, actor, { kind, type: conn.type, connectionId: conn.id, vmId: agent?.id ?? null, summary }, now);
  const payload = proposalPayload({
    changeId,
    kind,
    connectionId: conn.id,
    type: conn.type,
    hint: conn.secretHint,
    label: conn.label,
    agent,
    sender: { id: input.senderId, label },
  });
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

/**
 * Link a WhatsApp number on an agent, or link an existing connection again (after a move, or when
 * the session was lost). The session lives on that box, so this always means a QR scan.
 */
export async function runWhatsappLogin(organizationId: string, actor: Actor, input: WhatsappLoginInput, now: Date = new Date()): Promise<{ changeId: string }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const box = await requireFirewall(organizationId, now);
  await requireNoOpenChange(organizationId, now);
  const agent = await loadAgent(organizationId, input.vmId);
  const existing = input.connectionId ? requireUsable(await loadConnection(organizationId, input.connectionId)) : null;
  if (existing && existing.type !== "whatsapp") throw new ORPCError("BAD_REQUEST", { message: "That connection isn’t a WhatsApp number." });
  await requireTypeFree(organizationId, agent.id, "whatsapp", existing?.id);

  const connectionId = existing?.id ?? cuid();
  const label = existing?.label ?? null;
  // An existing connection keeps its agent until the firewall applies the change: a login that is
  // never confirmed must not leave the console claiming the number moved.
  const from = existing?.vmId && existing.vmId !== agent.id ? await loadAgent(organizationId, existing.vmId).catch(() => null) : null;
  if (!existing) {
    await db.insert(channelConnection).values({ id: connectionId, organizationId, vmId: agent.id, type: "whatsapp", label, state: "pending" });
  }

  const summary = summarizeChange("whatsapp_login", "whatsapp", { label, agentName: agentLabel(agent), personal: input.personal, moving: !!from });
  const changeId = await insertChange(organizationId, actor, { kind: "whatsapp_login", type: "whatsapp", connectionId, vmId: agent.id, summary }, now);
  const payload = proposalPayload({
    changeId,
    kind: "whatsapp_login",
    connectionId,
    type: "whatsapp",
    hint: null,
    label,
    agent,
    from,
    ...(typeof input.personal === "boolean" ? { settings: { personal: input.personal } } : {}),
  });
  await queueProposal(organizationId, box.id, changeId, payload, undefined, actor, summary, now);
  return { changeId };
}

// ---- confirm / cancel ----

export async function runConfirmChannelChange(
  organizationId: string,
  actor: Actor,
  changeId: string,
  code: string,
  now: Date = new Date(),
): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.channelChange.findFirst({
    where: and(eq(channelChange.id, changeId), eq(channelChange.organizationId, organizationId)),
  });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (change.status !== "awaiting_code") throw new ORPCError("BAD_REQUEST", { message: "This change isn’t waiting for a code." });
  if (change.expiresAt && change.expiresAt.getTime() < now.getTime()) {
    await expireIfDue(change, now);
    throw new ORPCError("BAD_REQUEST", { message: "The code expired. Start the change again." });
  }
  const box = await requireFirewall(organizationId, now);
  const open = await listOpenCommands(box.id, now);
  if (open.some((c) => c.action === "channels.confirm" && c.payload.changeId === changeId)) {
    throw new ORPCError("CONFLICT", { message: "Your firewall is still checking the previous code. Wait a moment and try again." });
  }
  await queueFirewallCommand({
    organizationId,
    mitmVmId: box.id,
    action: "channels.confirm",
    payload: { changeId },
    secret: { code },
    requestedByUserId: actor.userId,
    now,
  });
  return { ok: true };
}

export async function runCancelChannelChange(organizationId: string, actor: Actor, changeId: string, now: Date = new Date()): Promise<{ ok: true }> {
  if (!canManage(actor.memberRole)) throw new ORPCError("FORBIDDEN", { message: "Insufficient permissions" });
  const change = await db.query.channelChange.findFirst({
    where: and(eq(channelChange.id, changeId), eq(channelChange.organizationId, organizationId)),
  });
  if (!change) throw new ORPCError("NOT_FOUND", { message: "Change not found" });
  if (!OPEN_STATUSES.includes(change.status)) return { ok: true };
  await db.update(channelChange).set({ status: "cancelled" }).where(eq(channelChange.id, changeId));
  await settleRowsAfter(change, "cancelled", null, null);
  // Best effort: tell the firewall to drop the pending proposal. If it never hears, the code
  // expires on its own.
  const box = await findOrgMitmBox(organizationId);
  if (box) {
    await queueFirewallCommand({
      organizationId,
      mitmVmId: box.id,
      action: "channels.cancel",
      payload: { changeId },
      requestedByUserId: actor.userId,
      now,
    });
  }
  await emit({
    type: "channel.cancelled",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId, connectionId: change.connectionId, vmId: change.vmId, kind: change.kind, type: change.channelType, summary: change.summary },
  });
  return { ok: true };
}

/**
 * Drop a connection the firewall cannot be asked about, and record it as its own applied change so
 * the history says what happened rather than a card silently disappearing.
 */
async function removeLocally(organizationId: string, actor: Actor, conn: ConnectionRow, now: Date): Promise<{ changeId: string }> {
  // Whatever this connection had in flight is over, and saying so is not tidiness: one change at a
  // time is counted for the whole organization, so a row left `queued` against a firewall that
  // cannot answer blocks every other channel change until it expires.
  const open = await db.query.channelChange.findMany({
    where: and(
      eq(channelChange.organizationId, organizationId),
      eq(channelChange.connectionId, conn.id),
      inArray(channelChange.status, OPEN_STATUSES),
    ),
  });
  for (const row of open) {
    await db.update(channelChange).set({ status: "cancelled" }).where(eq(channelChange.id, row.id));
    await emit({
      type: "channel.cancelled",
      organizationId,
      actorUserId: actor.userId,
      payload: { changeId: row.id, connectionId: conn.id, vmId: row.vmId, kind: row.kind, type: row.channelType, summary: row.summary },
    });
  }

  const summary = `${summarizeChange("remove", conn.type, { label: conn.label })} (its firewall is gone)`;
  const changeId = await insertChange(organizationId, actor, { kind: "remove", type: conn.type, connectionId: conn.id, vmId: conn.vmId, summary }, now);
  // `tofu` is "applied without a code", which is what happened: there was no firewall to ask for one.
  await db.update(channelChange).set({ status: "applied", tofu: true }).where(eq(channelChange.id, changeId));
  await db
    .update(channelConnection)
    .set({ state: "removed", vmId: null, secretHint: null, boxStatus: null, lastError: null })
    .where(eq(channelConnection.id, conn.id));
  await emit({
    type: "channel.applied",
    organizationId,
    actorUserId: actor.userId,
    payload: { changeId, connectionId: conn.id, vmId: conn.vmId, kind: "remove", type: conn.type, summary, sentVia: null, tofu: true, error: null },
  });
  return { changeId };
}

// ---- connections whose firewall is gone ----

/** Whether the box that sent a beat is still the organization's firewall, read as it is now. */
async function isCurrentFirewall(box: VmRow): Promise<boolean> {
  const current = await findOrgMitmBox(box.organizationId);
  return current?.id === box.id;
}

/** Mark rows orphaned and say so once. Returns how many changed. */
async function markOrphaned(organizationId: string, rows: Array<{ id: string; type: AgentChannelType; label: string | null }>): Promise<number> {
  if (rows.length === 0) return 0;
  await db
    .update(channelConnection)
    .set({ state: "orphaned", vmId: null, boxStatus: null, lastError: null })
    .where(
      inArray(
        channelConnection.id,
        rows.map((r) => r.id),
      ),
    );
  for (const row of rows) {
    await emit({
      type: "channel.orphaned",
      organizationId,
      payload: { connectionId: row.id, type: row.type, summary: named(row.type, row.label) },
    });
  }
  return rows.length;
}

/**
 * The org's firewall is being torn down with its last agent, so every token it holds goes with it.
 * Called from `teardownOrgMitmBoxIfIdle` while the box row is still there: after it there are no
 * more beats, and nothing else would ever tell these rows that what backed them is gone.
 */
export async function orphanOrgChannelConnections(organizationId: string): Promise<number> {
  const rows = await db.query.channelConnection.findMany({
    where: and(eq(channelConnection.organizationId, organizationId), notInArray(channelConnection.state, ["removed", "orphaned"])),
    columns: { id: true, type: true, label: true },
  });
  return markOrphaned(organizationId, rows);
}

/**
 * Every beat carries what the firewall holds. A connection missing from that list has no token
 * behind it any more — a firewall rebuilt or replaced under the organization's rows — and one that
 * reappears (a firewall put back from a backup) is live again.
 *
 * An ABSENT list means the box could not vouch for the whole of it and nothing is reconciled; only
 * an explicitly empty one means "I hold none". Same rule as the post-restore reconcile, and for
 * the same reason: the other reading marks an organization's live channels dead on a box that said
 * nothing.
 */
export async function reconcileChannelInventory(box: VmRow, held: Array<{ id: string; assignedVmId?: string | null }> | undefined): Promise<void> {
  if (!held) return;
  // A beat the firewall sent before its server went is still a beat, and it arrives with a full
  // inventory. Taken at face value it would put back everything `orphanOrgChannelConnections` had
  // just marked, moments before the row was deleted — and with the box gone there is no later beat
  // to correct it. `findOrgMitmBox` skips a box that is `deleting`, so this is "is the box that
  // sent this still the organization's firewall", asked again against the row as it is now.
  if (!(await isCurrentFirewall(box))) return;
  const byId = new Map(held.map((c) => [c.id, c]));
  const rows = await db.query.channelConnection.findMany({
    // `pending` is a connection the firewall has not been given yet, and `failed` is one it was
    // given and could not apply: both are missing from the inventory because of their own change,
    // not because the box that held them is gone. Orphaning a `failed` row would replace the error
    // that says what went wrong with one that names the wrong cause.
    where: and(eq(channelConnection.organizationId, box.organizationId), notInArray(channelConnection.state, ["removed", "pending", "failed"])),
    columns: { id: true, type: true, label: true, state: true },
  });
  if (rows.length === 0) return;
  // A change in flight is a write the firewall is in the middle of, so what it holds right now
  // says nothing about the row it is changing.
  const open = await db.query.channelChange.findMany({
    where: and(eq(channelChange.organizationId, box.organizationId), inArray(channelChange.status, OPEN_STATUSES)),
    columns: { connectionId: true },
  });
  const busy = new Set(open.map((c) => c.connectionId));
  await markOrphaned(
    box.organizationId,
    rows.filter((r) => r.state !== "orphaned" && !byId.has(r.id) && !busy.has(r.id)),
  );

  // Back again, which is what a firewall put back from a backup looks like. Orphaning cleared the
  // assignment, so it is taken from the box's own entry — checked against this organization's
  // agents first, because the id came off a box and could name anything.
  const back = rows.filter((r) => r.state === "orphaned" && byId.has(r.id));
  if (back.length === 0) return;
  // Asked once more right before the write: the teardown could have started while the rows above
  // were being read, and this is the branch that would undo it.
  if (!(await isCurrentFirewall(box))) return;
  const mine = new Set((await listAgents(box.organizationId)).map((a) => a.id));
  for (const row of back) {
    const assigned = byId.get(row.id)?.assignedVmId ?? null;
    await db
      .update(channelConnection)
      .set({ state: "active", lastError: null, vmId: assigned && mine.has(assigned) ? assigned : null })
      .where(eq(channelConnection.id, row.id));
  }
}

// ---- boxes coming up ----

/**
 * Ask the firewall to re-apply every connection assigned to an agent. Queued when an agent box
 * reports ready, so a re-provisioned box gets its channels back without anyone typing tokens.
 */
export async function queueChannelsPush(agent: Pick<VmRow, "id" | "name" | "domainSuffix" | "organizationId">): Promise<void> {
  const has = await db.query.channelConnection.findFirst({
    where: and(eq(channelConnection.vmId, agent.id), inArray(channelConnection.state, [...LIVE_STATES])),
    columns: { id: true },
  });
  if (!has) return;
  const box = await findOrgMitmBox(agent.organizationId);
  if (!box) return;
  await queueFirewallCommand({
    organizationId: agent.organizationId,
    mitmVmId: box.id,
    action: "channels.push",
    payload: { vmId: agent.id, agentName: agent.name, hostname: agentHostname(agent) },
  });
}

// ---- results from the firewall ----

/**
 * The connection row after a change settles. `data` is the firewall's result data; `payload` the
 * proposal that carried the change (the new hint, label and target agent of a change live there
 * until it is applied).
 */
async function settleRowsAfter(
  change: ChangeRow,
  outcome: "applied" | "failed" | "cancelled" | "expired" | "unconfirmed",
  data: Record<string, unknown> | null,
  payload: Record<string, unknown> | null,
) {
  if (!change.connectionId) return;
  const row = await db.query.channelConnection.findFirst({ where: eq(channelConnection.id, change.connectionId) });
  if (!row) return;
  const target = (payload?.agent as { vmId?: string } | null | undefined)?.vmId ?? null;
  const set: Partial<typeof channelConnection.$inferInsert> = {};

  if (outcome === "applied") {
    switch (change.kind) {
      case "remove":
        set.state = "removed";
        set.vmId = null;
        set.secretHint = null;
        set.boxStatus = null;
        break;
      case "unassign":
        set.state = "active";
        set.vmId = null;
        set.boxStatus = null;
        set.lastError = null;
        break;
      case "approve_pairing":
      // Neither changes anything about the connection: they change who the FIREWALL will send a
      // code to, which lives in the firewall's own store and comes back on the beat (T-83).
      case "add_sender":
      case "remove_sender":
        break;
      case "add":
      case "assign":
      case "whatsapp_login":
        set.state = "active";
        set.vmId = target;
        set.lastError = null;
        if (data?.mode === "placeholder" || data?.mode === "plain") set.mode = data.mode;
        break;
      case "replace":
        set.state = "active";
        set.lastError = null;
        if (data?.mode === "placeholder" || data?.mode === "plain") set.mode = data.mode;
        if (typeof payload?.hint === "string") set.secretHint = payload.hint;
        if (typeof payload?.label === "string" && payload.label) set.label = payload.label;
        break;
    }
  } else if (outcome === "unconfirmed") {
    // The firewall wrote to the box and never heard how it ended (T-86). Turning a channel on
    // restarts OpenClaw's gateway inside the write, so this is a normal outcome on a busy box —
    // and calling it failed is what marked a working Telegram bot broken on production.
    if (data?.unconfirmedWhat === "remove") {
      // A removal is not in doubt on this side whatever the box said: the firewall drops the
      // connection from its own store, and takes the assignment off, before it ever hears back.
      // Leaving the row active and pointing at the old agent would show a connection the
      // firewall no longer holds — one no confirmation code can be routed through.
      if (change.kind === "remove") {
        set.state = "removed";
        set.vmId = null;
        set.secretHint = null;
        set.boxStatus = null;
      } else {
        set.state = "active";
        set.vmId = null;
        set.boxStatus = null;
      }
      set.lastError = null;
    } else {
      // The row is left where it is, with an explanation, and `liveRead` repairs it the moment
      // the box reports the channel: an `add` stays `pending` (never `failed`, never `removed`)
      // and an existing connection keeps the state it had.
      set.lastError = change.error ?? "Your agent hasn’t confirmed this yet.";
      set.vmId = target ?? row.vmId;
    }
  } else if (outcome === "failed") {
    const error = change.error ?? "The firewall couldn’t apply this change";
    if (change.kind === "add" || change.kind === "whatsapp_login") {
      set.state = "failed";
      set.lastError = error;
    } else if (change.kind !== "approve_pairing" && change.kind !== "add_sender" && change.kind !== "remove_sender") {
      set.lastError = error;
    }
  } else if (row.state === "pending" && (change.kind === "add" || change.kind === "whatsapp_login")) {
    // Never applied: leave no half-set-up connection behind.
    set.state = "removed";
    set.vmId = null;
  }
  if (Object.keys(set).length) await db.update(channelConnection).set(set).where(eq(channelConnection.id, row.id));
}

/**
 * A `channels.*` command settled on the firewall's heartbeat. Called by `recordFirewallHeartbeat`.
 */
export async function onChannelCommandResult(box: VmRow, row: FirewallCommandRow): Promise<void> {
  const result = row.result;
  const data = (result?.data ?? {}) as Record<string, unknown>;
  const status = result?.status ?? (result?.ok ? "applied" : "failed");

  if (row.action === "channels.push") {
    const vmId = typeof row.payload.vmId === "string" ? row.payload.vmId : null;
    if (!vmId) return;
    const applied = Array.isArray(data.applied) ? (data.applied as string[]) : [];
    const failed = Array.isArray(data.failed) ? (data.failed as Array<{ connectionId: string; type: string; error: string }>) : [];
    // Written, but the box never said how it ended. Left exactly as it was: marking it active
    // would be our guess and marking it failed would be the bug this replaces. The live read of
    // the box settles it within a poll or two.
    const unconfirmed = Array.isArray(data.unconfirmed) ? (data.unconfirmed as string[]) : [];
    // The ids come back from the box: scope every write to this organization and this agent, so
    // a firewall that answers with someone else's ids changes nothing.
    const mine = (connectionId: string) =>
      and(eq(channelConnection.id, connectionId), eq(channelConnection.organizationId, box.organizationId), eq(channelConnection.vmId, vmId));
    for (const connectionId of applied) {
      await db.update(channelConnection).set({ state: "active", lastError: null }).where(mine(connectionId));
    }
    for (const f of failed) {
      await db.update(channelConnection).set({ state: "failed", lastError: f.error }).where(mine(f.connectionId));
    }
    if (unconfirmed.length) {
      console.warn("[channels] push left connections unconfirmed", { vmId, unconfirmed });
    }
    if (failed.length || !result?.ok) {
      await emit({
        type: "channel.failed",
        organizationId: box.organizationId,
        payload: { vmId, kind: "push", summary: "Re-apply channels after the box came up", error: result?.message ?? "" },
      });
    }
    return;
  }

  const changeId = typeof row.payload.changeId === "string" ? row.payload.changeId : null;
  if (!changeId) return;
  const change = await db.query.channelChange.findFirst({ where: eq(channelChange.id, changeId) });
  if (!change) return;
  if (!OPEN_STATUSES.includes(change.status)) return; // cancelled meanwhile

  const summary = typeof data.summary === "string" && data.summary ? data.summary : change.summary;
  const set: Partial<typeof channelChange.$inferInsert> = { summary };
  let outcome: "applied" | "failed" | "expired" | "cancelled" | "unconfirmed" | null = null;

  switch (status) {
    case "applied":
      set.status = "applied";
      set.tofu = data.tofu === true;
      set.error = null;
      outcome = "applied";
      break;
    case "awaiting_code":
      set.status = "awaiting_code";
      set.sentVia = typeof data.sentVia === "string" ? data.sentVia : null;
      set.expiresAt = typeof data.expiresAt === "string" ? new Date(data.expiresAt) : null;
      set.attemptsLeft = typeof data.attemptsLeft === "number" ? data.attemptsLeft : null;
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
    case "unconfirmed":
      // The firewall asked the box and never heard back. Not a failure: for an approval the box
      // records what it approved and a late success arrives as its own row
      // (`onChannelReconcileReport`); for a channel write the box records how the write ended and
      // the next live read of the box repairs the row (T-86).
      set.status = "unconfirmed";
      set.error = result?.message || "The agent didn’t answer in time.";
      // Only a channel write touches the connection row. An approval changes nothing about it.
      if (data.unconfirmedWhat === "apply" || data.unconfirmedWhat === "remove") outcome = "unconfirmed";
      break;
    case "expired":
      set.status = "expired";
      set.error = "The code expired";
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
  await db.update(channelChange).set(set).where(eq(channelChange.id, change.id));
  if (!outcome) return;

  const settled = { ...change, ...set } as ChangeRow;
  // A confirm command carries only the change id; the hint, label and target of the change
  // travelled with the original proposal.
  const proposal =
    row.action === "channels.propose" || !change.commandId
      ? row
      : await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, change.commandId), columns: { payload: true } });
  await settleRowsAfter(settled, outcome, data, proposal?.payload ?? row.payload);
  if (outcome === "applied" || outcome === "failed") {
    await emit({
      type: outcome === "applied" ? "channel.applied" : "channel.failed",
      organizationId: box.organizationId,
      actorUserId: change.requestedByUserId,
      payload: {
        changeId: change.id,
        connectionId: change.connectionId,
        vmId: change.vmId,
        kind: change.kind,
        type: change.channelType,
        summary,
        sentVia: set.sentVia ?? change.sentVia,
        tofu: set.tofu ?? false,
        error: set.error ?? null,
      },
    });
  }
}

/**
 * A late approval the firewall found by itself (`command_id` = `channels.reconciled:<connectionId>`,
 * no command row behind it). The agent box records every sender it approved; the firewall reads
 * that list back and reports whatever it did not already have — an approval whose answer was lost
 * in flight, or one lost by a firewall that was restarted mid-change.
 *
 * It lands as its own history row so the page shows what happened rather than silently gaining an
 * approved sender: the console reads "somebody is approved here" off exactly these rows.
 */
export async function onChannelReconcileReport(box: VmRow, result: { command_id: string; data?: Record<string, unknown> | null }): Promise<void> {
  const connectionId = result.command_id.slice("channels.reconciled:".length);
  if (!connectionId) return;
  // Scoped to this organization: the ids come from the box, so a firewall answering with somebody
  // else's connection id writes nothing.
  const conn = await db.query.channelConnection.findFirst({
    where: and(eq(channelConnection.id, connectionId), eq(channelConnection.organizationId, box.organizationId)),
  });
  if (!conn || conn.state === "removed") return;
  const data = (result.data ?? {}) as Record<string, unknown>;
  const senders = Array.isArray(data.senders) ? (data.senders as Array<{ id?: unknown; label?: unknown }>) : [];
  for (const sender of senders) {
    const senderId = typeof sender.id === "string" ? sender.id : null;
    if (!senderId) continue;
    const label = typeof sender.label === "string" && sender.label ? sender.label : null;
    const summary = `${summarizeChange("approve_pairing", conn.type, { senderId, label })}: approved on the agent, recorded now`;
    // A synthetic result does not go through `settleFirewallResult`, so nothing upstream drops a
    // replayed beat — a beat whose response was lost is re-sent whole. Two identical rows for one
    // approval would be pure noise, so the row itself is the record of having handled it.
    const already = await db.query.channelChange.findFirst({
      where: and(
        eq(channelChange.organizationId, box.organizationId),
        eq(channelChange.connectionId, conn.id),
        eq(channelChange.kind, "approve_pairing"),
        eq(channelChange.summary, summary),
      ),
      columns: { id: true },
    });
    if (already) continue;
    await db.insert(channelChange).values({
      id: cuid(),
      organizationId: box.organizationId,
      vmId: conn.vmId,
      connectionId: conn.id,
      channelType: conn.type,
      kind: "approve_pairing",
      summary,
      status: "applied",
      requestedByUserId: null,
    });
    await emit({
      type: "channel.applied",
      organizationId: box.organizationId,
      payload: {
        connectionId: conn.id,
        vmId: conn.vmId,
        kind: "approve_pairing",
        type: conn.type,
        summary,
        reconciled: true,
      },
    });
  }
}
