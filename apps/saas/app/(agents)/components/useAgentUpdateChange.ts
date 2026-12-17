"use client";

import { orpc } from "@/lib/orpc.client";
import { useFirewallChange } from "@/app/(channels)/components/useFirewallChange";
import type { AgentUpdateChangeView } from "../lib/agent-update.schema";
import { announceUpdatesChanged } from "@/app/(vm)/components/UpdateStatus";

/**
 * Follows one box-software update from proposal to outcome. The mechanics — the poll loop, the
 * wrong-code handling, the stuck note — are shared with channels and model providers; this only
 * binds the update RPC and the shape of a provisional row.
 */
export function useAgentUpdateChange(opts: { vmId: string; live: boolean; initial: AgentUpdateChangeView | null; onSettled: () => void | Promise<unknown> }) {
  return useFirewallChange<AgentUpdateChangeView>({
    live: opts.live,
    initial: opts.initial,
    // The header's update count is about to be wrong; tell it.
    onSettled: () => {
      announceUpdatesChanged();
      return opts.onSettled();
    },
    rpc: { getChange: orpc.agentUpdate.getChange, confirm: orpc.agentUpdate.confirm, cancel: orpc.agentUpdate.cancel },
    blank: (changeId) => ({
      id: changeId,
      vmId: opts.vmId,
      summary: "",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
  });
}
