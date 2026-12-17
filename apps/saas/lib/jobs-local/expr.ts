/**
 * The small pieces of Inngest's configuration language the local runner needs
 * (docs/features/background-jobs.md). No database, so `expr.test.ts` covers them as plain functions.
 */
import type { Duration, JobConcurrency } from "@/lib/jobs";

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "30s", "1m", "2h", "1d", "250ms", or a number of milliseconds. */
export function durationMs(duration: Duration): number {
  if (typeof duration === "number") {
    if (!Number.isFinite(duration) || duration < 0) throw new Error(`Invalid duration: ${duration}`);
    return duration;
  }
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(duration.trim());
  if (!m) throw new Error(`Invalid duration: ${duration}`);
  return Math.round(Number(m[1]) * UNITS[m[2]]);
}

/**
 * A concurrency or singleton key, as Inngest writes it: `event.data.organizationId`, or string
 * literals and such paths joined with `+` (`"ai-review-" + event.data.organizationId`). That is all
 * the jobs use; anything else throws when the job is sent, so a new key is noticed in a test rather
 * than quietly shared by every run.
 */
export function evaluateKey(expression: string, event: { data: Record<string, unknown> }): string {
  const parts = splitPlus(expression);
  return parts
    .map((part) => {
      const literal = /^"((?:[^"\\]|\\.)*)"$/.exec(part) ?? /^'((?:[^'\\]|\\.)*)'$/.exec(part);
      if (literal) return literal[1].replace(/\\(.)/g, "$1");
      const path = /^event\.data((?:\.[A-Za-z_$][\w$]*)+)$/.exec(part);
      if (!path) throw new Error(`Unsupported key expression: ${expression}`);
      let value: unknown = event.data;
      for (const name of path[1].slice(1).split(".")) value = value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
      return value === undefined || value === null ? "" : String(value);
    })
    .join("");
}

function splitPlus(expression: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (quote) {
      current += c;
      if (c === "\\") current += expression[++i] ?? "";
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === "+") {
      parts.push(current.trim());
      current = "";
    } else current += c;
  }
  if (quote) throw new Error(`Unsupported key expression: ${expression}`);
  parts.push(current.trim());
  if (parts.some((p) => !p)) throw new Error(`Unsupported key expression: ${expression}`);
  return parts;
}

/**
 * The queue a run waits in, and how many of that queue may run at once. A key is per job unless
 * its scope is wider (`env`, `account`): the two finding jobs share one queue per organization.
 */
export function concurrencyOf(jobId: string, concurrency: JobConcurrency | undefined, event: { data: Record<string, unknown> }): { key: string; limit: number } | null {
  if (concurrency === undefined) return null;
  const c = typeof concurrency === "number" ? { limit: concurrency } : concurrency;
  if (!(c.limit > 0)) return null;
  const value = c.key ? evaluateKey(c.key, event) : "";
  const scope = c.scope ?? "fn";
  return { key: scope === "fn" ? `fn:${jobId}:${value}` : `${scope}:${value}`, limit: c.limit };
}

export function singletonOf(jobId: string, singleton: { key?: string } | undefined, event: { data: Record<string, unknown> }): string | null {
  if (!singleton) return null;
  return `${jobId}:${singleton.key ? evaluateKey(singleton.key, event) : ""}`;
}

/** Inngest's backoff, roughly: 10 s, 20 s, 40 s … up to 10 minutes, with some jitter. */
export function retryDelayMs(attempt: number, random = Math.random): number {
  const base = Math.min(10_000 * 2 ** Math.max(0, attempt - 1), 600_000);
  return Math.round(base * (0.75 + random() * 0.5));
}

/**
 * Five-field cron expressions in UTC, the forms `app/(cron)/lib/jobs.ts` uses: numbers, `*`,
 * ranges, lists and steps. As in cron, when both day fields are restricted either one matches.
 */
export function cronMatches(expression: string, date: Date): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Invalid cron expression: ${expression}`);
  const bounds: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  const values = [date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay()];
  const hit = fields.map((field, i) => fieldMatches(field, values[i], bounds[i], expression));
  const [minute, hour, dom, month, dow] = hit;
  const domAny = fields[2] === "*";
  const dowAny = fields[4] === "*";
  const day = domAny || dowAny ? dom && dow : dom || dow;
  return minute && hour && month && day;
}

function fieldMatches(field: string, value: number, [lo, hi]: [number, number], expression: string): boolean {
  return field.split(",").some((part) => {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`Invalid cron expression: ${expression}`);
    const step = m[4] ? Number(m[4]) : 1;
    if (step < 1) throw new Error(`Invalid cron expression: ${expression}`);
    let from = lo;
    let to = hi;
    if (m[1] !== "*") {
      from = Number(m[2]);
      to = m[3] !== undefined ? Number(m[3]) : m[4] ? hi : from;
    }
    if (from < lo || to > hi || from > to) throw new Error(`Invalid cron expression: ${expression}`);
    return value >= from && value <= to && (value - from) % step === 0;
  });
}
