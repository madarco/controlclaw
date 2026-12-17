import { z } from "zod";
import type { AgentUpdateChangeView } from "@/app/(agents)/lib/agent-update.schema";

/** Types and inputs for updating the org firewall in place. See `docs/features/firewall.md`. */

/**
 * The same row as an agent update: one `agent_update_change`, one `vm` it points at, and the
 * firewall has a `vm` row like any box. Aliased rather than copied so `useFirewallChange` keeps
 * working unchanged on both.
 */
export type FirewallUpdateChangeView = AgentUpdateChangeView;

export const firewallUpdateChangeIdSchema = z.object({ changeId: z.string().min(1) });
export const confirmFirewallUpdateSchema = z.object({
  changeId: z.string().min(1),
  code: z.string().trim().min(4).max(16),
});

/** What the Firewall page needs to draw the Update button and say how a run is going. */
export type { FirewallUpdateView } from "@controlclaw/console-ui/lib/firewall-view";
