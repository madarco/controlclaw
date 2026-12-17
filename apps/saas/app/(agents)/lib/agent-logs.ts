import type { VmLogLine, VmLogsResponse, VmServiceState } from "@/app/(vm)/lib/vm-command";

export type { VmLogLine, VmLogsResponse, VmServiceState };

/** What the live tail delivers: a log line, a service-state refresh, or the end of a stream. */
export type LogStreamEvent =
  | { type: "line"; line: VmLogLine }
  | { type: "service"; service: VmServiceState }
  | { type: "end"; reason: string }
  | { type: "error" };

/**
 * Where the log viewer reads from. The default talks to the real box through the console; the
 * demo page injects fake data. `stream` returns a function that closes the tail.
 */
export interface LogSource {
  snapshot(lines: number): Promise<VmLogsResponse>;
  stream(onEvent: (event: LogStreamEvent) => void): () => void;
}

export type LevelFilter = "all" | "warn" | "error";

export const LEVEL_FILTERS: { key: LevelFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "warn", label: "Warnings and errors" },
  { key: "error", label: "Errors" },
];

/** The level a line is shown and filtered as. */
export type LineLevel = "error" | "warn" | "info" | "debug";

const LEVEL_OF: Record<string, LineLevel> = {
  trace: "debug",
  debug: "debug",
  info: "info",
  notice: "info",
  warn: "warn",
  warning: "warn",
  error: "error",
  fatal: "error",
};

const LEVEL_RANK: Record<LineLevel, number> = { debug: 1, info: 2, warn: 3, error: 4 };
const FILTER_RANK: Record<LevelFilter, number> = { all: 0, warn: 3, error: 4 };

/**
 * systemd's own lines about the unit carry no level (`unit`); read one from the message. A crash
 * (`status=1/FAILURE`, `code=killed`, `Failed with result`, the OOM killer) is an error, an automatic
 * restart or a timeout a warning, everything else (Started, Stopped, Consumed …) info.
 */
export function unitLevel(message: string): LineLevel {
  const m = message.toLowerCase();
  if (/\bfail(?:ed|ure|s|ing)?\b|code=(killed|dumped)|\boom\b|oom.kill|core.?dump|status=(?!0\b)\d/.test(m)) return "error";
  if (/scheduled restart|timed out|timeout|watchdog/.test(m)) return "warn";
  return "info";
}

/** The level a line is shown with; an unknown level reads as info. */
export function lineLevel(line: VmLogLine): LineLevel {
  if (line.level === "unit") return unitLevel(line.message);
  return LEVEL_OF[line.level.toLowerCase()] ?? "info";
}

/** Whether a line passes the level filter. systemd lines too, by the level their message reads as. */
export function passesLevel(line: VmLogLine, filter: LevelFilter): boolean {
  return LEVEL_RANK[lineLevel(line)] >= FILTER_RANK[filter];
}

export interface LineFilter {
  level: LevelFilter;
  /** Lower-case search text, matched on subsystem and message; empty for none. */
  q: string;
  /** Hide lines older than this (ms), except systemd's own: they explain the restart. */
  sinceTs: number | null;
}

export function filterLines(lines: VmLogLine[], f: LineFilter): VmLogLine[] {
  return lines.filter((line) => {
    if (!passesLevel(line, f.level)) return false;
    if (f.sinceTs !== null && line.level !== "unit" && Date.parse(line.time) < f.sinceTs) return false;
    if (f.q && !`${line.subsystem} ${line.message}`.toLowerCase().includes(f.q)) return false;
    return true;
  });
}

/**
 * The lines as the page shows them: newest first, like the firewall's Logs page. Ordered by time,
 * not by arrival: the snapshot refetched after a restart brings journal lines older than the tail
 * already shown. Lines with the same time keep their order reversed (the later one first); a line
 * whose time does not parse takes the time of the line before it, so a stack trace stays together.
 */
export function newestFirst(lines: VmLogLine[]): VmLogLine[] {
  let last = -Infinity;
  const keyed = lines.map((line, i) => {
    const t = Date.parse(line.time);
    if (!Number.isNaN(t)) last = t;
    return { line, t: last, i };
  });
  keyed.sort((a, b) => b.t - a.t || b.i - a.i);
  return keyed.map((k) => k.line);
}

export const BUCKET_MS = 5 * 60_000;
export const BUCKETS = 12;

export interface LogBucket {
  start: number;
  info: number;
  warn: number;
  error: number;
  /** False for a bucket from before the oldest line the page holds: unknown, not zero. */
  covered: boolean;
}

export interface LogHistogram {
  /** End of the hour shown (ms): now, or the newest line when that is older than an hour. */
  end: number;
  buckets: LogBucket[];
  errors: number;
  warnings: number;
  /** Time of the oldest line held, when it is inside the hour: the counts only go back that far. */
  partialFrom: number | null;
}

/**
 * Lines per five minutes over an hour, by level, from the lines the page holds. The hour ends now;
 * for an agent that wrote nothing in the last hour (stopped, crashed) it ends at its newest line.
 */
export function logHistogram(lines: VmLogLine[], now: number): LogHistogram {
  let newest = -Infinity;
  let oldest = Infinity;
  for (const line of lines) {
    const t = Date.parse(line.time);
    if (Number.isNaN(t)) continue;
    if (t > newest) newest = t;
    if (t < oldest) oldest = t;
  }
  const end = newest !== -Infinity && newest < now - BUCKETS * BUCKET_MS ? newest + 1 : now;
  const start = end - BUCKETS * BUCKET_MS;
  const buckets: LogBucket[] = Array.from({ length: BUCKETS }, (_, i) => {
    const s = start + i * BUCKET_MS;
    return { start: s, info: 0, warn: 0, error: 0, covered: oldest !== Infinity && oldest < s + BUCKET_MS };
  });
  let errors = 0;
  let warnings = 0;
  for (const line of lines) {
    const t = Date.parse(line.time);
    if (Number.isNaN(t) || t < start || t >= end) continue;
    const b = buckets[Math.min(BUCKETS - 1, Math.floor((t - start) / BUCKET_MS))];
    const lv = lineLevel(line);
    if (lv === "error") {
      b.error++;
      errors++;
    } else if (lv === "warn") {
      b.warn++;
      warnings++;
    } else b.info++;
  }
  return { end, buckets, errors, warnings, partialFrom: oldest !== Infinity && oldest > start ? oldest : null };
}

/** A subsystem's colour slot, fixed by name, so `gateway/ws` has the same colour on every line. */
export function subsystemSlot(name: string, slots: number): number {
  let h = 0;
  for (const c of name) h = (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0;
  return h % slots;
}

export function lineKey(line: VmLogLine): string {
  return `${line.time} ${line.message}`;
}

/** Keep at most `max` lines; oldest go first. */
export const MAX_BUFFERED_LINES = 2000;

export function serviceLabel(service: VmServiceState | null): { label: string; tone: "allow" | "ask" | "block" | "muted" } {
  if (!service) return { label: "Unknown", tone: "muted" };
  if (service.active === "active") return { label: "Running", tone: "allow" };
  if (service.active === "failed" || service.result === "exit-code" || service.result === "signal")
    return { label: "Crashed", tone: "block" };
  if (service.active === "activating" || service.active === "reloading") return { label: "Starting", tone: "muted" };
  if (service.active === "deactivating") return { label: "Stopping", tone: "ask" };
  return { label: "Stopped", tone: "ask" };
}
