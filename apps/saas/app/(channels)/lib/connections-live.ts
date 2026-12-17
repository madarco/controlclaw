import type { BoxRead } from "@/app/(vm)/lib/box-read";
import type { AgentChannelBoxStatus } from "@/lib/db/schema/channels";
import type { AgentBoxReadState, AgentChannelsLive, AgentRefView, ConnectionsView, PairingsErrorView } from "./channels.schema";

/**
 * How the organization's Channels page (`/dashboard/inbound`) folds the agent boxes into its view.
 *
 * The page reads several boxes, one per agent that carries a connection. Asked together, the page
 * was worth whatever the slowest box cost: one box that accepts and never answers held every card
 * for 12s. So the server renders from the database with every box `deferred`, the panel asks each
 * box on its own (`channels.readAgentBox`), and each answer is merged in here as it lands. The
 * server's own box-reading path (`runListConnections` with the default `readBox`) folds its reads
 * through the same function, so both paths build the view the same way.
 *
 * Pure and client-safe: no database, no network.
 */

/** One agent box's answer, as `channels.readAgentBox` returns it. */
export type ConnectionsAgentRead = {
  vmId: string;
  live: AgentChannelsLive;
  /** What the box said about each connection assigned to it, keyed by connection id. */
  boxStatuses: Record<string, AgentChannelBoxStatus | null>;
};

/** Only a running agent has anything listening; the others are not worth a request. */
export function isReadableAgent(agent: Pick<AgentRefView, "status">): boolean {
  return agent.status === "running";
}

/**
 * The agents whose box the page reads: those carrying a connection. `extra` is an agent a WhatsApp
 * link is being started on, which has no connection yet but has a QR code to show.
 */
export function agentsToRead(view: ConnectionsView, extra?: string | null): string[] {
  const ids = view.agents.filter((a) => isReadableAgent(a) && a.connections.length > 0).map((a) => a.vmId);
  if (extra && !ids.includes(extra) && view.agents.some((a) => a.vmId === extra && isReadableAgent(a))) ids.push(extra);
  return ids;
}

/** One line for the page. A box that genuinely failed is worth more than one that is merely busy. */
export function pickPairingsError(reads: Record<string, AgentBoxReadState>): PairingsErrorView | null {
  const errors = Object.values(reads).map((r) => r.pairingsError);
  return errors.find((e) => e && !e.busy) ?? errors.find(Boolean) ?? null;
}

/** What a box that was never asked, or could not be, contributes: nothing, and why. */
export function emptyAgentRead(vmId: string, boxRead: BoxRead): ConnectionsAgentRead {
  return { vmId, live: { boxRead, status: {}, pairings: [], pairingsError: null, whatsappLogin: null }, boxStatuses: {} };
}

/**
 * Fold one agent's answer into the page. Everything else on the page is left as it was.
 *
 * The answer can be older than the view: a read that was out while a connection moved off this
 * agent lands after the page already shows the move. So only the connections the page has on this
 * agent now take anything from it; a pairing or a status for one that has since moved is dropped.
 */
export function mergeAgentRead(view: ConnectionsView, read: ConnectionsAgentRead): ConnectionsView {
  const { vmId, live } = read;
  const whatsappLogins = { ...view.whatsappLogins };
  if (live.whatsappLogin) whatsappLogins[vmId] = live.whatsappLogin;
  else delete whatsappLogins[vmId];
  const mine = new Set(view.connections.filter((c) => c.assignedVm?.vmId === vmId).map((c) => c.id));
  // An agent with nothing on it here: a WhatsApp link being started, or one that just lost its
  // last connection. The QR is all there is to show.
  if (mine.size === 0) return { ...view, whatsappLogins };
  const boxReads = { ...view.boxReads, [vmId]: { boxRead: live.boxRead, pairingsError: live.pairingsError } };
  return {
    ...view,
    connections: view.connections.map((c) => (mine.has(c.id) && read.boxStatuses[c.id] ? { ...c, boxStatus: read.boxStatuses[c.id] } : c)),
    // A pairing on a type with no connection here has no card to show on, so it is not kept.
    pairings: [
      ...view.pairings.filter((p) => p.connectionId && !mine.has(p.connectionId)),
      ...live.pairings.filter((p) => p.connectionId && mine.has(p.connectionId)),
    ],
    pairingsError: pickPairingsError(boxReads),
    whatsappLogins,
    boxReads,
  };
}

/**
 * Take a fresh database-only view (`channels.listConnections` with `readBox: false`) without
 * throwing away what the boxes have already said. A box's answer stays until that box answers
 * again; it is dropped only when its agent stops or loses its connections.
 */
export function mergeDatabaseView(prev: ConnectionsView, fresh: ConnectionsView): ConnectionsView {
  const boxReads: Record<string, AgentBoxReadState> = {};
  for (const [vmId, next] of Object.entries(fresh.boxReads)) {
    const known = prev.boxReads[vmId];
    boxReads[vmId] = next.boxRead === "deferred" && known && known.boxRead !== "deferred" ? known : next;
  }
  const running = new Set(fresh.agents.filter(isReadableAgent).map((a) => a.vmId));
  const onRunning = new Set(fresh.connections.filter((c) => c.assignedVm && running.has(c.assignedVm.vmId)).map((c) => c.id));
  const whatsappLogins = Object.fromEntries(Object.entries(prev.whatsappLogins).filter(([vmId]) => running.has(vmId)));
  return {
    ...fresh,
    pairings: prev.pairings.filter((p) => p.connectionId && onRunning.has(p.connectionId)),
    pairingsError: pickPairingsError(boxReads),
    whatsappLogins,
    boxReads,
  };
}
