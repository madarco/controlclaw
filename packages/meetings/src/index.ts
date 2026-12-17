export type MeetingMode = "transcript" | "bidi";
const MEETING_MODES: readonly MeetingMode[] = ["transcript", "bidi"];
/**
 * Whether `value` is exactly one of `allowed`. A check through String() would also take a
 * one-element array such as ["bidi"], which the console then stores and the agent and the
 * firewall refuse when they apply it.
 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}
export type SpeechProvider = "gateway" | "openai" | "codex";
/**
 * The two speech protocols the voice adapter speaks (docs/plans/gpt-live-and-wake-word.md, D14).
 * `realtime`: the gpt-realtime models, one protocol, billed per token. `live`: gpt-live, billed per
 * connected second. Which models exist comes from the AI Gateway catalog in the console; the box
 * and the firewall, which cannot read the catalog, accept any id of a known family.
 */
export type SpeechFamily = "realtime" | "live";
// Transcription and translation models share the gpt-realtime prefix and are not voice models.
const REALTIME_SUFFIX = "(?:-(?![a-z0-9.-]*(?:whisper|translate|transcribe))[a-z0-9][a-z0-9.-]{0,23})?";
const FAMILIES: Record<SpeechProvider, Partial<Record<SpeechFamily, RegExp>>> = {
  gateway: {
    realtime: new RegExp(`^openai/gpt-realtime${REALTIME_SUFFIX}$`),
    live: /^openai\/gpt-live-[0-9]{1,3}(?:\.[0-9]{1,3})?$/,
  },
  openai: {
    realtime: new RegExp(`^gpt-realtime${REALTIME_SUFFIX}$`),
    live: /^gpt-live-[0-9]{1,3}(?:\.[0-9]{1,3})?$/,
  },
  // ChatGPT/Codex: exactly the model the owner approved; gpt-live did not answer there (spike).
  codex: { realtime: /^gpt-realtime$/ },
};
export function speechFamily(provider: unknown, model: unknown): SpeechFamily | null {
  if (typeof model !== "string" || typeof provider !== "string" || !Object.hasOwn(FAMILIES, provider)) return null;
  const families = FAMILIES[provider as SpeechProvider];
  for (const family of ["realtime", "live"] as const) if (families[family]?.test(model)) return family;
  return null;
}
/** A speech model as the settings show it. Prices are the Gateway's list prices in dollars. */
export type SpeechModel = {
  /** The Gateway id, e.g. "openai/gpt-realtime-2". */
  id: string;
  name: string;
  family: SpeechFamily;
  /** live: per connected second. */
  perSecond?: number;
  /** realtime: per audio token in and out. */
  audioIn?: number;
  audioOut?: number;
};
/** Used when the catalog cannot be read (2026-10-05 Gateway prices). */
export const FALLBACK_SPEECH_MODELS: SpeechModel[] = [
  { id: "openai/gpt-live-1", name: "GPT-Live 1", family: "live", perSecond: 0.0008334 },
  { id: "openai/gpt-realtime-1.5", name: "GPT-Realtime 1.5", family: "realtime", audioIn: 0.000032, audioOut: 0.000064 },
  { id: "openai/gpt-realtime-2", name: "GPT-Realtime 2", family: "realtime", audioIn: 0.000032, audioOut: 0.000064 },
  { id: "openai/gpt-realtime-2.1", name: "GPT-Realtime 2.1", family: "realtime", audioIn: 0.000032, audioOut: 0.000064 },
  { id: "openai/gpt-realtime-mini", name: "GPT-Realtime mini", family: "realtime", audioIn: 0.00001, audioOut: 0.00002 },
];
/** The id a provider is asked for: the Gateway id, without the `openai/` prefix for an OpenAI key. */
export function providerModelId(provider: SpeechProvider, gatewayId: string): string {
  return provider === "gateway" ? gatewayId : gatewayId.replace(/^openai\//, "");
}
/** What an agent whose adapter predates capabilities.json can run (only these were accepted). */
export const LEGACY_SPEECH_MODELS: Record<SpeechProvider, string[]> = {
  gateway: ["openai/gpt-realtime-1.5"],
  openai: ["gpt-realtime-1.5"],
  codex: ["gpt-realtime"],
};
export type SpeechPolicy = {
  provider: SpeechProvider;
  credentialId: string;
  model: string;
  maxMinutes: number;
};
export const DEFAULT_SPEECH_POLICY: SpeechPolicy = {
  provider: "gateway", credentialId: "included", model: "openai/gpt-realtime-1.5", maxMinutes: 30,
};
export function parseSpeechPolicy(value: unknown): SpeechPolicy | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid speech settings");
  const p = value as SpeechPolicy;
  if (Object.keys(p).some(k => !["provider", "credentialId", "model", "maxMinutes"].includes(k)) ||
      !speechFamily(p.provider, p.model) ||
      typeof p.credentialId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.credentialId) ||
      (p.credentialId === "included" && p.provider !== "gateway") ||
      !Number.isSafeInteger(p.maxMinutes) || p.maxMinutes < 5 || p.maxMinutes > 60)
    throw new Error("Choose a supported speech model and a call limit from 5 to 60 minutes");
  return { provider: p.provider, credentialId: p.credentialId, model: p.model, maxMinutes: p.maxMinutes };
}
/**
 * Wake words (docs/plans/gpt-live-and-wake-word.md, D4/D5): whether the agent answers only when a
 * request opens with one of its names, and which names. Kept apart from the speech binding, so
 * changing them needs no confirmation code.
 */
export type WakePolicy = { enabled: boolean; words: string[] };
export const DEFAULT_WAKE_WORDS = ["ControlClaw"];
/** Meetings: on, so the agent stays out of conversations it is not part of. */
export const MEETING_WAKE_DEFAULT: WakePolicy = { enabled: true, words: DEFAULT_WAKE_WORDS };
/** Phone: off, a call is a one-to-one conversation. */
export const PHONE_WAKE_DEFAULT: WakePolicy = { enabled: false, words: DEFAULT_WAKE_WORDS };
// Words people say all the time: as a name they would start the agent by mistake.
const COMMON_WORDS = new Set([
  "hey", "hi", "hello", "ok", "okay", "yes", "yeah", "no", "stop", "thanks", "thank", "please", "the",
  "and", "but", "so", "well", "right", "sure", "sorry", "what", "why", "how", "who", "can", "could",
  "would", "will", "just", "now", "here", "there", "this", "that", "you", "we", "they", "agent",
  "assistant", "computer", "everyone", "guys", "team",
]);
/** Why a name cannot be used, or null. */
export function wakeWordProblem(word: unknown): string | null {
  if (typeof word !== "string") return "Enter a name";
  const w = word.trim().replace(/\s+/g, " ");
  if (w.length < 3 || w.length > 32) return "Use 3 to 32 characters";
  if (!/^[\p{L}\p{N}][\p{L}\p{N} '’-]*$/u.test(w)) return "Use letters, numbers, spaces, hyphens or apostrophes";
  if ((w.match(/\p{L}/gu) ?? []).length < 3) return "Use at least 3 letters";
  if (w.split(" ").length > 3) return "Use at most 3 words";
  if (w.split(/[ -]/).every((part) => COMMON_WORDS.has(part.toLowerCase()))) return "Too common: people say it all the time";
  return null;
}
/** A name the agent may still hear by mistake: one short syllable. The settings warn, not refuse. */
export function wakeWordWarning(word: string): string | null {
  const vowels = word.toLowerCase().match(/[aeiouy]+/g) ?? [];
  return !word.includes(" ") && vowels.length <= 1 ? "A short name is easy to hear by mistake" : null;
}
export function parseWakePolicy(value: unknown): WakePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid wake words");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some((k) => !["enabled", "words"].includes(k)) || typeof p.enabled !== "boolean" || !Array.isArray(p.words))
    throw new Error("Invalid wake words");
  const words = p.words.map((w) => (typeof w === "string" ? w.trim().replace(/\s+/g, " ") : w));
  if (words.length < 1 || words.length > 5) throw new Error("Use one to five names");
  for (const w of words) {
    const problem = wakeWordProblem(w);
    if (problem) throw new Error(`${String(w).slice(0, 32)}: ${problem}`);
  }
  if (new Set(words.map((w) => String(w).toLowerCase())).size !== words.length) throw new Error("Each name only once");
  return { enabled: p.enabled, words: words as string[] };
}
/**
 * Joining without the owner pressing Join (docs/plans/meetjoin.md): from a calendar invite mailed
 * to the agent, or from the connected Google Calendar. The agent box keeps the schedule; the
 * firewall checks these settings again when the box asks for the media lease.
 */
export type AutoJoinPolicy = {
  enabled: boolean;
  mode: MeetingMode;
  /** Invites (.ics) mailed to the agent's own address by an allowed sender. */
  email: boolean;
  /** invited: events that invite the agent. all: every event with a Meet link. */
  calendar: "off" | "invited" | "all";
  maxPerDay: number;
};
export const DEFAULT_AUTO_JOIN: AutoJoinPolicy = { enabled: false, mode: "transcript", email: true, calendar: "off", maxPerDay: 5 };
export const AUTO_JOIN_MAX_PER_DAY = 20;
export function parseAutoJoinPolicy(value: unknown): AutoJoinPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid automatic joining settings");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some((k) => !["enabled", "mode", "email", "calendar", "maxPerDay"].includes(k)) ||
      typeof p.enabled !== "boolean" || typeof p.email !== "boolean" ||
      !Number.isSafeInteger(p.maxPerDay) || Number(p.maxPerDay) < 1 || Number(p.maxPerDay) > AUTO_JOIN_MAX_PER_DAY)
    throw new Error(`Choose where invites come from and 1 to ${AUTO_JOIN_MAX_PER_DAY} joins a day`);
  if (!oneOf(p.mode, MEETING_MODES)) throw new Error('Automatic joining: choose one mode, "transcript" or "bidi"');
  if (!oneOf(p.calendar, ["off", "invited", "all"] as const))
    throw new Error('Automatic joining: choose one calendar setting, "off", "invited" or "all"');
  return { enabled: p.enabled, mode: p.mode as MeetingMode, email: p.email, calendar: p.calendar as AutoJoinPolicy["calendar"], maxPerDay: Number(p.maxPerDay) };
}
/** Whether `next` lets the agent join more by itself than `previous` did: that needs a confirmation code. */
export function autoJoinWidens(previous: AutoJoinPolicy | undefined, next: AutoJoinPolicy | undefined): boolean {
  if (!next?.enabled) return false;
  if (!previous?.enabled) return true;
  const reach = { off: 0, invited: 1, all: 2 };
  return (next.email && !previous.email) || reach[next.calendar] > reach[previous.calendar] ||
    (next.mode === "bidi" && previous.mode !== "bidi") || next.maxPerDay > previous.maxPerDay;
}
/** What the confirmation message says about joining without the owner. The firewall writes it; the console shows the same words. */
export function autoJoinSummary(auto: AutoJoinPolicy): string {
  const from = [
    ...(auto.email ? ["invites emailed to it by your allowed senders"] : []),
    ...(auto.calendar === "invited" ? ["events on the connected Google Calendar that invite it"] : []),
    ...(auto.calendar === "all" ? ["every event with a Meet link on the connected Google Calendar"] : []),
  ];
  return `Let the agent join meetings by itself, in ${auto.mode === "bidi" ? "Bidi" : "Transcript"}, at most ${auto.maxPerDay} a day: ${from.join("; ") || "no source chosen yet"}.`;
}
/**
 * After a meeting (docs/plans/meetpost.md): whether the agent acts on the saved notes by the
 * owner's standing orders. Only the switch travels; the orders are text in the agent's workspace.
 */
export type FollowUpPolicy = { enabled: boolean };
export function parseFollowUpPolicy(value: unknown): FollowUpPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid after-meeting setting");
  const p = value as Record<string, unknown>;
  if (Object.keys(p).some((k) => k !== "enabled") || typeof p.enabled !== "boolean") throw new Error("Invalid after-meeting setting");
  return { enabled: p.enabled };
}
/**
 * Full agent (docs/plans/meeting-full-agent.md): the meeting voice may hand requests to a full agent
 * run, in meetings joined from the console (an enrolled browser) and in calendar events organized by
 * the agent's own connected Google account. Other calendar events and emailed invites stay Read only:
 * an invite can name anyone as its organizer.
 */
export type FullAgentPolicy = { enabled: boolean };
export function parseFullAgentPolicy(value: unknown): FullAgentPolicy {
  const p = value as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => k !== "enabled") || typeof p.enabled !== "boolean")
    throw new Error("Invalid Full agent setting");
  return { enabled: p.enabled };
}
/** Turning Full agent on needs a confirmation code; turning it off needs none. */
export function fullAgentWidens(previous: FullAgentPolicy | undefined, next: FullAgentPolicy | undefined): boolean {
  return !!next?.enabled && !previous?.enabled;
}
/** What the confirmation message says about Full agent. The firewall writes it. */
export function fullAgentSummary(): string {
  return "Full agent in meetings: anyone in a meeting the agent was sent to can ask it to do anything it can do (files, packages, messages), and names in a meeting can be faked. This applies to meetings joined from the console and to events organized by the agent's own Google account. Firewall rules and confirmation codes still apply.";
}
/** Whether a meeting may drive a full agent: Full agent on, and joined from the console (no claim) or from an event the agent's own Google account (`ownAccount`) organized. */
export function fullAgentMeeting(policy: MeetingPolicy, claim: AutoJoinClaim | null, ownAccount: string | null): boolean {
  if (!policy.fullAgent?.enabled) return false;
  return !claim || (claim.source === "calendar" && !!ownAccount && claim.organizer.toLowerCase() === ownAccount.toLowerCase());
}
/** Turning presenting on needs a confirmation code (docs/plans/meeting-present.md); turning it off needs none. */
export function presentWidens(previous: boolean | undefined, next: boolean | undefined): boolean {
  return next === true && previous !== true;
}
/** What the confirmation message says about presenting. The firewall writes it. */
export function presentSummary(): string {
  return "Let the agent present its own browser in meetings: everyone in the meeting sees the page it shows, including sites it is signed in to. Saved website logins stay on the firewall.";
}
/** "main", or an OpenClaw model reference such as `controlclaw/anthropic/claude-haiku-4.5`. */
const CONSULT_MODEL = /^(main|[a-z0-9][a-z0-9_-]{0,40}\/[A-Za-z0-9][A-Za-z0-9._:\/-]{0,120})$/;
/** Public settings only. Meeting URLs, titles and captured content never belong here. */
export type MeetingPolicy = {
  enabled: boolean;
  platforms: Array<"google-meet">;
  defaultMode: MeetingMode;
  invokers: "owner-browser";
  speech: SpeechPolicy | null;
  /** Absent on settings saved before wake words: they read as MEETING_WAKE_DEFAULT. */
  wake?: WakePolicy;
  /** Absent on settings saved before automatic joining: they read as off. */
  autoJoin?: AutoJoinPolicy;
  /** Absent on settings saved before it existed: off. */
  followUp?: FollowUpPolicy;
  /**
   * Always listening (docs/plans/meet-always-listening.md): with the wake word off on a gpt-live
   * model, the agent runs the always-listening mode. Absent or false with the wake word off is the
   * older behaviour (one plain session for the meeting), which settings saved before this keep.
   */
  always?: boolean;
  /** People in a meeting can set reminders for the owner. Absent reads as on. */
  reminders?: boolean;
  /**
   * The model the meeting voice's consult runs on (docs/plans/meeting-model.md): "main" for the agent's
   * main model, or an OpenClaw model reference (`<provider>/<model>`). Absent: the main model.
   */
  consultModel?: string;
  /** What the main agent may do when the meeting voice asks it (docs/plans/meeting-full-agent.md). Absent: Read only. */
  fullAgent?: FullAgentPolicy;
  /** The agent may present its own browser in meetings (docs/plans/meeting-present.md). Absent: off. */
  present?: boolean;
};
/**
 * Meetings on a gpt-live model may open more than one voice session. In wake mode (gpt-live plan,
 * D6/D7) the agent listens on its own box and opens one per request. Always listening
 * (docs/plans/meet-always-listening.md, `always`) keeps one open, closes it after minutes of silence
 * and opens another when someone speaks. The firewall allows this many sessions with audio in one
 * meeting and marks the meeting's media lease with it (`wake_sessions`); 0 means one session for
 * the whole meeting (gpt-realtime, and gpt-live with the wake word off the older way).
 */
export const WAKE_SESSIONS = 40;
export function wakeSessions(policy: MeetingPolicy): number {
  const wakeOn = (policy.wake ?? MEETING_WAKE_DEFAULT).enabled;
  return policy.enabled && policy.speech && speechFamily(policy.speech.provider, policy.speech.model) === "live" &&
    (wakeOn || policy.always === true) ? WAKE_SESSIONS : 0;
}
/** Whether a policy asks for the always-listening mode: gpt-live, wake word off, and chosen. */
export function alwaysListening(policy: MeetingPolicy): boolean {
  return !!policy.speech && speechFamily(policy.speech.provider, policy.speech.model) === "live" &&
    !(policy.wake ?? MEETING_WAKE_DEFAULT).enabled && policy.always === true;
}
export const DEFAULT_MEETING_POLICY: MeetingPolicy = {
  enabled: false,
  platforms: ["google-meet"],
  defaultMode: "transcript",
  invokers: "owner-browser",
  speech: null,
};
export const MEET_HOST_VERSION = "2026.11.5";
export const MEET_PLUGIN_VERSION = "2026.11.5";
/**
 * Whether meetings are off on an agent running this OpenClaw: one newer than MEET_HOST_VERSION, the
 * release ControlClaw's Meet patch was reviewed with. From OpenClaw 2026.12.6 the role installs no
 * Meet plugin (docs/ops/t-ocbump-openclaw-2026-12.md). An unknown or unreadable version is not off.
 */
export function meetingsOffOn(openclaw: string | null | undefined): boolean {
  // A prerelease or build suffix (`-beta.1`, `+abc`) is read as its release: no Meet patch knows either.
  const parts = (v: string) => /^(\d{4})\.(\d{1,2})\.(\d{1,3})(?:[-+].*)?$/.exec(v)?.slice(1, 4).map(Number);
  const have = typeof openclaw === "string" ? parts(openclaw.trim()) : undefined;
  const reviewed = parts(MEET_HOST_VERSION);
  if (!have || !reviewed) return false;
  for (let i = 0; i < 3; i++) if (have[i] !== reviewed[i]) return have[i] > reviewed[i];
  return false;
}

/**
 * Whether meetings are off on an agent: what its vm-agent reports first (no Meet patch on the box,
 * where it also refuses joins), else its OpenClaw version (`meetingsOffOn`, for an older vm-agent). So
 * a rescue that put an older OpenClaw back without Meet shows as off, and an agent left on 12.6 stays
 * off when the reviewed Meet release moves on.
 */
export function meetingsOff(openclaw: string | null | undefined, reported: boolean | null | undefined): boolean {
  return typeof reported === "boolean" ? reported : meetingsOffOn(openclaw);
}
export const MEDIA_MAX_SECONDS = 4 * 60 * 60;
export const MEDIA_MAX_BYTES = 512 * 1024 * 1024;
export const MEDIA_TTL_SECONDS = 30;
export const OP_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function parseMeetingPolicy(value: unknown): MeetingPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid meetings settings");
  const p = value as Record<string, unknown>;
  if (
    Object.keys(p).some(
      (k) =>
        !["enabled", "platforms", "defaultMode", "invokers", "speech", "wake", "always", "reminders", "followUp", "autoJoin", "fullAgent", "present", "consultModel"].includes(
          k,
        ),
    ) ||
    typeof p.enabled !== "boolean" ||
    !Array.isArray(p.platforms) ||
    p.platforms.length !== 1 ||
    p.platforms[0] !== "google-meet" ||
    p.invokers !== "owner-browser" ||
    (p.always !== undefined && typeof p.always !== "boolean") ||
    (p.reminders !== undefined && typeof p.reminders !== "boolean") ||
    (p.present !== undefined && typeof p.present !== "boolean") ||
    (p.consultModel !== undefined && !(typeof p.consultModel === "string" && CONSULT_MODEL.test(p.consultModel)))
  )
    throw new Error("Invalid owner-browser Google Meet settings");
  if (!oneOf(p.defaultMode, MEETING_MODES)) throw new Error('Choose one meeting mode, "transcript" or "bidi"');
  const speech = parseSpeechPolicy(p.speech);
  if (p.defaultMode === "bidi" && !speech) throw new Error("Bidi needs a speech provider");
  const autoJoin = p.autoJoin === undefined ? undefined : parseAutoJoinPolicy(p.autoJoin);
  if (autoJoin?.enabled && autoJoin.mode === "bidi" && !speech) throw new Error("Bidi needs a speech provider");
  return {
    enabled: p.enabled,
    platforms: ["google-meet"],
    defaultMode: p.defaultMode as MeetingMode,
    invokers: "owner-browser",
    speech,
    ...(p.wake === undefined ? {} : { wake: parseWakePolicy(p.wake) }),
    ...(autoJoin ? { autoJoin } : {}),
    ...(p.followUp === undefined ? {} : { followUp: parseFollowUpPolicy(p.followUp) }),
    ...(p.always === undefined ? {} : { always: p.always as boolean }),
    ...(p.reminders === undefined ? {} : { reminders: p.reminders as boolean }),
    ...(p.fullAgent === undefined ? {} : { fullAgent: parseFullAgentPolicy(p.fullAgent) }),
    ...(p.present === undefined ? {} : { present: p.present as boolean }),
    ...(p.consultModel === undefined ? {} : { consultModel: p.consultModel as string }),
  };
}
export function canonicalMeetUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 200)
    throw new Error("Enter a Google Meet link");
  // Reject queries, redirects, credentials, alternate ports, encoded paths and nicknames.
  if (!/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(value))
    throw new Error("Use a link like https://meet.google.com/abc-defg-hij");
  return value;
}
/**
 * Whether a browser page is the meeting `meetUrl` (a canonicalMeetUrl). Google answers
 * `meet.google.com/<code>` with a redirect to `meet.google.com/meet/<code>` (seen 2026-10-28), so
 * both paths are the same meeting; a query string or a trailing slash does not matter. Any other
 * host, code or path is another page.
 */
export function isMeetPage(pageUrl: string, meetUrl: string): boolean {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return false;
  }
  const path = page.pathname.replace(/\/$/, "").replace(/^\/meet(?=\/[^/]+$)/, "");
  return page.origin + path === meetUrl;
}
/** One meeting the agent will join by itself, as its Meetings page lists it. Never leaves the agent. */
export type ScheduledMeeting = {
  id: string;
  source: "email" | "calendar";
  start: string;
  end: string;
  title: string;
  organizer: string;
  /** cancelled: by the owner on the page. skipped: not joined, `note` says why. */
  state: "scheduled" | "cancelled" | "joined" | "skipped";
  meetingId: string | null;
  /** Why it was skipped, or why the firewall will not let it be joined. */
  note: string | null;
};
export type MeetingsSchedule = { enabled: boolean; mode: MeetingMode; entries: ScheduledMeeting[] };
/** What the box says about a join it starts by itself; the firewall checks it against the settings. */
export type AutoJoinClaim = { source: "email" | "calendar"; organizer: string };
export function parseAutoJoinClaim(value: unknown): AutoJoinClaim {
  const p = value as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || Array.isArray(p) || Object.keys(p).some((k) => !["source", "organizer"].includes(k)) ||
      (p.source !== "email" && p.source !== "calendar") || typeof p.organizer !== "string" ||
      !/^[^\s@<>"]{1,64}@[a-z0-9.-]{1,180}$/i.test(p.organizer))
    throw new Error("Invalid automatic join");
  return { source: p.source, organizer: p.organizer.toLowerCase() };
}
/** Why the firewall will not let the agent join by itself. */
export type AutoJoinRefusal = "off" | "source_off" | "organizer" | "daily_limit";
export const AUTO_JOIN_REFUSALS: Record<AutoJoinRefusal, string> = {
  off: "Joining automatically is off",
  source_off: "This kind of invite is off in the settings",
  organizer: "The organizer is not an allowed sender",
  daily_limit: "The limit of automatic joins for today is reached",
};
/**
 * A link as a person pastes it: surrounding spaces, no scheme, a query string such as
 * `?authuser=0`, a fragment or one trailing slash are dropped. The result still has to pass
 * canonicalMeetUrl, so other hosts, ports, credentials, extra paths and nicknames are refused.
 */
export function normalizeMeetLink(input: unknown): string {
  if (typeof input !== "string") throw new Error("Enter a Google Meet link");
  let link = input.trim();
  if (link.length > 200) throw new Error("Enter a Google Meet link");
  link = link.replace(/[?#][^]*$/, "").replace(/\/$/, "");
  if (link.startsWith("meet.google.com/")) link = `https://${link}`;
  return canonicalMeetUrl(link);
}
export type MediaLease = {
  id: string;
  started: number;
  expires: number;
  deadline: number;
  max_bytes: number;
  /** Wake mode: voice sessions with audio allowed in this meeting (wakeSessions). */
  wake_sessions?: number;
  /** The meeting voice may hand requests to a full agent run in this meeting (fullAgentMeeting). */
  full_agent?: true;
  /** The agent may present its browser in this meeting (docs/plans/meeting-present.md). */
  present?: true;
};
