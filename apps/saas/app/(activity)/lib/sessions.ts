/**
 * What an agent did, as bars on a timeline (docs/plans/agent-stats.md, step 3): the kind of each
 * OpenClaw run, when it started and ended, and how much of a window the agent was busy. Pure
 * functions over the `agent_run` and `tool_action` rows the console already has; the queries are in
 * `agent-stats.server.ts`.
 */

export const RUN_KINDS = ["chat", "web", "meeting", "email", "call", "scheduled"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/**
 * Runs OpenClaw started on a schedule (heartbeats, scheduled jobs): drawn faint as Scheduled, and
 * not counted in Busy or tasks done (owner, 2026-10-23).
 */
export const SCHEDULED_KIND: RunKind = "scheduled";

/**
 * Tools whose use makes a run Browsing: OpenClaw's `browser` tool (T-159 box check), and its web
 * search and page fetch, which reach the web without the browser (unit 8 box round).
 */
export const BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set(["browser", "web_search", "web_fetch"]);

/**
 * The model calls a generic Tool Search tool whose argument names the real one, and OpenClaw runs
 * that as a nested call: every tool call ships twice. The wrapper is left out everywhere. It is
 * `tool_call` up to OpenClaw 2026.9.x and `dispatch_action` from 2026.10.10; agents run both while
 * they are being updated, and rows of both stay until retention.
 */
export const WRAPPER_TOOL_NAMES: readonly string[] = ["tool_call", "dispatch_action"];

/**
 * A run still `started` with nothing new for this long is taken as ended at its last sign of life:
 * a gateway that went away never writes the end.
 */
export const ABANDONED_AFTER_MS = 60 * 60 * 1000;

/**
 * A meeting or call the box still reports as going after this long is taken as ended at its start
 * plus this: the box went away before it could say. Calls are cut at two hours on the box.
 */
export const SESSION_MAX_MS = 4 * 60 * 60 * 1000;

/** OpenClaw's own sessions, not something anyone asked for: heartbeats, cron, sub-agents, probes, hooks. */
const INTERNAL_KEY = /:(cron|subagent|heartbeat|hook|probe|acp)(:|$)/i;
/** Of those, the ones that run on a schedule: drawn as Scheduled. */
const SCHEDULED_KEY = /:(cron|heartbeat)(:|$)/i;
/**
 * OpenClaw's heartbeat prompt as a run title: a box whose trigger lookup failed may still name it.
 * The box sends no title for it today; this is for one that does.
 */
const HEARTBEAT_TITLE = /^(Read HEARTBEAT\.md if it exists|Follow the heartbeat monitor scratch context)/;
/**
 * Runs OpenClaw started for itself in a session people use: the heartbeat poll runs in the main
 * session by default, where only the box's `trigger` tells it from a direct message.
 */
const INTERNAL_TRIGGERS: ReadonlySet<string> = new Set(["heartbeat", "cron"]);
/**
 * A meeting's Full agent tasks run in `agent:main:meeting-<id>-task-<n>` (the meeting adapter's
 * tasks.js). The after-meeting run does not: OpenClaw runs a hook turn as a one-off cron job
 * (`agent:main:cron:<job>:run:<id>`), so it is left out with cron; the meeting itself comes from
 * the box's session record.
 */
const MEETING_KEY = /(^|:)meeting-[^:]+/i;
/** A phone call's runs: `agent:main:voice:call:<call id>` (classic voice, box check 2026-10-23). */
const CALL_KEY = /:voice:call(:|$)/i;
/** AgentMail sessions: the shipper hashes the key but keeps this prefix. */
const EMAIL_KEY = /(^|:)(agentmail|gmail|email)(:|$)/i;

/**
 * The kind of a run, from its session key and the tools it used, in this order: scheduled (a
 * heartbeat or a scheduled job, by the run's `trigger` the box adds, its title, or its key),
 * meeting, call, email, browsing, chat. Null for OpenClaw's other internal sessions (sub-agents,
 * probes), which the timeline leaves out.
 */
export function classifyRun(sessionKey: string | null | undefined, toolNames: readonly string[], trigger?: string | null, title?: string | null): RunKind | null {
  const key = sessionKey ?? "";
  if (trigger && INTERNAL_TRIGGERS.has(trigger)) return SCHEDULED_KIND;
  if (title && HEARTBEAT_TITLE.test(title)) return SCHEDULED_KIND;
  if (MEETING_KEY.test(key)) return "meeting";
  if (CALL_KEY.test(key)) return "call";
  if (EMAIL_KEY.test(key)) return "email";
  if (SCHEDULED_KEY.test(key)) return SCHEDULED_KIND;
  if (INTERNAL_KEY.test(key)) return null;
  if (toolNames.some((t) => BROWSER_TOOL_NAMES.has(t))) return "web";
  return "chat";
}

export type RunRow = {
  status: string;
  /** The earliest record of the run (`started_at`, or `occurred_at` on an older row). */
  startedAt: Date;
  /** The newest record: the end of a finished run, the start of one still `started`. */
  occurredAt: Date;
};

/**
 * When a run started and ended. A finished run ends at its last record. One still `started` runs to
 * `now`, unless its newest sign of life (the start, or its last tool call) is older than
 * `ABANDONED_AFTER_MS`: then it ended there. `running` says the bar is still growing.
 */
export function runInterval(run: RunRow, lastToolAt: Date | null, now: Date): { start: Date; end: Date; running: boolean } {
  const start = run.startedAt;
  if (run.status !== "started") return { start, end: run.occurredAt < start ? start : run.occurredAt, running: false };
  const lastSign = lastToolAt && lastToolAt > run.occurredAt ? lastToolAt : run.occurredAt;
  if (now.getTime() - lastSign.getTime() > ABANDONED_AFTER_MS) return { start, end: lastSign < start ? start : lastSign, running: false };
  return { start, end: now, running: true };
}

/**
 * The share of `[from, to)` covered by at least one interval, 0 to 1. Overlapping runs count once
 * (an agent answering two chats at the same time was busy, not twice busy).
 */
export function busyShare(intervals: ReadonlyArray<{ start: Date; end: Date }>, from: Date, to: Date): number {
  const span = to.getTime() - from.getTime();
  if (span <= 0) return 0;
  const clipped = intervals
    .map((i) => [Math.max(i.start.getTime(), from.getTime()), Math.min(i.end.getTime(), to.getTime())] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let covered = 0;
  let curStart = -Infinity;
  let curEnd = -Infinity;
  for (const [a, b] of clipped) {
    if (a > curEnd) {
      if (curEnd > curStart) covered += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) curEnd = b;
  }
  if (curEnd > curStart) covered += curEnd - curStart;
  return covered / span;
}

/** A meeting or call from the box's session records: its own end, or now while it goes. */
export function sessionInterval(s: { startedAt: Date; endedAt: Date | null }, now: Date): { start: Date; end: Date; running: boolean } {
  const start = s.startedAt;
  if (s.endedAt) return { start, end: s.endedAt < start ? start : s.endedAt, running: false };
  const cap = new Date(start.getTime() + SESSION_MAX_MS);
  return cap < now ? { start, end: cap, running: false } : { start, end: now, running: true };
}

/**
 * Whether a run of `kind` is already drawn by a meeting or call bar of the same kind: it starts
 * inside one. The run's own bar would sit on top of the session's.
 */
export function coveredBySession(kind: RunKind, start: Date, sessions: ReadonlyArray<{ kind: RunKind; start: Date; end: Date }>): boolean {
  return sessions.some((s) => s.kind === kind && start >= s.start && start <= s.end);
}

/** OpenClaw's default heartbeat interval. */
export const HEARTBEAT_EVERY_MS = 30 * 60 * 1000;
/** How far from the interval two heartbeats may start: a slow model or a busy box moves one. */
const HEARTBEAT_SLACK_MS = 3 * 60 * 1000;
const MAIN_KEY = /^agent:[^:]+:main$/;

/** A heartbeat chain is at least this many runs: one message 30 minutes after another is not a pattern. */
export const HEARTBEAT_CHAIN_MIN = 3;

/**
 * Heartbeats of an agent from before the box said what started a run (no `trigger`, no title):
 * they run in the main session like a direct message, so the only sign is the clock. Runs with
 * neither, in the main session, are strung into chains, each next run the one that starts closest
 * to one heartbeat interval after the last (within the slack), each run in one chain only. A chain
 * of `HEARTBEAT_CHAIN_MIN` or more is taken for heartbeats. A message that starts a few minutes from
 * a heartbeat loses to the heartbeat that is closer to the beat, so it stays a chat; one that lands
 * closer than the heartbeat itself is taken for one. An updated agent sends the trigger and none of
 * this applies.
 */
export function periodicHeartbeats<T extends { sessionKey: string | null; trigger: string | null; title?: string | null; startedAt: Date }>(runs: readonly T[]): Set<T> {
  const candidates = runs.filter((r) => !r.trigger && !r.title && MAIN_KEY.test(r.sessionKey ?? "")).sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  const used = new Set<T>();
  const out = new Set<T>();
  for (const first of candidates) {
    if (used.has(first)) continue;
    const chain = [first];
    used.add(first);
    for (;;) {
      const beat = chain[chain.length - 1]!.startedAt.getTime() + HEARTBEAT_EVERY_MS;
      let best: T | null = null;
      for (const c of candidates) {
        if (used.has(c)) continue;
        const off = Math.abs(c.startedAt.getTime() - beat);
        if (off <= HEARTBEAT_SLACK_MS && (!best || off < Math.abs(best.startedAt.getTime() - beat))) best = c;
      }
      if (!best) break;
      chain.push(best);
      used.add(best);
    }
    if (chain.length >= HEARTBEAT_CHAIN_MIN) for (const c of chain) out.add(c);
    // A run left out of a short chain may still start a chain of its own later on.
    else for (const c of chain.slice(1)) used.delete(c);
  }
  return out;
}
