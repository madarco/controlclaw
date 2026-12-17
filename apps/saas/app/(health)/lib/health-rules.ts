import { formatBytes } from "@controlclaw/console-ui/lib/format";
import type { VmAgentReach, VmStopReason } from "@/lib/db/schema/vm";
import { stopLine } from "@/app/(vm)/lib/stop-reason";
import type { AgentTemplateView } from "@/app/(templates)/lib/template-run.schema";
import type { AgentResourcesView, HealthFix, HealthLine, HealthStepResult, HealthTone } from "./health.schema";
import { HEALTH_STEP_TITLES } from "./health.schema";

/**
 * Facts in, plain words and fixes out. Everything the health check says is written here, so the
 * quick status, the Check dialog and the dashboard notice say the same thing about the same state.
 * No database, no network: the server gathers the facts, these decide what they mean.
 */

/** The firewall beats every ~5 s; after this long silent it counts as down (Doctor uses the same). */
export const FIREWALL_DOWN_MS = 90_000;
/** Quiet this long and it is "not reporting", before it counts as down. */
export const FIREWALL_QUIET_MS = 30_000;
/** The firewall reads every agent once a minute; three missed reads and the agent is unreachable. */
export const AGENT_UNREACHABLE_MS = 3 * 60_000;

export const DISK_WARN_PCT = 85;
export const DISK_ERR_PCT = 95;
export const MEMORY_WARN_PCT = 90;
/** Realtime calls fail past a few seconds of drift (docs/ops/t138-phone-realtime-clock-drift.md). */
export const CLOCK_WARN_MS = 3_000;
export const CLOCK_ERR_MS = 30_000;

export type FirewallFacts = {
  exists: boolean;
  status: string | null;
  lastSeenAt: Date | null;
  /** The proxy service, as the beat reports it: active | inactive | failed. */
  serviceStatus: string | null;
};

/** The agent's `/health/summary`, as the console reads it. */
export type BoxSummary = {
  now: number;
  /** `answers`: OpenClaw's own health route, as the agent's watchdog last found it. */
  openclaw: { state: string; gateway: boolean | null; answers?: boolean | null };
  /** `volume`: which of the agent's two volumes this is, the fuller one. Absent on an agent from before the meters, which reads `/` only. */
  disk: { usedPct: number; freeBytes: number; totalBytes?: number; volume?: "system" | "data" } | null;
  memory: { usedPct: number; totalBytes: number };
  /** Real CPU use over the agent's last sampling window. Absent on an agent from before the meters; null until its second sample; `unavailable` when the agent cannot read it. */
  cpu?: { usedPct: number; windowMs: number } | { unavailable: true } | null;
  load1: number;
  cpus: number;
  clock: { ntpSynced: boolean | null };
  dns: { ok: boolean; ms: number; reason?: string } | null;
  egress: { ok: boolean; ms: number; reason?: string } | null;
  rebootRequired: boolean;
  /** A new connection out of the agent; `jammed` when it failed while the firewall's proxy answered. */
  outbound?: { ok: boolean; jammed: boolean } | null;
  /** The tool call (or run) OpenClaw started longest ago and has not finished, past 15 minutes. */
  stalled?: { kind: "tool" | "run"; name: string | null; minutes: number } | null;
};

/** What came of the console asking the agent directly. */
export type ConsoleProbe =
  | { kind: "ok"; summary: BoxSummary; rttMs: number; at: number }
  /** The agent answered but its software has no health summary yet. */
  | { kind: "old" }
  | { kind: "down"; reason: "timeout" | "service_down" | "refused" }
  /** Not asked: the server is not running. */
  | { kind: "skipped" };

export type UpdateFacts = {
  updating: boolean;
  phase: string | null;
  lastChange: string | null;
  available: "available" | "current" | "unknown";
};

export type KillFacts = { orgEngaged: boolean; agentState: string | null };

const fix = (...kinds: HealthFix["kind"][]): HealthFix[] => kinds.map((kind) => ({ kind }) as HealthFix);

/**
 * Whether Doctor can run on this agent: its software says so (`doctor_v1`, vm-agent `software.ts`),
 * or the firewall reports the agent's Doctor key installed (`doctor_keys` on the beat). The second
 * covers an agent whose vm-agent is down: Doctor reaches it over SSH and does not need it.
 */
export function agentHasDoctor(
  software: { features?: string[] | null } | null | undefined,
  firewall?: { vmId: string; reach: { doctorKeys?: string[] } | null | undefined },
): boolean {
  if (software?.features?.includes("doctor_v1")) return true;
  return !!firewall && (firewall.reach?.doctorKeys?.includes(firewall.vmId) ?? false);
}

/**
 * The fixes as this agent can use them. On software without Doctor, "Open Doctor" leads to a tab
 * that can only say "update first", so the agent's logs and Update stand in for it.
 */
export function doctorFixes(fixes: HealthFix[], doctor: boolean): HealthFix[] {
  if (doctor || !fixes.some((f) => f.kind === "doctor")) return fixes;
  const out: HealthFix[] = [];
  for (const f of fixes.flatMap((f) => (f.kind === "doctor" ? fix("logs", "update") : [f]))) if (!out.some((o) => o.kind === f.kind)) out.push(f);
  return out;
}

export function worst(tones: HealthTone[]): HealthTone {
  if (tones.includes("err")) return "err";
  if (tones.includes("warn")) return "warn";
  if (tones.includes("ok")) return "ok";
  return "neutral";
}

function ago(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} seconds`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.round(m / 60);
  return `${h} hour${h === 1 ? "" : "s"}`;
}

export function firewallUp(f: FirewallFacts, now: Date): boolean {
  return f.exists && !!f.lastSeenAt && now.getTime() - f.lastSeenAt.getTime() < FIREWALL_DOWN_MS;
}

export function firewallLine(f: FirewallFacts, now: Date): HealthLine {
  const id = "firewall";
  if (!f.exists) return { id, tone: "err", title: "This organization has no firewall", detail: "Agents reach the internet only through the firewall. Contact support.", fixes: fix("support") };
  if (f.status === "creating" || f.status === "initializing") return { id, tone: "neutral", title: "The firewall is being set up", detail: "This takes a few minutes.", fixes: fix("firewall-page") };
  if (!f.lastSeenAt) return { id, tone: "err", title: "The firewall has never reported in", detail: null, fixes: fix("firewall-page", "support") };
  const quiet = now.getTime() - f.lastSeenAt.getTime();
  if (quiet >= FIREWALL_DOWN_MS)
    return {
      id,
      tone: "err",
      title: "The firewall is down",
      detail: `It last checked in ${ago(quiet)} ago. Your agents can’t reach the internet or their channels until it’s back. Power it on or reboot it from the Firewall page.`,
      fixes: fix("firewall-page", "support"),
    };
  if (quiet >= FIREWALL_QUIET_MS) return { id, tone: "warn", title: "The firewall isn’t reporting in", detail: `Last heard from ${ago(quiet)} ago. It may be restarting.`, fixes: fix("firewall-page") };
  if (f.serviceStatus && f.serviceStatus !== "active")
    return { id, tone: "err", title: "The firewall’s proxy is stopped", detail: "The server is up, but the proxy your agents go through isn’t running.", fixes: fix("restart-firewall", "firewall-logs") };
  return { id, tone: "ok", title: "Firewall is up", detail: null, fixes: [] };
}

/** Whether the firewall reached this agent recently, from what it reports on its beat. */
/**
 * Whether the firewall reached this agent recently, from what it reports on its beat. `since` is
 * when the agent's row last changed (a power on, a resize): the firewall's reads from before then
 * say nothing about the box as it is now, so it gets the full window again from that moment.
 */
export function firewallReaches(reach: VmAgentReach | null | undefined, now: Date, since?: Date | null): boolean | null {
  if (!reach) return null;
  // A report the firewall has not refreshed for this long is about a box that may have changed
  // since (or comes from a firewall that is itself down): it says nothing either way.
  if (now.getTime() - Date.parse(reach.at) >= AGENT_UNREACHABLE_MS) return null;
  if (reach.ok) return true;
  // Failing since: when the firewall saw the first failure, falling back to the last success for a
  // firewall older than `downSince`. Never earlier than the agent's own last change.
  const start = reach.downSince ? Date.parse(reach.downSince) : reach.lastOkAt ? Date.parse(reach.lastOkAt) : 0;
  if (!start) return null;
  return now.getTime() - Math.max(start, since?.getTime() ?? 0) < AGENT_UNREACHABLE_MS;
}

export function agentLine(
  vm: { status: string; errorMessage: string | null; updatedAt?: Date | null; /** Why it is off (docs/features/stop-reasons.md). */ stopReason?: VmStopReason | null },
  probe: ConsoleProbe,
  reach: VmAgentReach | null | undefined,
  fwUp: boolean,
  now: Date,
  /** Whether this agent's software has Doctor (`doctor_v1`). */
  doctor = true,
  /** The address the stop lines tell people to write to (`lib/support-address.ts`); null leaves it out. */
  support: string | null = null,
): HealthLine {
  const id = "agent";
  switch (vm.status) {
    case "off": {
      const stop = vm.stopReason?.layer === "server" ? stopLine(vm.stopReason, { now, support }) : null;
      if (!stop) return { id, tone: "err", title: "The agent’s server is turned off", detail: null, fixes: fix("turn-on-agent") };
      // A plan that ended or a suspension: starting it is refused. ControlClaw's own stop is support's
      // to undo. Neither is offered here.
      const startable = stop.action === "start" || stop.action === "doctor";
      return { id, tone: stop.unexpected ? "err" : "neutral", title: stop.label, detail: stop.detail, fixes: startable ? fix("turn-on-agent") : [] };
    }
    case "creating":
    case "initializing":
      return { id, tone: "neutral", title: "The agent is being set up", detail: "A new agent takes a few minutes.", fixes: [] };
    case "resizing":
      // A resize powers the server off on purpose; it is not reachable until it finishes.
      return { id, tone: "neutral", title: "The agent’s server is resizing", detail: "It is off for a few minutes while it resizes.", fixes: [] };
    case "starting":
    case "stopping":
      if (probe.kind === "ok" || probe.kind === "old") return { id, tone: "ok", title: "Agent is online", detail: `It answers, though ControlClaw still lists its server as ${vm.status}.`, fixes: [] };
      // A server stuck in a transition reads like this for ever; the firewall says whether it is.
      if (firewallReaches(reach, now, vm.updatedAt) === false)
        return {
          id,
          tone: "err",
          title: "The agent is unreachable",
          detail: `Its server has been ${vm.status} for a while and nothing on it answers.`,
          fixes: fix(...(fwUp ? (["doctor"] as const) : (["firewall-page"] as const)), "support"),
        };
      return { id, tone: "neutral", title: `The agent’s server is ${vm.status}`, detail: null, fixes: [] };
    case "deleting":
      return { id, tone: "neutral", title: "The agent is being deleted", detail: null, fixes: [] };
    case "error":
      return { id, tone: "err", title: "The agent hit an error", detail: vm.errorMessage, fixes: fix(...(fwUp ? (["doctor"] as const) : []), "support") };
  }
  if (probe.kind === "ok" || probe.kind === "old") return { id, tone: "ok", title: "Agent is online", detail: null, fixes: [] };
  if (probe.kind === "skipped") return { id, tone: "neutral", title: "Agent not checked", detail: null, fixes: [] };
  const fwSees = fwUp ? firewallReaches(reach, now, vm.updatedAt) : null;
  if (probe.reason === "service_down")
    return {
      id,
      tone: "err",
      title: "The agent’s management service isn’t answering",
      detail: `The server is up, but the service ControlClaw talks to is down. Restart and Update cannot reach it.${doctor ? " Doctor works without it." : ""}`,
      // Logs and Update go through that same service, so without Doctor only support is left.
      fixes: fix(...(fwUp && doctor ? (["doctor"] as const) : []), "support"),
    };
  if (fwSees === true)
    return {
      id,
      tone: "warn",
      title: "ControlClaw can’t reach the agent, but its firewall can",
      detail: "The agent is running behind its firewall. The console’s route to it is down, most likely because of a certificate or DNS problem at ControlClaw.",
      fixes: fix("doctor", "support"),
    };
  return {
    id,
    tone: "err",
    title: "The agent is unreachable",
    detail: !fwUp
      ? "ControlClaw can’t reach it, and the firewall is down too."
      : fwSees === false
        ? "Neither ControlClaw nor the firewall can reach it. The server may be stuck or out of memory."
        : "ControlClaw can’t reach it. Check asks the firewall too.",
    fixes: fix(...(fwUp ? (["doctor"] as const) : (["firewall-page"] as const)), "support"),
  };
}

/**
 * `more` is what the agent's watchdog adds on newer software: whether OpenClaw answers its own
 * health route, and a call that has been running for a long time. Both only matter while it runs.
 */
export function openclawLine(state: string | null, more?: { answers?: boolean | null; stalled?: BoxSummary["stalled"] }): HealthLine {
  const id = "openclaw";
  switch (state) {
    case "running":
      if (more?.answers === false)
        return {
          id,
          tone: "err",
          title: "OpenClaw isn’t answering",
          detail: "It’s running but stopped responding. Restart it now, or the agent restarts it by itself after two minutes.",
          fixes: fix("restart-agent", "logs"),
        };
      if (more?.stalled) {
        const s = more.stalled;
        const mins = `${s.minutes} minutes`;
        return {
          id,
          tone: "warn",
          title: s.kind === "tool" ? `A ${s.name ?? "tool"} call has been running for ${mins}` : `One request has made no progress for ${mins}`,
          detail: "The agent may be stuck and may not answer until it ends. Restarting OpenClaw stops it.",
          fixes: fix("restart-agent", "logs"),
        };
      }
      return { id, tone: "ok", title: "OpenClaw is running", detail: null, fixes: [] };
    case "starting":
      return { id, tone: "warn", title: "OpenClaw is starting", detail: "It takes up to half a minute after a restart.", fixes: [] };
    case "restarting":
      return { id, tone: "warn", title: "OpenClaw is restarting", detail: null, fixes: [] };
    case "crashing":
      return { id, tone: "err", title: "OpenClaw keeps crashing", detail: "It starts and stops again every few seconds. Check the log for the reason.", fixes: fix("logs", "doctor", "update") };
    case "stopped":
      return { id, tone: "err", title: "OpenClaw is stopped", detail: "The agent doesn’t answer anyone while it’s stopped. Start it to bring it back.", fixes: fix("start-agent", "logs") };
    case "failed":
      return { id, tone: "err", title: "OpenClaw stopped with an error", detail: null, fixes: fix("restart-agent", "logs", "doctor") };
    default:
      // The agent could not read its own service (`unknown`), or did not say. Not "stopped": the
      // agent may well be answering (prod, 2026-10-08).
      return { id, tone: "neutral", title: "OpenClaw’s state is unknown", detail: "The agent couldn’t say whether OpenClaw is running. If it replies to messages, it is.", fixes: fix("logs") };
  }
}

/** `doctor`: whether this agent's software has Doctor (`doctor_v1`); its logs say why otherwise. */
export function updateLine(u: UpdateFacts, doctor = true): HealthLine {
  const id = "update";
  if (u.updating) return { id, tone: "neutral", title: "Updating now", detail: "The agent goes quiet for a few minutes while it updates.", fixes: [] };
  if (u.phase === "failed" || u.lastChange === "failed")
    return doctor
      ? { id, tone: "err", title: "The last update failed", detail: "Try again. If it fails twice, Doctor can look at why.", fixes: fix("update", "doctor") }
      : { id, tone: "err", title: "The last update failed", detail: "Try again. If it fails twice, the agent’s logs show why.", fixes: fix("update", "logs") };
  if (u.available === "available") return { id, tone: "warn", title: "An update is available", detail: null, fixes: fix("update") };
  if (u.available === "current") return { id, tone: "ok", title: "Software is up to date", detail: null, fixes: [] };
  return { id, tone: "neutral", title: "Couldn’t check for updates", detail: null, fixes: [] };
}

/**
 * What stands between the firewall and this agent that is not the network. Null when nothing does.
 *
 * `tooOld`: the agent has seen its firewall's tokens bound to one request each and takes no other
 * (docs/infrastructure.md, "Firewall tokens"), and the firewall now runs software from before that:
 * it was rolled back. Every call it makes to the agent is refused, so this is said in words
 * instead of leaving a row of unexplained failures. `moved`: the control plane now names the agent
 * at another address than the one the firewall first knew it at.
 */
export function firewallCallsLine(f: { agentBound: boolean; firewallBinds: boolean | null; moved: { pinned: string; now: string } | null }): HealthLine | null {
  if (f.agentBound && f.firewallBinds === false)
    return {
      id: "firewall-calls",
      tone: "err",
      title: "The firewall is too old for this agent",
      detail: "This agent only accepts calls from an updated firewall, and its firewall runs older software. Settings, updates and shell access can’t reach the agent until the firewall is updated.",
      fixes: fix("firewall-page"),
    };
  if (f.moved)
    return {
      id: "firewall-calls",
      tone: "warn",
      title: "This agent’s address changed",
      detail: `Your firewall first knew this agent at ${f.moved.pinned}. ControlClaw now gives ${f.moved.now}, and the firewall calls it there. Opening the agent still goes by the first address. If you did not expect a change, contact support.`,
      fixes: fix("support"),
    };
  return null;
}

/** Null when nothing is stopped: the line is shown only when the switch is on. */
export function killLine(k: KillFacts): HealthLine | null {
  if (k.orgEngaged) return { id: "kill", tone: "err", title: "The emergency stop is on for every agent", detail: "Web access is blocked and OpenClaw is stopped until you release it.", fixes: fix("kill-switch") };
  if (k.agentState === "failed")
    return { id: "kill", tone: "warn", title: "The emergency stop couldn’t stop this agent", detail: "Its firewall keeps trying. The agent may still be online.", fixes: fix("kill-switch") };
  if (k.agentState && k.agentState !== "off")
    return { id: "kill", tone: "err", title: "The emergency stop is on for this agent", detail: "Web access is blocked and OpenClaw is stopped until you release it.", fixes: fix("kill-switch") };
  return null;
}

/**
 * An update needs the server to restart, and the automatic restart is put off while no other box can
 * open the agent's disk (`cc-reprovision`, `app/(vm)/lib/disk-pairing.ts`). Said here so that a
 * restart that waits is seen, also when pairing never completes. Null when nothing waits.
 */
export function restartWaitingLine(f: { rebootRequired: boolean; unpaired: boolean }): HealthLine | null {
  if (!f.rebootRequired || !f.unpaired) return null;
  return {
    id: "restart-waiting",
    tone: "warn",
    title: "Restart waiting: this disk isn’t paired",
    detail: "An update needs this agent’s server to restart. The restart waits while no other box can open its disk, or it would come back locked. See its Encrypted disk section; if it stays unpaired, check that your firewall is running.",
    fixes: fix("firewall-page"),
  };
}

/** Null when the agent does not use the included AI tokens. */
export function creditLine(usesIncluded: boolean, c: { state: string; paused: boolean; orgExhausted: boolean }): HealthLine | null {
  if (!usesIncluded) return null;
  if (c.orgExhausted) return { id: "credit", tone: "err", title: "This month’s included AI tokens are used up", detail: "Add your own model key to keep the agent answering.", fixes: fix("model") };
  if (c.paused || c.state === "empty")
    return { id: "credit", tone: "err", title: "ControlClaw has paused included AI", detail: "ControlClaw is adding credit to restore it. Your own model key keeps the agent answering meanwhile.", fixes: fix("model") };
  return { id: "credit", tone: "ok", title: "Included AI is available", detail: null, fixes: [] };
}

/** How far the box's clock is from ours, allowing for the round trip. */
export function clockDriftMs(summary: Pick<BoxSummary, "now">, at: number, rttMs: number): number {
  const drift = Math.abs(summary.now - (at - rttMs / 2));
  return Math.max(0, drift - rttMs / 2);
}

/** No agent has a disk or memory near this (a petabyte); a larger number is not a size. */
const MAX_BYTES = 1e15;
const bytesOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_BYTES ? Math.round(v) : null);

/**
 * An agent has two volumes that fill up, and reports the fuller one with a fixed code. `system` is
 * the server's disk. `data` is the encrypted container OpenClaw's home is in: its files, memory
 * and workspace. An owner or admin can make the container larger ("Add storage"), within what the
 * server's disk can spare; a resize changes memory and CPU only and leaves the server's disk as it
 * was (`upgrade_disk: false`).
 */
const DISK_NAME = { system: "the server’s disk", data: "the agent’s own storage" } as const;
const DISK_LABEL = { system: "Server’s disk", data: "Agent’s own storage" } as const;
const DISK_ADVICE = {
  system: "Resizing the agent adds memory and CPU, not disk space. Doctor can find what is taking the space; contact support if it needs a larger disk.",
  data: "This is where the agent keeps its files and memory. Add storage, or delete files the agent no longer needs (Files tab). A larger server doesn’t add to it.",
} as const;

/** The volume code, when it is one of the two the console knows. */
export function diskVolume(disk: unknown): "system" | "data" | null {
  const v = disk && typeof disk === "object" ? (disk as { volume?: unknown }).volume : undefined;
  return v === "system" || v === "data" ? v : null;
}

export function systemLine(summary: BoxSummary, driftMs: number): HealthLine {
  const parts: string[] = [];
  let tone: HealthTone = "ok";
  const fixes: HealthFix[] = [];
  const raise = (t: HealthTone) => (tone = worst([tone, t]));
  const volume = diskVolume(summary.disk);
  if (summary.disk) {
    const pct = Math.round(summary.disk.usedPct);
    const size = bytesOf(summary.disk.totalBytes);
    parts.push(`${volume ? `${DISK_NAME[volume]}${size ? ` (${formatBytes(size)})` : ""} is` : "disk"} ${pct}% full`);
    if (pct >= DISK_ERR_PCT) raise("err");
    else if (pct >= DISK_WARN_PCT) raise("warn");
  }
  const mem = Math.round(summary.memory.usedPct);
  parts.push(`memory ${mem}% used`);
  if (mem >= MEMORY_WARN_PCT) raise("warn");
  if (driftMs >= CLOCK_ERR_MS) {
    raise("err");
    parts.push(`clock ${Math.round(driftMs / 1000)} s off`);
  } else if (driftMs >= CLOCK_WARN_MS || summary.clock.ntpSynced === false) {
    raise("warn");
    parts.push(driftMs >= CLOCK_WARN_MS ? `clock ${Math.round(driftMs / 1000)} s off` : "clock not synced");
  } else parts.push("clock in sync");
  if (tone !== "ok") fixes.push({ kind: "doctor" });
  const diskFull = !!summary.disk && Math.round(summary.disk.usedPct) >= DISK_WARN_PCT;
  // The agent's own storage can be made larger from here (docs/features/disk-encryption.md). The
  // server's disk cannot, so the way out there is to free space or ask us.
  if (diskFull && volume === "data") fixes.push({ kind: "add-storage" });
  if (diskFull && volume) fixes.push({ kind: "support" });
  const diskTitle = volume ? `${DISK_NAME[volume].charAt(0).toUpperCase()}${DISK_NAME[volume].slice(1)} is nearly full` : "The disk is nearly full";
  const title = tone === "ok" ? "Disk, memory and clock are fine" : diskFull ? diskTitle : driftMs >= CLOCK_WARN_MS || summary.clock.ntpSynced === false ? "The clock is off" : "Memory is nearly full";
  const sentence = parts.join(", ");
  const advice = diskFull && volume ? ` ${DISK_ADVICE[volume]}` : "";
  return { id: "system", tone, title, detail: sentence.charAt(0).toUpperCase() + sentence.slice(1) + "." + advice, fixes };
}

/**
 * `fwUp` false: the firewall is down, so a restart command could not reach it and its logs cannot
 * open; send people to its page, which can power it on. Up: restart it, or read its logs.
 */
export function networkLine(summary: BoxSummary, fwUp = true): HealthLine {
  const fwFix = fwUp ? fix("restart-firewall", "firewall-logs") : fix("firewall-page");
  const dnsBad = summary.dns && !summary.dns.ok;
  const egressBad = summary.egress && !summary.egress.ok;
  if (egressBad)
    return { id: "network", tone: "err", title: "The agent can’t reach the firewall’s proxy", detail: "All of its web access goes through the firewall, so nothing gets out.", fixes: fwFix };
  if (dnsBad) return { id: "network", tone: "err", title: "Names don’t resolve on the agent", detail: "The firewall answers the agent’s DNS. Try restarting the firewall.", fixes: fwFix };
  // The proxy accepts a connection, yet a new connection made the ordinary way does not get out.
  if (summary.outbound && !summary.outbound.ok)
    return summary.outbound.jammed
      ? {
          id: "network",
          tone: "err",
          title: "The agent’s web access is stuck",
          detail: "New connections from the agent aren’t going out, although its firewall answers. The agent restarts that part by itself within two minutes. If it stays like this, update the agent.",
          fixes: fix("update", "doctor"),
        }
      : { id: "network", tone: "err", title: "The agent’s connections aren’t getting through the firewall", detail: "The firewall’s proxy is reachable but doesn’t pass on the agent’s connections.", fixes: fwFix };
  if (!summary.dns && !summary.egress) return { id: "network", tone: "neutral", title: "This agent has no firewall route to test", detail: null, fixes: [] };
  return { id: "network", tone: "ok", title: "DNS and web access work", detail: null, fixes: [] };
}

const MODEL_REASONS: Record<string, string> = {
  auth: "The provider refused the key or sign-in. Sign in again or replace the key.",
  billing: "The provider reported a billing problem. Check the account’s credit.",
  rate_limit: "The provider’s rate limit was reached. Try again in a minute.",
  timeout: "The provider didn’t answer in time.",
  // OpenClaw also reports `format` when the 8-token test produced no visible text, which a
  // reasoning model can do while working fine. So it is a warning, and says both.
  format: "The model gave no test answer. Either the provider refuses this model, or it spent the tiny test budget thinking. If the agent doesn’t reply to messages, pick another model.",
  no_model: "No model is set for this agent.",
  no_gateway: "OpenClaw’s gateway isn’t answering, so the model couldn’t be asked.",
  unsupported: "This agent’s OpenClaw can’t run the check. Update it.",
  unknown: "The check failed for an unknown reason. Run it again.",
};

/**
 * `slowStart`: the primary model runs on a ChatGPT sign-in (Codex), whose runtime starts a helper
 * and reads the account before its first request. The agent's own answer to `/health/model` says
 * so on a vm-agent that knows; the console also knows it from the binding.
 */
export function modelStep(r: { ok: boolean; ms?: number; provider: string | null; reason?: string; slowStart?: boolean }): Omit<HealthStepResult, "step"> {
  const title = HEALTH_STEP_TITLES.model;
  if (r.ok) return { status: "ok", title, detail: `${r.provider ?? "The provider"} answered${typeof r.ms === "number" ? ` in ${(r.ms / 1000).toFixed(1)} s` : ""}.`, fixes: [] };
  const reason = r.reason ?? "unknown";
  // A timeout is not evidence that anything is wrong on a runtime that is slow to start: the
  // agent answered on Telegram while this said it did not (prod, 2026-10-08). Sign-in and billing
  // refusals still fail below.
  if (reason === "timeout" && r.slowStart)
    return {
      status: "warn",
      title,
      detail: "The model was slow to answer the test. A ChatGPT sign-in can take a minute to start. If the agent replies to messages, it is working. Run Check again to test once more.",
      fixes: [],
    };
  return {
    status: reason === "rate_limit" || reason === "unsupported" || reason === "format" ? "warn" : "fail",
    title,
    detail: MODEL_REASONS[reason] ?? MODEL_REASONS.unknown!,
    fixes: reason === "unsupported" ? fix("update") : reason === "rate_limit" || reason === "timeout" ? [] : fix("model"),
  };
}

export type ChannelFacts = { label: string; connected: boolean | null; lastError: string | null; setupFailed: boolean };

export function channelsStep(channels: ChannelFacts[]): Omit<HealthStepResult, "step"> {
  const title = HEALTH_STEP_TITLES.channels;
  if (channels.length === 0) return { status: "ok", title, detail: "No channels are set up for this agent.", fixes: [] };
  const bad = channels.filter((c) => c.connected === false || c.setupFailed);
  if (bad.length === 0) return { status: "ok", title, detail: `${channels.map((c) => c.label).join(", ")} connected.`, fixes: [] };
  return {
    status: "fail",
    title,
    detail: bad.map((c) => `${c.label} is not connected${c.lastError ? `: ${c.lastError.trim().replace(/[.\s]+$/, "")}` : ""}.`).join(" "),
    fixes: fix("channels", "logs"),
  };
}

/** A quick-status line as a Check step. */
export function lineAsStep(line: HealthLine, title: string): Omit<HealthStepResult, "step"> {
  return {
    status: line.tone === "err" ? "fail" : line.tone === "warn" ? "warn" : "ok",
    title,
    detail: line.tone === "ok" ? line.detail : [line.title, line.detail].filter(Boolean).join(". "),
    fixes: line.fixes,
  };
}

/** The dashboard notice: one line per thing that is down, nothing when all is well. */
/** `subject` is the agent's name, shown bold before `text`; null for the firewall line. */
export type DashboardHealthNotice = { vmId: string | null; subject: string | null; text: string };

export function dashboardNotices(
  firewall: FirewallFacts | null,
  agents: Array<{ id: string; name: string; status: string; updatedAt?: Date | null }>,
  reach: Record<string, VmAgentReach> | null,
  now: Date,
): DashboardHealthNotice[] {
  // Running, or stuck in a transition: a server that has been "stopping" for ten minutes is down.
  const running = agents.filter((a) => ["running", "starting", "stopping"].includes(a.status));
  if (!firewall || running.length === 0) return [];
  // Only a firewall that should be up: one that is off or being built has its own notice already.
  if (firewall.exists && firewall.status === "running" && firewall.lastSeenAt && !firewallUp(firewall, now)) return [{ vmId: running[0]!.id, subject: null, text: "The firewall is down, so your agents can’t reach the internet." }];
  if (!reach) return [];
  return running.filter((a) => reach[a.id] && firewallReaches(reach[a.id], now, a.updatedAt) === false).map((a) => ({ vmId: a.id, subject: a.name, text: "is unreachable. Its firewall hasn’t reached it for a few minutes." }));
}

/** The agent's `GET /health/patches` (vm-agent patch-check.ts). */
export type PatchReport = {
  openclaw: string | null;
  items: Array<{ id: string; status: "ok" | "mismatch" | "unpatched" | "missing" | "not_installed" | "unknown"; expected?: string | null; actual?: string | null }>;
};

type PatchProblem = { tone: "err" | "warn"; text: string };

/** One plain sentence per broken item, naming the feature it breaks. Null when the item is fine. */
export function patchProblem(item: PatchReport["items"][number], report: PatchReport, phoneInstalled: boolean): PatchProblem | null {
  const oc = report.openclaw ? `OpenClaw ${report.openclaw}` : "This OpenClaw version";
  const reviewed = item.expected ? ` (ControlClaw’s fixes are reviewed for ${item.expected})` : "";
  const s = item.status;
  if (s === "ok" || s === "not_installed" || s === "unknown") return null;
  switch (item.id) {
    case "meetings_runtime":
      if (s === "mismatch") return { tone: "err", text: `Meetings can’t join: ${oc} isn’t supported yet${reviewed}.` };
      if (s === "unpatched") return { tone: "err", text: "Meetings can’t join: ControlClaw’s meeting fixes aren’t applied to OpenClaw. Update applies them again." };
      return { tone: "err", text: "Meetings can’t join: the Google Meet add-on isn’t installed." };
    case "meetings_plugin":
      if (s === "mismatch") return { tone: "err", text: `Meetings can’t join: the Google Meet plugin is ${item.actual ?? "a different version"}${reviewed}.` };
      return null; // `meetings_runtime` already says the plugin is missing.
    case "phone_plugin":
      if (s === "mismatch") return { tone: "err", text: `Phone calls can’t connect: the voice-call plugin is ${item.actual ?? "a version"} ControlClaw has not reviewed${reviewed}.` };
      if (s === "unpatched") return { tone: "err", text: "Phone calls can’t connect: ControlClaw’s phone fixes aren’t applied. Saving the number’s settings again applies them." };
      return { tone: "err", text: "Phone calls can’t connect: part of the voice-call plugin is missing." };
    case "phone_runtime":
      if (!phoneInstalled) return null;
      return { tone: "warn", text: `Live phone calls fall back to the slower classic voice: ${oc} isn’t supported yet for them.` };
    case "voice_adapter":
      return { tone: "err", text: "Meeting and phone voice can’t start: ControlClaw’s voice add-on is missing or out of date." };
    case "wake":
      return { tone: "warn", text: "Wake words are only picked up from the transcript, a few seconds late: the local listener isn’t installed." };
    case "meeting_guard":
      return { tone: "warn", text: "Meetings may use the agent’s everyday browser instead of the guest one: the meeting guard is missing." };
    case "browser_stealth":
      return { tone: "warn", text: "Some websites may block the agent’s browser: its stealth version isn’t installed for this OpenClaw." };
    case "email_cli":
      return { tone: "err", text: "Email can’t send or read: the AgentMail tool is missing for this machine." };
    case "model_provider":
      return { tone: "err", text: "The agent can’t answer: its model provider isn’t set up in OpenClaw." };
    case "openclaw_patch":
      return { tone: "warn", text: `A newer OpenClaw patch${item.actual ? ` (${item.actual})` : ""} is waiting for review. The agent stays on ${oc} until a ControlClaw release supports it.` };
    default:
      return null;
  }
}

export function patchesStep(report: PatchReport, updateAvailable: boolean): Omit<HealthStepResult, "step"> {
  const title = HEALTH_STEP_TITLES.patches;
  const phoneInstalled = report.items.some((i) => i.id === "phone_plugin" && i.status !== "not_installed");
  const problems = report.items.map((i) => patchProblem(i, report, phoneInstalled)).filter((p): p is PatchProblem => !!p);
  if (problems.length === 0) return { status: "ok", title, detail: `${report.openclaw ? `OpenClaw ${report.openclaw}: e` : "E"}very patch and add-on matches.`, fixes: [] };
  const status = problems.some((p) => p.tone === "err") ? "fail" : "warn";
  const fixes: HealthFix[] = updateAvailable ? [{ kind: "update" }, { kind: "support" }] : [{ kind: "support" }];
  return { status, title, detail: [...problems.map((p) => p.text), ...(updateAvailable ? ["A newer release is available and may fix it."] : [])].join("\n"), fixes };
}

/**
 * The agent's template: how many of its steps still hold, from the agent's own last check
 * (docs/features/agent-templates.md). Only for a template with steps that has been applied.
 */
export function templateLine(t: Pick<AgentTemplateView, "template" | "state" | "steps" | "verify">): HealthLine | null {
  if (!t.template || !t.steps.length || (t.state !== "applied" && t.state !== "failed")) return null;
  const name = t.template.name;
  const titles = (status: AgentTemplateView["steps"][number]["status"], optional?: boolean) =>
    t.steps
      .filter((s) => s.status === status && (optional === undefined || !!s.optional === optional))
      .map((s) => s.title)
      .join("; ");
  // The run stopped at a step and nothing has been checked since: say where, not a count.
  if (t.state === "failed" && !t.verify) return { id: "template", tone: "warn", title: "Template: not fully applied", detail: `${name}. Stopped at: ${titles("failed", false)}`, fixes: [{ kind: "logs" }] };
  // The steps as the console shows them: the agent's own from its last check, the ControlClaw
  // settings from the console's own reading.
  const holds = t.steps.filter((s) => s.status === "ok" || s.status === "changed").length;
  const title = `Template: ${holds} of ${t.steps.length} steps hold`;
  if (holds === t.steps.length) return { id: "template", tone: "ok", title, detail: name, fixes: [] };
  const why = [
    ["No longer as the template set it", titles("failed", false)],
    ["An optional step failed", titles("failed", true)],
    ["An owner has to confirm", titles("unconfirmed")],
    ["Changed since the template set it", titles("changed-since")],
    ["Couldn’t be checked", titles("unchecked")],
    ["No mailbox yet", titles("not-yet")],
    ["Not applied yet", [titles("waiting"), titles("not-run")].filter(Boolean).join("; ")],
  ]
    .filter(([, which]) => which)
    .map(([label, which]) => `${label}: ${which}`)
    .join(". ");
  return { id: "template", tone: "warn", title, detail: `${name}. ${why}`, fixes: [] };
}

const pctOf = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100 ? Math.round(v * 10) / 10 : null);
const field = (v: unknown, key: string): unknown => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined);

/**
 * The meters on the agent's Home tab, from what the agent answered. The agent is not trusted: a
 * percentage that is not a finite number from 0 to 100, or a size that is not a plausible byte
 * count, is dropped and its meter shows a dash. Only numbers leave here.
 */
export function resourcesView(probe: ConsoleProbe, now: Date): AgentResourcesView {
  if (probe.kind === "skipped") return { state: "off" };
  if (probe.kind === "down") return { state: "unreachable" };
  if (probe.kind === "old") return { state: "old" };
  const s: unknown = probe.summary;
  const cpu = field(s, "cpu");
  const cores = field(s, "cpus");
  const memory = field(s, "memory");
  const disk = field(s, "disk");
  const memPct = pctOf(field(memory, "usedPct"));
  const memTotal = bytesOf(field(memory, "totalBytes"));
  const diskPct = pctOf(field(disk, "usedPct"));
  const diskFree = bytesOf(field(disk, "freeBytes"));
  const diskTotal = bytesOf(field(disk, "totalBytes"));
  // A size that contradicts the other is not shown: free space is never more than the disk.
  const sizes = diskFree !== null && diskTotal !== null && diskTotal > 0 && diskFree <= diskTotal;
  return {
    state: "ok",
    cpu: {
      usedPct: field(cpu, "unavailable") === true ? null : pctOf(field(cpu, "usedPct")),
      cores: typeof cores === "number" && Number.isInteger(cores) && cores >= 1 && cores <= 1024 ? cores : null,
      // No field at all: an agent from before the meters. Null: it has not measured yet.
      // `unavailable`: it tried for two windows and could not read its own CPU counters.
      wait: cpu === undefined ? "update" : cpu === null ? "measuring" : field(cpu, "unavailable") === true ? "unavailable" : null,
    },
    memory: memPct === null ? null : { usedPct: memPct, totalBytes: memTotal !== null && memTotal > 0 ? memTotal : null },
    disk: diskPct === null ? null : { usedPct: diskPct, freeBytes: sizes || diskTotal === null ? diskFree : null, totalBytes: sizes ? diskTotal : null, volume: diskVolume(disk) },
    // Only from an agent that reports it: an older one has no uptime to show.
    ...(field(s, "uptimeS") !== undefined ? { uptime: uptimeOf(s, now) } : {}),
    checkedAt: now.toISOString(),
  };
}

/**
 * The agent's `uptimeS` and `openclawSince` (its own clock, epoch ms) as moments on the console's
 * clock: OpenClaw's start is moved by how far the agent's clock is from the console's, so a box
 * whose clock drifted (T-138) still says the right "running for".
 */
export function uptimeOf(summary: unknown, now: Date): { bootedAt: string | null; openclawSince: string | null; openclawStopped: boolean } {
  const up = field(summary, "uptimeS");
  const boxNow = field(summary, "now");
  const since = field(summary, "openclawSince");
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const at = (ms: number) => new Date(Math.min(now.getTime(), ms)).toISOString();
  return {
    bootedAt: finite(up) ? at(now.getTime() - up * 1000) : null,
    openclawSince: finite(since) && finite(boxNow) ? at(now.getTime() - Math.max(0, boxNow - since)) : null,
    // No start time is also what a slow `systemctl` gives; only the agent's own state says stopped.
    openclawStopped: ["stopped", "failed"].includes(String(field(field(summary, "openclaw"), "state"))),
  };
}

/** The meter's colour, by the thresholds the Doctor tab warns at. CPU has none: a busy moment is normal. */
export function meterTone(kind: "cpu" | "memory" | "disk", usedPct: number): "ok" | "warn" | "err" {
  // On the whole number the meter shows, as `systemLine` does: "85%" is never the normal colour.
  const pct = Math.round(usedPct);
  if (kind === "disk") return pct >= DISK_ERR_PCT ? "err" : pct >= DISK_WARN_PCT ? "warn" : "ok";
  if (kind === "memory") return pct >= MEMORY_WARN_PCT ? "warn" : "ok";
  return "ok";
}

/** "3.1 GB", "12 GB", "640 MB" (shared with the firewall panel's views). */
export { formatBytes };

/** "3.1 of 8 GB": what is in use, out of the agent's memory. */
export function memoryDetail(m: { usedPct: number; totalBytes: number | null }): string | null {
  if (m.totalBytes === null) return null;
  const used = formatBytes((m.totalBytes * m.usedPct) / 100);
  const total = formatBytes(m.totalBytes);
  const unit = total.slice(total.indexOf(" "));
  return `${used.endsWith(unit) ? used.slice(0, -unit.length) : used} of ${total}`;
}

/**
 * "Server's disk: 12 GB free of 80 GB", "Agent's own storage: 1.5 GB free of 21 GB", or
 * "12 GB free" from an agent that says neither which volume it is nor how large.
 */
export function diskDetail(d: { freeBytes: number | null; totalBytes: number | null; volume?: "system" | "data" | null }): string | null {
  const name = d.volume ? DISK_LABEL[d.volume] : null;
  if (d.freeBytes === null) return name;
  const free = d.totalBytes === null ? `${formatBytes(d.freeBytes)} free` : `${formatBytes(d.freeBytes)} free of ${formatBytes(d.totalBytes)}`;
  return name ? `${name}: ${free}` : free;
}

/**
 * How long the meters wait before the next read: 20 s, and longer after each read in a row that
 * got no numbers (the agent did not answer, is too old, or the request failed), so a tab left open
 * on such an agent does not ask it every 20 s for ever. One read with numbers resets it.
 */
const METER_READ_MS = [20_000, 40_000, 60_000, 120_000];
export function nextReadMs(failures: number): number {
  return METER_READ_MS[Math.min(Math.max(0, Math.floor(failures) - 1), METER_READ_MS.length - 1)] ?? METER_READ_MS[0];
}
