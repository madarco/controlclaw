import type { VmStopReason } from "@/lib/db/schema/vm";
import { stopLine, type StopLine } from "@/app/(vm)/lib/stop-reason";
import { liveStopReason } from "@/app/(vm)/lib/openclaw-doctor";
import { addStatus, dayWindows, emptyCounts, HOUR_MS, lastHours, type EgressCounts } from "@/app/(activity)/lib/stats";

/**
 * What the Overview and the Agents list show about each agent beyond its row: its traffic over the
 * last 24 hours and the last thing it did (docs/plans/console-v3.md, unit 7). The queries are in
 * `agent-live.server.ts`; this is the arithmetic and the wording, so both can be tested without a
 * database.
 */

/** One row of unit 1's `egress_hourly` rollup: an agent's requests of one status in one UTC hour. */
export type EgressHourRow = { vmId: string | null; hour: Date; status: string; count: number };

export type AgentTraffic = {
  requestsToday: number;
  blockedToday: number;
  /** Requests per hour over the last 24 hours, oldest first. */
  requests: number[];
  /** Blocked requests per hour, on the same hours. */
  blocked: number[];
};

export type AgentLastAction = {
  /** `tool_action` or `egress`. */
  source: string;
  /** allowed / blocked / asked for a request; started / succeeded / failed for a tool. */
  status: string;
  /** The tool's name ("browser"), or the request's method ("GET"). */
  what: string;
  /** The host the request went to, or the one a tool call reached when it carries one. */
  host: string | null;
  at: string;
};

/**
 * What the agent is busy with, from the console's own rows (agent-stats step 5, unit 8): a meeting
 * or a call the box reported as going (`agent_session`), else an OpenClaw run somebody asked for
 * that has not finished and has shown a sign of life within the hour. Null: idle.
 */
export type AgentDoing = {
  kind: "working" | "meeting" | "call";
  /** The run's title (the first line of what it was asked), once the box has sent one. */
  title: string | null;
  /** ISO. */
  since: string;
};

export type AgentLive = { traffic: AgentTraffic | null; lastAction: AgentLastAction | null; doing?: AgentDoing | null };

export const EMPTY_LIVE: AgentLive = { traffic: null, lastAction: null, doing: null };

export function emptyTraffic(): AgentTraffic {
  return { requestsToday: 0, blockedToday: 0, requests: Array(24).fill(0), blocked: Array(24).fill(0) };
}

/**
 * The rollup's rows of the last two days, folded into the organization's cards (today, yesterday
 * to the same time, 24 hourly buckets) and each agent's line.
 *
 * The rollup counts whole UTC hours, so "yesterday to the same time" takes yesterday's hours that
 * started before that time: the hour `now` falls in is counted whole on both days, which keeps the
 * two sides alike. In a zone with a half-hour offset the day starts mid-hour; that hour goes to the
 * day it started in.
 */
export function foldEgressRollup(
  rows: readonly EgressHourRow[],
  now: Date,
  timeZone = "UTC",
): { org: EgressCounts; byVm: Map<string, AgentTraffic> } {
  const { todayStart, yesterdayStart, yesterdayEnd } = dayWindows(now, timeZone);
  const hours = lastHours(now, 24, 0);
  const first = hours[0]!.getTime();
  const today = emptyCounts();
  const yesterday = emptyCounts();
  const hourly = hours.map((h) => ({ hour: h.toISOString(), ...emptyCounts() }));
  const byVm = new Map<string, AgentTraffic>();

  for (const r of rows) {
    const t = r.hour.getTime();
    const isToday = t >= todayStart.getTime() && t <= now.getTime();
    if (isToday) addStatus(today, r.status, r.count);
    else if (t >= yesterdayStart.getTime() && t < yesterdayEnd.getTime()) addStatus(yesterday, r.status, r.count);
    const i = Math.floor((t - first) / HOUR_MS);
    const inDay = i >= 0 && i < 24;
    if (inDay) addStatus(hourly[i]!, r.status, r.count);
    if (!r.vmId || (!isToday && !inDay)) continue;
    let vm = byVm.get(r.vmId);
    if (!vm) byVm.set(r.vmId, (vm = emptyTraffic()));
    if (isToday) {
      vm.requestsToday += r.count;
      if (r.status === "blocked") vm.blockedToday += r.count;
    }
    if (inDay) {
      vm.requests[i]! += r.count;
      if (r.status === "blocked") vm.blocked[i]! += r.count;
    }
  }
  return { org: { today, yesterday, hourly }, byVm };
}

/** A tool call and the request nearest it, close enough to say the tool reached that host. */
const TOOL_HOST_WINDOW_MS = 60_000;

/**
 * The agent's last action from its newest tool call and its newest request. A tool call carries no
 * host, so the request is lent to it when the two are within a minute ("browser · skyscanner.net");
 * otherwise the newer of the two is shown alone.
 */
export function pickLastAction(tool: AgentLastAction | null, request: AgentLastAction | null): AgentLastAction | null {
  if (!tool || !request) return tool ?? request;
  const gap = Date.parse(request.at) - Date.parse(tool.at);
  if (Math.abs(gap) <= TOOL_HOST_WINDOW_MS) return { ...tool, host: request.host, at: gap > 0 ? request.at : tool.at };
  return gap > 0 ? request : tool;
}

/**
 * The agents the health check finds unreachable, from the dashboard's notices. A notice with no
 * subject is the firewall being down: about every agent, so it marks none of them, and the Overview
 * shows it on its own line.
 */
export function unreachableFrom(notices: ReadonlyArray<{ vmId: string | null; subject: string | null }>): Set<string> {
  return new Set(notices.flatMap((n) => (n.subject && n.vmId ? [n.vmId] : [])));
}

/** "browser · skyscanner.net", "GET · api.telegram.org", or the tool alone. */
export function lastActionText(a: AgentLastAction): string {
  return a.host ? `${a.what} · ${a.host}` : a.what;
}

/**
 * The status word on an agent card and in the list. Built from what the console knows today: the
 * server's state, the kill switch, the health check's "unreachable", and, on the Agents list, the
 * OpenClaw process, and what the agent is busy with (`doing`): Working, In a meeting, On a call, or
 * Idle. Where `doing` was not read (undefined), a running agent is "Running".
 */
export type AgentLiveTone = "ok" | "warn" | "err" | "neutral";

export type AgentLiveStatus = {
  label: string;
  tone: AgentLiveTone;
  /** The agent needs a person: the card gets a red border and a Fix line. */
  needsHelp: boolean;
  /** Pulsing dot: the agent is on its way somewhere and will get there by itself. */
  busy?: boolean;
  /** Why it is stopped, when that is known (docs/features/stop-reasons.md): its words and what to offer. */
  stop?: StopLine;
};

/** A status's tone as the console's pills colour it (the agent's page header). */
export const LIVE_PILL_TONE: Record<AgentLiveTone, "allow" | "ask" | "block" | "muted"> = { ok: "allow", warn: "ask", err: "block", neutral: "muted" };

export function agentLiveStatus({
  status,
  killSwitch,
  unreachable,
  problem,
  openClaw,
  setupFailed,
  doing,
  support = null,
  stopReason,
  now,
}: {
  status: string;
  /** Why it is stopped (`vm.stop_reason`): the words on a stopped agent, and Needs help when nobody stopped it. */
  stopReason?: VmStopReason | null;
  now?: Date;
  killSwitch?: "stopped" | "failed" | null;
  /** The health check's "its firewall has not reached it" (loadDashboardHealth). */
  unreachable?: boolean;
  /** An open error on the problems list (docs/features/problems.md). */
  problem?: boolean;
  /** The OpenClaw process, where the page probed it; undefined where it did not. */
  openClaw?: string;
  setupFailed?: boolean;
  /** What it is busy with; null when it is idle, undefined where it was not read. */
  doing?: AgentDoing | null;
  /** The address the stop lines tell people to write to: from the server (`lib/support-address.ts`), or null. */
  support?: string | null;
}): AgentLiveStatus {
  if (killSwitch === "stopped") return { label: "Stopped by kill switch", tone: "err", needsHelp: false };
  if (killSwitch === "failed") return { label: "Couldn’t be stopped", tone: "warn", needsHelp: true };
  if (status === "error" || setupFailed) return { label: "Needs help", tone: "err", needsHelp: true };
  if (status === "creating" || status === "initializing") return { label: "Setting up", tone: "neutral", needsHelp: false, busy: true };
  if (status === "starting") return { label: "Starting", tone: "neutral", needsHelp: false, busy: true };
  if (status === "stopping") return { label: "Stopping", tone: "neutral", needsHelp: false, busy: true };
  if (status === "resizing") return { label: "Resizing", tone: "neutral", needsHelp: false, busy: true };
  if (status === "deleting") return { label: "Deleting", tone: "neutral", needsHelp: false, busy: true };
  const reason = liveStopReason(stopReason, now);
  if (status !== "running") {
    const stop = reason?.layer === "server" ? stopLine(reason, { now, support }) : null;
    if (stop?.unexpected) return { label: stop.label, tone: "err", needsHelp: true, stop };
    return { label: stop?.label ?? "Stopped", tone: "neutral", needsHelp: false, ...(stop ? { stop } : {}) };
  }
  // OpenClaw stopped on a running server, for a reason the console noted.
  const stop = reason?.layer === "openclaw" ? stopLine(reason, { now, support }) : null;
  if (stop && reason?.kind === "doctor") return { label: stop.label, tone: "neutral", needsHelp: false, busy: true, stop };
  if (unreachable || problem || openClaw === "crashing") return { label: "Needs help", tone: "err", needsHelp: true };
  if (stop && (openClaw === undefined || openClaw === "inactive")) return { label: stop.label, tone: "warn", needsHelp: false, stop };
  if (openClaw === "inactive") return { label: "OpenClaw stopped", tone: "warn", needsHelp: false };
  if (openClaw === "starting" || openClaw === "restarting") return { label: "Starting", tone: "neutral", needsHelp: false, busy: true };
  if (doing === undefined) return { label: "Running", tone: "ok", needsHelp: false };
  if (doing?.kind === "meeting") return { label: "In a meeting", tone: "ok", needsHelp: false };
  if (doing?.kind === "call") return { label: "On a call", tone: "ok", needsHelp: false };
  if (doing?.kind === "working") return { label: "Working", tone: "ok", needsHelp: false };
  return { label: "Idle", tone: "neutral", needsHelp: false };
}

/** The line under the name for a busy agent: the task, or how long the meeting or call has gone on. */
export function doingLine(doing: AgentDoing, now: Date): string {
  if (doing.title) return doing.title;
  const mins = Math.max(0, Math.floor((now.getTime() - Date.parse(doing.since)) / 60_000));
  const took = mins < 1 ? "just started" : mins < 60 ? `${mins} min so far` : `${Math.floor(mins / 60)} h ${mins % 60} min so far`;
  return doing.kind === "working" ? `Working on a request · ${took}` : took;
}
