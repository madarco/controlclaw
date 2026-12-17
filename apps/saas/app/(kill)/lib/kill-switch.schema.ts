import { z } from "zod";
import type { AgentKillState, KillChangeKind, KillChangeStatus, KillEnforcement } from "@/lib/db/schema/kill-switch";

/**
 * Shared types and input validation for the kill switch
 * (`apps/saas/docs/features/kill-switch.md`). No server imports: the client bundles this.
 */

/** A change queued but never picked up is called stuck after this — the window every other change family uses. */
export const KILL_CHANGE_STUCK_MS = 20_000;

/**
 * What the owner has to type to stop everything. A confirm step, not a code: turning the switch ON
 * only ever restricts, so it must never be gated on something an owner might not be able to get —
 * their firewall, after all, may be the thing that is compromised.
 */
export const STOP_CONFIRM_WORD = "STOP";

export const vmIdSchema = z.object({ vmId: z.string().min(1) });
export const changeIdSchema = z.object({ changeId: z.string().min(1) });

export const engageKillSchema = z.object({
  /** Omitted for the whole organisation. */
  vmId: z.string().min(1).optional(),
  confirm: z.literal(STOP_CONFIRM_WORD, { message: `Type ${STOP_CONFIRM_WORD} to confirm.` }),
});
export type EngageKillInput = z.infer<typeof engageKillSchema>;

export const releaseKillSchema = z.object({ vmId: z.string().min(1).optional() });
export const confirmKillSchema = z.object({ changeId: z.string().min(1), code: z.string().min(1).max(12) });

export type KillChangeView = {
  id: string;
  scope: "org" | "agent";
  vmId: string | null;
  kind: KillChangeKind;
  summary: string;
  status: KillChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  stuck: boolean;
};

/** One agent's line in the console while a stop is on. */
export type AgentKillView = {
  vmId: string;
  agentName: string;
  state: AgentKillState;
  source: "org" | "agent";
  enforcement: KillEnforcement | null;
  /** False while an agent is stopped means OpenClaw would not stop; the console says so. */
  openclawStopped: boolean;
  /** Who pressed it and when, already resolved to a name the owner recognises. */
  by: string | null;
  at: string | null;
  lastError: string | null;
  /** An agent the organization runs that has not paired yet: not running, so not "Running normally". */
  pairing?: boolean;
};

/**
 * Why the switch cannot be worked right now, in the owner's words. Null when the buttons work.
 *
 * Deliberately asymmetric, and this is the heart of the feature: `engage` is almost never blocked,
 * because stopping is the safe direction and the fallback covers a firewall that is down. `release`
 * is blocked whenever consent cannot be taken.
 */
export type KillBlocked = { engage: string | null; release: string | null };

export type KillSwitchView = {
  canManage: boolean;
  /** The org-wide stop. */
  engaged: boolean;
  engagedBy: string | null;
  engagedAt: string | null;
  /** Every agent the organisation has, with its own state. */
  agents: AgentKillView[];
  /** How many are cut off right now. What the banner counts. */
  stoppedCount: number;
  /**
   * How many the switch could not stop. Counted apart from `stoppedCount` on purpose: an agent
   * nothing could cut off is still online, and a banner that adds it to the stopped total tells
   * the owner the opposite of what is true.
   */
  failedCount: number;
  blocked: KillBlocked;
  /** True when the firewall is up and answering, so the real lockdown is available. */
  firewallReachable: boolean;
  /**
   * True when releasing will need a six-digit code. Read from what the firewall last reported
   * about who it can send one to, so the dialog can say what is about to happen before it happens.
   */
  needsCode: boolean;
  pending: KillChangeView | null;
  recent: KillChangeView[];
};

/**
 * What the banner and the header button say. Kept here so the console and the demo page agree.
 *
 * A failure wins over the count, because it is the more urgent thing and the opposite of
 * reassuring: somebody pressed the button and an agent is still out there.
 */
export function killHeadline(view: Pick<KillSwitchView, "engaged" | "stoppedCount" | "failedCount">): { text: string; failed: boolean } | null {
  if (view.failedCount > 0) {
    return { text: view.failedCount === 1 ? "One agent couldn’t be stopped" : `${view.failedCount} agents could not be stopped`, failed: true };
  }
  if (view.engaged) return { text: "Everything is stopped", failed: false };
  if (view.stoppedCount === 1) return { text: "One agent is stopped", failed: false };
  if (view.stoppedCount > 1) return { text: `${view.stoppedCount} agents are stopped`, failed: false };
  return null;
}
