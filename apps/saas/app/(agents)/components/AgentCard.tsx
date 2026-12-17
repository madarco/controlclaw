import type { VmStopReason } from "@/lib/db/schema/vm";
import { CircleSlash2, HelpCircle, Loader2, Play, RotateCw, TriangleAlert } from "lucide-react";
import type { AgentTone } from "../lib/agent-settings.schema";
import type { OpenClawState } from "../lib/openclaw-state";
import type { AdoptedAgentView } from "@/app/(vm)/lib/adopted";

/**
 * What an agent row carries and how its state is worded, shared by the agent card
 * (`AgentLiveCard`), the Agents list's table and the agent's settings page. The card itself is
 * `AgentLiveCard` (Console v3); this file kept its name so the pages that import these did not move.
 */

export type { OpenClawState };

export type AgentVm = {
  id: string;
  /** Hostname / subdomain slug. */
  name: string;
  /** The domain the hostname lives under (`<name>.<domainSuffix>`), fixed when the box was created. */
  domainSuffix: string;
  transportName?: string | null;
  openPending?: boolean;
  /** Human name chosen at creation (vm_config.metadata.displayName); falls back to `name`. */
  displayName?: string | null;
  status: string;
  ipv4: string | null;
  ramGb: number | null;
  serverType: string | null;
  zone: string | null;
  /** Hetzner location (`vm.internal_zone`); null on a row written before locations were recorded. */
  internalZone?: string | null;
  /** Permission requests waiting on a person for this box (OpenClaw approvals, egress asks). */
  pendingRequests?: number;
  /** The model it answers with, as a person would say it; null while nothing is bound. */
  model?: string | null;
  /** No model yet, but one is still being sent to the box. */
  modelApplying?: boolean;
  /** The channel types people reach it on; empty means web chat only. */
  channels?: readonly string[];
  /** Why the box is in `error`, when it is. */
  errorMessage?: string | null;
  /** Why it is stopped, while it is (docs/features/stop-reasons.md). */
  stopReason?: VmStopReason | null;
  /** Setup progress the box reports while it installs (cloud-init → Ansible), null before the first report. */
  setup?: { stage: "started" | "running" | "done" | "failed"; task: string | null; at: string } | null;
  /**
   * Newer software is available for this box. A plain boolean: the card has no room for a commit,
   * and the certainty behind it is decided server-side (`update-available.server.ts`), so a lookup
   * that failed leaves this false rather than putting a maybe on the grid.
   */
  updateAvailable?: boolean;
  /**
   * The box's encrypted disk is locked and waiting for another box or the owner's recovery key.
   * Decided by `diskLockedBadge`, so unknown and plain disks leave it false.
   */
  diskLocked?: boolean;
  /** Its disk is not known to be paired with the firewall: pairing (new), no longer paired, or maybe locked. See `diskCardNote`. */
  diskNote?: "pairing" | "lost" | "silent" | null;
  /** Whether a recovery key could open its disk after a restart. Only changes what the "not paired" badge says. */
  diskRecoverable?: boolean | null;
  /**
   * What the emergency stop has done to this agent (`docs/features/kill-switch.md`). It replaces
   * the OpenClaw line rather than sitting next to it: "OpenClaw stopped" is true and useless here,
   * and what somebody looking at this card needs to know is that it was stopped on purpose.
   *
   * `failed` is its own value and not a flavour of `stopped`, because the agent is still running.
   */
  killSwitch?: "stopped" | "failed" | null;
  /** An agent the organization runs on its own machine (docs/plans/byoc.md); null on a created one. */
  adopted?: AdoptedAgentView | null;
};

/**
 * What to say under a box that is not up yet, instead of "OpenClaw status unknown": the setup
 * step it is on, that setup finished and it is starting, or why it failed.
 */
export function setupLine(vm: Pick<AgentVm, "status" | "setup" | "errorMessage">): { text: string; tone: AgentTone } | null {
  const task = vm.setup?.task?.replace(/^controlclaw : /, "") ?? null;
  if (vm.status === "error") {
    return { text: vm.errorMessage || (task ? `Setup failed at “${task}”` : "Setup failed"), tone: "block" };
  }
  // A resize takes the box down and brings it back. Left to the ordinary wording this slot would
  // read "OpenClaw stopped" beside a "Paused" pill — two alarming sentences for something the
  // person asked for a minute ago and that fixes itself.
  if (vm.status === "resizing") return { text: "Resizing — back in a few minutes", tone: "muted" };
  if (vm.status !== "creating" && vm.status !== "initializing") return null;
  if (vm.setup?.stage === "failed") return { text: task ? `Setup failed at “${task}”` : "Setup failed", tone: "block" };
  if (vm.setup?.stage === "done") return { text: "Setup finished, starting OpenClaw", tone: "muted" };
  if (task) return { text: `Installing: ${task}`, tone: "muted" };
  if (vm.status === "creating") return { text: "Creating the server", tone: "muted" };
  return { text: "Booting the server, setup starts shortly", tone: "muted" };
}

// Two independent state machines:
//  - vm.status   = Hetzner server lifecycle (creating/running/off/...). The badge reflects this.
//  - openClaw    = the OpenClaw process running INSIDE a "running" VM, toggled on the settings page.
// They were conflated before; the server can be "running" while the OpenClaw process is stopped.
// What each state means is in `lib/openclaw-state.ts`.

/** Also used by the settings page, so the two surfaces word the process state the same way. */
export const OPENCLAW_LABEL: Record<
  OpenClawState,
  { text: string; tone: AgentTone; Icon: React.ComponentType<{ className?: string }> }
> = {
  active: { text: "OpenClaw running", tone: "allow", Icon: Play },
  starting: { text: "OpenClaw starting", tone: "muted", Icon: Loader2 },
  restarting: { text: "OpenClaw restarting", tone: "muted", Icon: RotateCw },
  crashing: { text: "OpenClaw keeps failing to start", tone: "block", Icon: TriangleAlert },
  inactive: { text: "OpenClaw stopped", tone: "ask", Icon: CircleSlash2 },
  unknown: { text: "OpenClaw status unknown", tone: "muted", Icon: HelpCircle },
};
