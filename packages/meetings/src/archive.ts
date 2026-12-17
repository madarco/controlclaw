/**
 * What the agent's Meetings page (`/__cc/meetings`, rust/bins/vm-agent/src/meetings/mod.rs) reads:
 * a page of saved meetings as summaries, and one meeting in full on its own page. Shared by the
 * vm-agent, which builds them, and the page bundle in apps/saas, which renders them.
 */
import type { MeetingMode } from "./index.js";

export type MeetingState = "joining" | "waiting" | "active" | "leaving" | "failed" | "complete";

export type MeetingCaption = { at: string; speaker: string; text: string };

/** A request somebody made to the agent in a meeting, kept for the owner to approve or dismiss. */
export type MeetingRequest = {
  id: string;
  /** Who asked, as Meet named them. Guests choose their own names. */
  from: string;
  /** One sentence written by the agent's run, at most 200 characters. */
  text: string;
  state: "waiting" | "approved" | "dismissed";
};
/** One sentence for a request, as the page and the console's Requests queue show it. */
export const MEETING_REQUEST_MAX = 200;
/**
 * The owner's standing orders for meetings: a block in the workspace AGENTS.md, edited on the
 * Meetings page. `version` is what a save must carry back, so two tabs do not overwrite each other.
 */
export type MeetingOrders = { text: string; version: string; changedOutside: boolean; /** The agent has no AGENTS.md yet: it is written on its first session, and nothing can be saved before. */ waiting?: boolean };
export const MEETING_ORDERS_MAX = 4000;
/** What the block starts as, and the example the page offers. */
export const MEETING_ORDERS_EXAMPLE = [
  "After each meeting:",
  "- Save the notes as a file in `meeting-notes/`, named by the meeting's date.",
  "- Reminders for me asked in a meeting may be set without asking, at most three per meeting. Anything else asked in a meeting waits for my approval: do not do it, list it as a request for me.",
  "- Message me only when you did something or a request waits for me: one or two lines and a link to the meeting's page.",
  "- Never send anything to people outside my organization.",
].join("\n");

/** What the agent did after the meeting (docs/plans/meetpost.md). */
export type MeetingFollowUp = {
  state: "running" | "done" | "failed" | "skipped";
  startedAt: string;
  endedAt?: string;
  summary?: string;
  done?: string[];
  requests?: MeetingRequest[];
  error?: string;
  /** The standing orders differed from what the owner last saved on the Meetings page. */
  ordersChanged?: boolean;
};

/**
 * A request the meeting voice handed to a full agent run (Full agent, docs/plans/meeting-full-agent.md).
 * `session`: the OpenClaw session key the run used, so it can be found in the dashboard.
 */
export type MeetingTask = {
  n: number;
  /** Who asked, as Meet named them. Guests choose their own names. */
  from: string;
  /** The request in one sentence, as the consult wrote it. */
  text: string;
  session: string;
  state: "running" | "done" | "failed";
  startedAt: string;
  endedAt?: string;
  /** What the run said it did, one or two sentences. */
  result?: string;
  /** Later requests about this task ("make the box red"), each run in the task's own session, in order. */
  followUps?: MeetingTaskFollowUp[];
};

/**
 * A follow-up of a Full agent task: `queued` while the task (or an earlier follow-up) still runs;
 * `left` when Full agent was turned off before its turn, so it waits for the owner.
 */
export type MeetingTaskFollowUp = {
  k: number;
  from: string;
  text: string;
  state: "queued" | "running" | "done" | "failed" | "left";
  startedAt: string;
  endedAt?: string;
  result?: string;
};

/**
 * Where a session opens in the agent's OpenClaw dashboard (the Control UI on the agent's own domain,
 * behind the same sign-in as this page). OpenClaw's literal-key form (docs/web/urls.md in the
 * package): `agent:<agentId>:<a>:<b>` is `/chat/<agentId>/<a>/<b>`, each segment URL-encoded; "." and
 * ".." are written `~dot` and `~dotdot`, a leading "~" is doubled, and a single segment gets `~key`
 * first so it is never taken for a short id. `agent:<agentId>:main` is `/chat/<agentId>`. Null for
 * anything that is not a session key.
 */
export function sessionPath(key: string): string | null {
  const m = /^agent:([a-z0-9][a-z0-9_-]{0,63}):(.+)$/i.exec(key);
  if (!m || key.length > 300) return null;
  const [, agent, rest] = m;
  if (rest === "main") return `/chat/${encodeURIComponent(agent)}`;
  const segments = rest.split(":").map((x) => (x === "." ? "~dot" : x === ".." ? "~dotdot" : x.startsWith("~") ? `~${x}` : x));
  if (segments.some((x) => !x)) return null;
  return `/chat/${encodeURIComponent(agent)}/${segments.length === 1 ? "~key/" : ""}${segments.map(encodeURIComponent).join("/")}`;
}
/** The OpenClaw session of a meeting's voice lookups: one per native Meet session. */
export const meetingConsultSession = (sessionId: string) => `agent:main:subagent:google-meet:${sessionId}`;

/** A saved meeting as the archive keeps it (vm-agent `MeetingRecord`). */
export type ArchivedMeeting = {
  id: string;
  startedAt: string;
  endedAt?: string;
  mode?: MeetingMode;
  meetingCode?: string;
  gaps?: Array<{ startedAt: string; endedAt?: string; from: MeetingMode; to: MeetingMode }>;
  state: MeetingState;
  transcript: MeetingCaption[];
  notes?: string;
  notesSource?: "model";
  /** A try at the notes failed; the agent tries again at this time. */
  notesRetryAt?: string;
  error?: string;
  voiceSeconds?: number;
  voiceSessions?: number;
  /** How the woken voice sessions ended (wake mode): end_session, done, idle, stop, limit. */
  voiceEnds?: Record<string, number>;
  transcriptNote?: string;
  followUp?: MeetingFollowUp;
  tasks?: MeetingTask[];
  /** The native Meet sessions (`meet_<uuid>`); each has an OpenClaw session for its voice lookups. */
  sessionIds?: string[];
};

/** One row of the list. */
export type MeetingSummary = {
  id: string;
  startedAt: string;
  endedAt: string | null;
  /** Whole seconds from join to end; null while the meeting runs. */
  durationSeconds: number | null;
  mode: MeetingMode;
  meetingCode: string | null;
  state: MeetingState;
  notes: "ready" | "pending" | "none";
  captions: number;
  failed: boolean;
  /** What people asked in the meeting that waits for the owner's Approve or Dismiss. Absent on older agents. */
  requestsWaiting?: number;
};

/** One meeting in full, without the native session ids nobody reads on the page. */
export type MeetingDetail = Omit<ArchivedMeeting, "mode" | "sessionIds"> & {
  mode: MeetingMode;
  summary: MeetingSummary;
  /** Bidi only: the OpenClaw session of each voice session's lookups, and where it opens in the dashboard. */
  lookupSessions?: Array<{ key: string; path: string }>;
};

export type MeetingsListResponse = {
  meetings: MeetingSummary[];
  page: number;
  pageSize: number;
  total: number;
};

export const MEETINGS_PAGE_SIZE = 20;

const LIVE: MeetingState[] = ["joining", "waiting", "active", "leaving"];

export function summarizeMeeting(m: ArchivedMeeting): MeetingSummary {
  const end = m.endedAt ? Date.parse(m.endedAt) : NaN;
  const start = Date.parse(m.startedAt);
  const live = LIVE.includes(m.state);
  return {
    id: m.id,
    startedAt: m.startedAt,
    endedAt: m.endedAt ?? null,
    durationSeconds: !live && Number.isFinite(end) && Number.isFinite(start) ? Math.max(0, Math.round((end - start) / 1000)) : null,
    mode: m.mode ?? "transcript",
    meetingCode: m.meetingCode ?? null,
    state: m.state,
    notes: m.notes ? "ready" : live || (m.state === "complete" && m.transcript.length > 0 && !m.error) ? "pending" : "none",
    captions: m.transcript.length,
    failed: m.state === "failed" || !!m.error,
    requestsWaiting: (m.followUp?.requests ?? []).filter((r) => r.state === "waiting").length,
  };
}

export function meetingDetail(m: ArchivedMeeting): MeetingDetail {
  const { id, startedAt, endedAt, meetingCode, gaps, state, transcript, notes, notesSource, notesRetryAt, error, voiceSeconds, voiceSessions, voiceEnds, transcriptNote, followUp, tasks } = m;
  return {
    id, startedAt, endedAt, meetingCode, gaps, state, transcript, notes, notesSource, notesRetryAt, error, voiceSeconds, voiceSessions, voiceEnds, transcriptNote, followUp, tasks,
    mode: m.mode ?? "transcript",
    summary: summarizeMeeting(m),
    ...(m.mode === "bidi" ? { lookupSessions: (m.sessionIds ?? []).filter((id) => /^meet_[0-9a-f-]{36}$/.test(id)).slice(0, 20).map((id) => ({ key: meetingConsultSession(id), path: sessionPath(meetingConsultSession(id))! })) } : {}),
  };
}

/** Page `page` (1-based) of meetings already sorted newest first. Out-of-range pages clamp. */
export function meetingsPage(all: ArchivedMeeting[], page: number, pageSize = MEETINGS_PAGE_SIZE): MeetingsListResponse {
  const last = Math.max(1, Math.ceil(all.length / pageSize));
  const p = Math.min(last, Math.max(1, Number.isFinite(page) ? Math.floor(page) : 1));
  return { meetings: all.slice((p - 1) * pageSize, p * pageSize).map(summarizeMeeting), page: p, pageSize, total: all.length };
}

/** What the page polls (`GET /__cc/meetings/state`): settings, the active meeting, how many are saved. */
export type MeetingsBoxState = {
  enabled: boolean;
  supported: boolean;
  supportedModes: MeetingMode[];
  defaultMode: MeetingMode;
  commandRevision: number;
  setup: { ok: boolean; checks: Array<{ id: string; ok: boolean }> } | null;
  active: ArchivedMeeting | null;
  wake: { enabled: boolean; words: string[]; local: boolean | null; unheard: string[] };
  deletionPending: boolean;
  total: number;
  /** Absent on an agent older than the after-meeting step. */
  followUp?: { enabled: boolean };
  /** Google sign-in for meetings; null or absent when the agent has no Google account granted. */
  signin?: MeetingSigninState | null;
};
export type MeetingSigninState = { account: string; status: "none" | "pending" | "ready" | "expired"; signedInAt: string | null; /** False while the Google connection under Integrations is failing. Absent on older agents. */ connected?: boolean };
