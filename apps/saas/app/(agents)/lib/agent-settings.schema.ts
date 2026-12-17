import type { MachineSoftwareView } from "@controlclaw/console-ui/lib/software-schema";
import type { VmProvisionReport, VmStopReason } from "@/lib/db/schema/vm";
import type { BoxSoftwareView } from "@/app/(vm)/lib/software.schema";
import type { AgentKillState } from "@/lib/db/schema/kill-switch";
import type { DevBuildView } from "@/app/(vm)/lib/ansible-source";
import type { UpdateAvailableView } from "@/app/(vm)/lib/update-available";
import type { MachineInfo } from "@/app/(vm)/lib/machine-info";
import { isHetznerLocation, locationLabel, sizeForRam } from "@/app/(vm)/lib/box-sizes";

/** Tone shared by the status pills across the console. */
export type AgentTone = "allow" | "ask" | "block" | "muted";

/** Everything the settings header shows about one agent. No secrets: see PUBLIC_VM_COLUMNS. */
export type AgentSettingsVm = {
  id: string;
  /** Hostname / subdomain slug. */
  name: string;
  /** Human name chosen at creation; null when the agent predates the field. */
  displayName: string | null;
  hostname: string;
  /** Where a browser reaches its pages (`agentPagesOrigin`); absent on a demo, which uses `https://<hostname>`. */
  pagesOrigin?: string;
  openPending?: boolean;
  status: string;
  secured: boolean;
  /**
   * Set when this box's Ansible came from somewhere other than the pinned production repo — a
   * dev-secured pair. Null on a production box, on an unsecured one, and on a box provisioned
   * before the column existed: to a reader those are the same, nothing unusual to say.
   */
  devBuild: DevBuildView | null;
  /** Null on an adopted box: we did not build it and do not know its size. */
  ramGb: number | null;
  serverType: string | null;
  /**
   * The box's REAL disk, in GB. Null on a box whose disk has never been read — every row written
   * before T-90, until somebody opens the resize dialog. Shown rather than the machine's catalogue
   * disk, because after a resize the two differ and only this one is true.
   */
  diskGb: number | null;
  zone: string | null;
  /** Hetzner location (`vm.internal_zone`); null on a box created before locations were recorded. */
  internalZone: string | null;
  ipv4: string | null;
  createdAt: string;
  errorMessage: string | null;
  /** Why it is stopped, while it is (docs/features/stop-reasons.md). */
  stopReason: VmStopReason | null;
  /** Setup progress the box reports while it installs (cloud-init → Ansible). */
  setup: { stage: VmProvisionReport["stage"]; task: string | null; at: string } | null;
  /** Permission requests waiting on a person for this box. */
  pendingRequests: number;
  /** An agent the organization runs on its own machine (docs/plans/byoc.md); null on a created one. */
  adopted?: import("@/app/(vm)/lib/adopted").AdoptedAgentView | null;
  /** Where it runs and on what (app/(vm)/lib/machine-info.ts); unknown facts are null. */
  machineInfo?: MachineInfo | null;
  /** An agent in Docker on one of this console's hosts (docs/plans/docker-provider.md); null elsewhere. */
  docker?: { memoryGb: number; dockerInside: boolean; /** Since when its way out should be locked and its host does not answer (ISO); absent when locked or not due. */ egressPendingSince?: string | null; /** Why: its host does not answer, or answers and would not stop it. */ egressPendingWhy?: "unreachable" | "stop_failed" | null; /** Why its pages cannot open now (its host's front proxy could not take its port); null when they can. */ pagesProblem?: string | null } | null;
};

export type AgentSettingsView = {
  vm: AgentSettingsVm;
  /** Owners and admins; a viewer role would get a read-only page. */
  canManage: boolean;
  /** The address the stop lines tell people to write to (`lib/support-address.ts`); absent or null leaves it out. */
  supportEmail?: string | null;
  /** How many agents the organization has, so Destroy can warn about the last one. */
  agentCount: number;
  /** The organization has a brain, which keeps the firewall up whatever happens to the agents. */
  hasBrain: boolean;
  /**
   * What this box and the organization's firewall are running. Either is null when that box has
   * never reported one — a box created before versions were tracked. Every role that can open
   * this page sees both: they are facts about the box, and no button is attached to them.
   */
  software: BoxSoftwareView | null;
  /**
   * A machine the organization runs: what it reports itself (its release and OpenClaw), shown in place
   * of `software`, which such a machine does not send. Null on a box ControlClaw created.
   */
  machine?: MachineSoftwareView | null;
  firewall: { software: BoxSoftwareView | null; available: UpdateAvailableView | null; machine?: MachineSoftwareView | null } | null;
  /**
   * The agent under the emergency stop (`docs/features/kill-switch.md`), or null when it is
   * running normally. Every role sees it: an agent that has been cut off is the first thing anyone
   * opening this page needs to know, and it is why half the buttons on it will not work.
   */
  killed: { state: AgentKillState; by: string | null; at: string | null; source: "org" | "agent"; openclawStopped: boolean; enforcement: "firewall" | "cloud_firewall" | null } | null;
};

const ZONE_LABEL: Record<string, string> = { eu: "EU", usa: "US" };

export function zoneLabel(zone: string | null): string {
  if (!zone) return "Your own machine";
  return ZONE_LABEL[zone] ?? zone.toUpperCase();
}

/**
 * The Size line: "Standard · 4 CPUs · 8 GB memory · 80 GB disk", from what is known, or null when
 * nothing is. The tier's name comes first on a created server because it is what was picked (see
 * `app/(vm)/lib/box-sizes.ts`). The disk is the box's own, measured, not the server type's catalogue
 * disk: a resize changes the type and leaves the disk alone, so after one the two differ on purpose.
 */
export function machineSizeLabel(info: Pick<MachineInfo, "cpus" | "memoryGb" | "diskGb" | "limits">): string | null {
  const tier = !info.limits && info.memoryGb ? sizeForRam(info.memoryGb) : null;
  const parts = [
    tier?.label ?? null,
    info.cpus ? `${info.cpus} ${info.cpus === 1 ? "CPU" : "CPUs"}` : null,
    info.memoryGb ? `${info.memoryGb} GB memory` : null,
    info.diskGb ? `${info.diskGb} GB disk` : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return info.limits ? `${parts.join(" · ")} (container limits)` : parts.join(" · ");
}

/**
 * "Nuremberg, Germany" for a box whose location we recognise, falling back to the coarse region for
 * a row written before locations were recorded. `location` is `vm.internal_zone`.
 */
export function boxLocationLabel(location: string | null | undefined, zone: string | null): string {
  if (location && isHetznerLocation(location)) return locationLabel(location);
  return zoneLabel(zone);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "2 Sep 2026", in UTC. Not `toLocaleDateString`: its month abbreviations differ between Node's
 * ICU and the browser's ("Sept" vs "Sep"), which is a hydration mismatch on every agent page.
 */
export function createdLabel(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
