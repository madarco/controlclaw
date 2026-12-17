import type { Verdict } from "@/app/(activity)/lib/activity.schema";
import { hasPermission, type MemberRole } from "@/lib/permissions";

/**
 * Doing now and Last actions on an agent's Home tab (docs/plans/agent-stats.md, step 5): the
 * shapes the RPCs return and the arithmetic and wording around them, without a database or a box,
 * so they can be tested and drawn on the demo page.
 */

export type DoingNowStep = { name: string; status: string; startedAt: string };

export type DoingNowView =
  /** `off`: the server is not running. `old`: its software predates Doing now. */
  | { state: "off" | "unreachable" | "old" }
  | { state: "idle"; checkedAt: string }
  | {
      state: "working";
      checkedAt: string;
      /** ISO, on the console's clock. */
      startedAt: string;
      channel: string | null;
      sender: string | null;
      request: string | null;
      steps: DoingNowStep[];
      waitingApproval: boolean;
    };

/** A step running this long is stuck: the threshold the health check warns at (`STALLED_AFTER_MS`). */
export const STUCK_AFTER_MS = 15 * 60_000;

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * The box's answer to `GET /activity/now`, checked field by field and moved onto the console's
 * clock: the box says when the run started by its own clock and what its clock read when it
 * answered, so a box whose clock drifted (T-138) still shows the right "how long ago".
 */
export function doingNowFromBox(raw: unknown, now: Date): DoingNowView {
  const checkedAt = now.toISOString();
  if (!raw || typeof raw !== "object") return { state: "old" };
  const body = raw as { now?: unknown; run?: unknown };
  const boxNow = num(body.now);
  if (boxNow === null) return { state: "old" };
  if (!body.run || typeof body.run !== "object") return { state: "idle", checkedAt };
  const run = body.run as Record<string, unknown>;
  const onConsole = (t: unknown) => {
    const at = num(t);
    return new Date(Math.min(now.getTime(), now.getTime() - (boxNow - (at ?? boxNow)))).toISOString();
  };
  const steps = Array.isArray(run.steps)
    ? run.steps.slice(-12).flatMap((s): DoingNowStep[] => {
        const step = s as Record<string, unknown> | null;
        const name = str(step?.name, 80);
        return name ? [{ name, status: str(step?.status, 32) ?? "unknown", startedAt: onConsole(step?.startedAt) }] : [];
      })
    : [];
  return {
    state: "working",
    checkedAt,
    startedAt: onConsole(run.startedAt),
    channel: str(run.channel, 32),
    sender: str(run.sender, 80),
    request: str(run.request, 300),
    steps,
    waitingApproval: run.waitingApproval === true,
  };
}

/** Whether this role may read what a person asked an agent: owners and admins, not members. */
export function canSeeRequestText(role: MemberRole): boolean {
  return hasPermission(role, "viewAgentRequestText");
}

/** Doing now as `role` may see it: a member gets the busy state, the steps and the times, not the request. */
export function doingNowFor(view: DoingNowView, role: MemberRole): DoingNowView {
  return view.state === "working" && !canSeeRequestText(role) ? { ...view, request: null } : view;
}

/** The step that is still going and has been for `STUCK_AFTER_MS`, unless the agent waits for an approval. */
export function isStuck(view: DoingNowView, now: Date): boolean {
  if (view.state !== "working" || view.waitingApproval) return false;
  return view.steps.some((s) => s.status === "started" && now.getTime() - Date.parse(s.startedAt) >= STUCK_AFTER_MS);
}

const STEP_LABEL: Record<string, string> = {
  browser: "Used the browser",
  web_search: "Searched the web",
  web_fetch: "Read a web page",
  exec: "Ran a command",
  process: "Ran a command",
  read: "Read a file",
  write: "Wrote a file",
  edit: "Edited a file",
  apply_patch: "Edited files",
  message: "Sent a message",
  image: "Looked at an image",
  memory_search: "Searched its memory",
  memory_get: "Read its memory",
  sessions_spawn: "Started a helper",
  cron: "Scheduled a job",
};
const STEP_LABEL_NOW: Record<string, string> = {
  browser: "Using the browser",
  web_search: "Searching the web",
  web_fetch: "Reading a web page",
  exec: "Running a command",
  process: "Running a command",
  read: "Reading a file",
  write: "Writing a file",
  edit: "Editing a file",
  apply_patch: "Editing files",
  message: "Sending a message",
  image: "Looking at an image",
  memory_search: "Searching its memory",
  memory_get: "Reading its memory",
  sessions_spawn: "Starting a helper",
  cron: "Scheduling a job",
};

/** "Used the browser", or "Using the browser" for the step still going. A tool not in the list keeps its name. */
export function stepLabel(step: { name: string; status: string }): string {
  const going = step.status === "started";
  return (going ? STEP_LABEL_NOW : STEP_LABEL)[step.name] ?? `${going ? "Using" : "Used"} ${step.name}`;
}

const CHANNEL_LABEL: Record<string, string> = {
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  slack: "Slack",
  discord: "Discord",
  signal: "Signal",
  imessage: "iMessage",
  email: "Email",
  agentmail: "Email",
  gmail: "Gmail",
  "web chat": "web chat",
  webchat: "web chat",
  meeting: "a meeting",
  call: "a phone call",
  clickclack: "Team chat",
  teamchat: "Team chat",
  webhook: "a webhook",
};

/** "Telegram", "web chat", "a meeting"; an unknown channel as the box named it. */
export function channelLabel(channel: string): string {
  return CHANNEL_LABEL[channel.toLowerCase()] ?? channel;
}

/** "Asked by Marco · Telegram", "Asked on Telegram", "Asked in web chat", or null when nothing is known. */
export function askedLine(sender: string | null, channel: string | null): string | null {
  const where = channel ? channelLabel(channel) : null;
  if (sender) return where ? `Asked by ${sender} · ${where}` : `Asked by ${sender}`;
  if (!where) return null;
  return /^(a |web chat)/.test(where) ? `Asked in ${where}` : `Asked on ${where}`;
}

/** "just now", "40 s", "12 min", "2 h 5 min". */
export function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** One row of Last actions. */
export type LastActionItem = {
  kind: "tool" | "request" | "approval";
  /** ISO. */
  at: string;
  /** The tool ("browser"), the request's method ("GET"), or the permission request's title. */
  what: string;
  host: string | null;
  verdict: Verdict;
  /** The permission request, for Review. */
  requestId?: string;
};

export const LAST_ACTIONS = 7;
/** At most this many open permission requests head the list; the rest wait on Permission requests. */
export const LAST_ACTIONS_APPROVALS = 3;

/** A tool call's status as the list's verdict: what the firewall decided does not apply, so how it went. */
export function toolVerdict(status: string): Verdict {
  if (status === "succeeded") return "allow";
  if (status === "blocked") return "block";
  if (status === "failed" || status === "timed_out") return "error";
  return null;
}

/** A request's status as the verdict the Activity log shows. */
export function requestVerdict(status: string): Verdict {
  if (status === "allowed") return "allow";
  if (status === "blocked") return "block";
  if (status === "asked") return "ask";
  return status === "error" ? "error" : null;
}

/**
 * Open permission requests first (they need somebody), then the newest tool calls and requests,
 * merged by time, up to `limit` rows in all.
 */
export function mergeLastActions(approvals: readonly LastActionItem[], actions: readonly LastActionItem[], limit = LAST_ACTIONS): LastActionItem[] {
  const head = [...approvals].sort((a, b) => b.at.localeCompare(a.at)).slice(0, LAST_ACTIONS_APPROVALS);
  const rest = [...actions].sort((a, b) => b.at.localeCompare(a.at)).slice(0, Math.max(0, limit - head.length));
  return [...head, ...rest];
}
