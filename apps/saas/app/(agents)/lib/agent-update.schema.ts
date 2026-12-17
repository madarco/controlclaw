import { z } from "zod";
import type { AgentUpdateChangeStatus, AgentUpdateProgress } from "@/lib/db/schema/agent-updates";
import type { BoxRead } from "@/app/(vm)/lib/box-read";
import type { UpdateAvailableView } from "@/app/(vm)/lib/update-available";
import type { UpdateOutcomeView } from "@controlclaw/console-ui/lib/update-available";

/** Types and inputs for updating an agent box in place. See `docs/features/agent-updates.md`. */

/** A queued change the firewall never picked up within this window is shown as stuck. */
export const UPDATE_CHANGE_STUCK_MS = 2 * 60_000;

export const startUpdateSchema = z.object({ vmId: z.string().min(1) });
export const updateChangeIdSchema = z.object({ changeId: z.string().min(1) });
export const confirmUpdateSchema = z.object({
  changeId: z.string().min(1),
  code: z.string().trim().min(4).max(16),
});

/** Shaped for `useFirewallChange`, so the console reuses the channels consent UI unchanged. */
export type AgentUpdateChangeView = {
  id: string;
  vmId: string;
  summary: string;
  status: AgentUpdateChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
};

/** What the agent's settings page needs to draw the Update button and what came of it. */
export type AgentUpdateView = {
  /** False on a box provisioned before in-place updates; it can only be rebuilt. */
  supported: boolean;
  /**
   * Whether the box has been asked yet, and what came back. `unreachable` is what a box
   * mid-update answers with, because the run restarts the agent; `deferred` is a server render
   * that left the asking to the client. See `BoxRead`.
   */
  boxRead: BoxRead;
  /** Live from the box, when it could be reached. */
  progress: AgentUpdateProgress | null;
  /**
   * A run is in flight as far as our own records go. True from the moment the code is accepted,
   * which is before the box has reported anything — without it the page is blank for exactly the
   * seconds after the button press.
   */
  updating: boolean;
  /**
   * When the run `progress` describes began, from the confirmed change on our side rather than the
   * box's clock. Null when no run is in flight. The console shows it as "started HH:MM" — an
   * update takes minutes and someone who walked away wants to know whether this is the one they
   * started or a later one.
   */
  startedAt: string | null;
  /** Whether pressing Update would install anything, and what. Never decides what gets installed. */
  available: UpdateAvailableView | null;
  pending: AgentUpdateChangeView | null;
  recent: AgentUpdateChangeView[];
  /**
   * An agent the organization runs (BYOC): why Update is off when it is, said under the Software
   * heading (its firewall is on a release that cannot send the code). Null otherwise.
   */
  offReason?: string | null;
  /** An agent the organization runs: its machine's last answer to an update ("Already on 0.15.0", or why it failed). */
  outcome?: UpdateOutcomeView | null;
  /** Update is offered only when `available` names a newer release (an agent the organization runs). */
  newerOnly?: boolean;
};
