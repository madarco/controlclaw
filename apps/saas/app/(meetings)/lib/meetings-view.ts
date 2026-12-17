/**
 * What the agent's Meetings page (`/__cc/meetings`, `components/box/`) works out from the data the
 * agent already sends: the week's numbers, who talked how much, and the notes split into sections.
 * No classes here: the box's stylesheet build does not scan this folder.
 */
import type { MeetingSummary, MeetingsBoxState, MeetingCaption } from "@controlclaw/meetings/archive";

const WEEK_MS = 7 * 86_400_000;

export type WeekStats = {
  /** Meetings that started in the last seven days, among the rows read. */
  meetings: number;
  /** True when the rows read may not hold the whole week (a full first page, more saved). */
  more: boolean;
  seconds: number;
  notes: number;
  /** Null when the agent is older and does not count requests. */
  requests: number | null;
};

/** The last seven days from the first page of saved meetings (newest first). */
export function weekStats(rows: MeetingSummary[], total: number, pageSize: number, now: number = Date.now()): WeekStats {
  const week = rows.filter((m) => now - Date.parse(m.startedAt) < WEEK_MS);
  const counted = rows.some((m) => typeof m.requestsWaiting === "number");
  return {
    meetings: week.length,
    more: week.length === rows.length && rows.length >= pageSize && total > rows.length,
    seconds: week.reduce((s, m) => s + (m.durationSeconds ?? 0), 0),
    notes: week.filter((m) => m.notes === "ready").length,
    requests: counted ? week.reduce((s, m) => s + (m.requestsWaiting ?? 0), 0) : null,
  };
}

/** The name the agent speaks under in a meeting: its first wake name, as the vm-agent writes it. */
export function agentSpeaker(state: Pick<MeetingsBoxState, "wake"> | null | undefined): string {
  return state?.wake?.words?.[0] || "ControlClaw";
}

export type SpeakerShare = { name: string; share: number };

/** Each speaker's share of what was said, by characters, largest first. */
export function speakerShares(lines: Pick<MeetingCaption, "speaker" | "text">[]): SpeakerShare[] {
  const by = new Map<string, number>();
  for (const l of lines) by.set(l.speaker, (by.get(l.speaker) ?? 0) + Math.max(1, l.text.trim().length));
  const total = [...by.values()].reduce((a, b) => a + b, 0);
  if (!total) return [];
  return [...by.entries()].map(([name, n]) => ({ name, share: n / total })).sort((a, b) => b.share - a.share || a.name.localeCompare(b.name));
}

/** Whole percentages that add up to 100 (largest remainder). */
export function percentages(shares: number[]): number[] {
  const raw = shares.map((s) => s * 100);
  const out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i] += 1;
    left -= 1;
  }
  return shares.length ? out : [];
}

/** Transcript lines whose speaker or words hold `query`, any case. */
export function findLines<T extends Pick<MeetingCaption, "speaker" | "text">>(lines: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return lines;
  return lines.filter((l) => l.speaker.toLowerCase().includes(q) || l.text.toLowerCase().includes(q));
}

export type NotesSection = { heading: string | null; body: string };

const HEADING = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(Summary|Decisions|Action items|Next steps|Notes)(?:\*\*)?\s*:?\s*(?:\*\*)?\s*$/i;

/**
 * The notes split at the headings the notes model writes (Summary, Decisions, Action items), whether
 * as plain lines or Markdown headings. Each body stays Markdown.
 */
export function notesSections(text: string): NotesSection[] {
  const out: NotesSection[] = [{ heading: null, body: "" }];
  for (const line of text.split("\n")) {
    const h = HEADING.exec(line);
    if (h) out.push({ heading: h[1][0].toUpperCase() + h[1].slice(1).toLowerCase(), body: "" });
    else out[out.length - 1].body += `${line}\n`;
  }
  return out.map((s) => ({ ...s, body: s.body.trim() })).filter((s) => s.heading || s.body);
}

export type ActionItem = { who: string; what: string };

/**
 * Action items written as "- Name: what" on every line, or null when the section is written any
 * other way (it is then shown as Markdown).
 */
export function actionItems(body: string): ActionItem[] | null {
  const lines = body.split("\n").filter((l) => l.trim());
  if (!lines.length) return null;
  const items: ActionItem[] = [];
  for (const l of lines) {
    const m = /^\s*[-*]\s+(?:\[[ xX]\]\s+)?(?:\*\*)?([^:*\n]{1,40}?)(?:\*\*)?:\s*(.+)$/.exec(l);
    if (!m) return null;
    items.push({ who: m[1].trim(), what: m[2].trim() });
  }
  return items;
}

/** "Say “ControlClaw” or “Claw” to talk to it", or how it answers when it does not listen for names. */
export function wakeHint(wake: MeetingsBoxState["wake"] | undefined, short = false): string {
  const words = wake?.words?.length ? wake.words : ["ControlClaw"];
  const names = words.length < 2 ? `“${words[0]}”` : `${words.slice(0, -1).map((w) => `“${w}”`).join(", ")} or “${words.at(-1)}”`;
  if (short) return !wake || wake.enabled ? `Say ${names} to talk to it.` : `It answers when addressed as ${names}.`;
  if (!wake || wake.enabled) return `Start a request with ${names} to talk to it.${wake?.local ? " It listens for the names itself and connects the voice only when called." : ""}`;
  return `It answers when someone addresses it as ${names}, or with a follow-up to its answer.`;
}
