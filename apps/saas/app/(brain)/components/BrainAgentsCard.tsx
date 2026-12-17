"use client";

import { BrainAgentsCard as SharedBrainAgentsCard } from "@controlclaw/console-ui/brain";
import type { BrainAgentView, BrainChangeView, BrainClientView } from "../lib/brain.schema";
import type { BrainAgentUsage } from "../lib/brain-stats";
import { BrainAddApp, BrainClientRows } from "./BrainClients";

/**
 * Which of the organization's agents and outside AI apps may use the brain (docs/plans/gbrain.md §5,
 * T-219). The agents' list is shared with the firewall panel (`@controlclaw/console-ui/brain`); the
 * outside apps are the console's own, as rows in its list.
 *
 * `live={false}` (the demo) renders the given state and never calls the server.
 */
export function BrainAgentsCard({
  clients = [],
  mcpUrl = null,
  userId = null,
  canManage,
  live = true,
  onChanged,
  ...rest
}: {
  agents: BrainAgentView[];
  /** Outside AI apps on the brain's MCP address (T-219), listed with the agents. */
  clients?: BrainClientView[];
  /** The address apps add; null while the brain cannot take them. Left out: no "add an app" panel. */
  mcpUrl?: string | null;
  /** The reader, who may remove an app they connected. */
  userId?: string | null;
  /** Searches and saves per agent over 30 days (the Agents tab). Left out: no bars. */
  usage?: BrainAgentUsage[];
  change: BrainChangeView | null;
  canManage: boolean;
  /** The brain's box is running. Connecting needs it; disconnecting does not. */
  brainUp: boolean;
  live?: boolean;
  onChanged: () => void;
}) {
  return (
    <SharedBrainAgentsCard
      {...rest}
      canManage={canManage}
      live={live}
      onChanged={onChanged}
      apps={{
        connected: clients.filter((c) => c.status === "connected").length,
        total: clients.length,
        rows: ({ busy, track, onError }) => (
          <BrainClientRows
            clients={clients}
            canManage={canManage}
            userId={userId}
            busy={busy}
            live={live}
            onTrack={(id, c, scope) => track(id, c.id, scope)}
            onError={onError}
            onChanged={onChanged}
          />
        ),
        after: mcpUrl !== undefined && (canManage || mcpUrl) ? <BrainAddApp mcpUrl={mcpUrl} /> : null,
      }}
    />
  );
}
