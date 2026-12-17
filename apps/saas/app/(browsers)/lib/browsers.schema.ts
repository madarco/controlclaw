import { z } from "zod";

/**
 * Security → Devices (docs/plans/browser-enrollment.md, PR 3): the browsers the organization's
 * firewall will sign in to its agents, and the two things an owner can do about them.
 */

export const revokeBrowserSchema = z.object({ deviceId: z.string().min(1).max(64) });

export type BrowserRow = {
  deviceId: string;
  /** Browser and OS, as the firewall read them off the User-Agent. */
  label: string;
  /** Who the control plane said opened it, as their name reads today; null for a removed member. */
  memberName: string | null;
  /** The email the control plane gave when the browser was enrolled. */
  email: string | null;
  isYou: boolean;
  /** How it was enrolled: with a code, or without one while nobody could receive one. */
  via: "code" | "tofu";
  createdAt: string;
  lastUsedAt: string;
  /** Enrolled without a code and already sent to the owner in the firewall's list. */
  listed: boolean;
  /** A remove is on its way to the firewall. */
  removing: boolean;
};

export type BrowsersView = {
  /**
   * `no-firewall`: the organization has no firewall (unsecured agents, or none yet).
   * `not-supported`: the firewall is older than browser checks and needs an update.
   * `ok`: the firewall reports its browsers.
   */
  state: "no-firewall" | "not-supported" | "ok";
  /** False when the firewall has not reported in a while: new sign-ins are paused. */
  firewallAnswering: boolean;
  /** Nobody is approved on a channel yet, so there is nobody to send a code to. */
  freeWindow: boolean;
  /** Agents that cannot be opened until they are updated. */
  agentsWithoutChecks: string[];
  browsers: BrowserRow[];
  /** How many the firewall holds, which can be more than it sends. */
  total: number;
  signingOutAll: boolean;
  canManage: boolean;
  reportedAt: string | null;
};
