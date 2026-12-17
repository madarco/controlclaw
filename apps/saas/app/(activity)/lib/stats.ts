import { DAY_MS, HOUR_MS } from "@controlclaw/console-ui/lib/stats";

/**
 * The arithmetic behind the console's stat cards, without the database: the day boundaries the
 * counts use and the change against yesterday. `stats.server.ts` runs the queries.
 */

export type EgressStatusCounts = { allowed: number; blocked: number; asked: number; total: number };

export type HourBucket = EgressStatusCounts & {
  /** Start of the hour, ISO. */
  hour: string;
};

export type EgressCounts = {
  /** Since midnight, up to `now`. */
  today: EgressStatusCounts;
  /** Yesterday from midnight up to the same time of day as `now`. */
  yesterday: EgressStatusCounts;
  /** The last 24 hours, oldest first; the last bucket is the hour `now` is in. */
  hourly: HourBucket[];
};

export { DAY_MS, HOUR_MS };

export function emptyCounts(): EgressStatusCounts {
  return { allowed: 0, blocked: 0, asked: 0, total: 0 };
}

/** Adds `n` rows of `status` to `c`. Statuses other than the three are counted in the total only. */
export function addStatus(c: EgressStatusCounts, status: string, n: number): void {
  if (status === "allowed" || status === "blocked" || status === "asked") c[status] += n;
  c.total += n;
}

/**
 * How far `timeZone` is ahead of UTC at `at`, in ms. Read from `Intl`, so a zone with a half-hour
 * offset or daylight saving comes out right for that instant. A zone this runtime does not know
 * counts as UTC rather than failing the cards.
 */
export function zoneOffsetMs(at: Date, timeZone: string): number {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return 0;
  }
  const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The windows the cards count over: today from midnight in `timeZone` to `now`, and yesterday
 * from its midnight to the same time of day. Midnight is placed with the offset in force at
 * midnight, not at `now`, so the morning after a clock change still starts at 00:00. Yesterday's
 * window is "24 hours earlier", which is off by an hour on the day after a change.
 */
export function dayWindows(now: Date, timeZone = "UTC") {
  const local = now.getTime() + zoneOffsetMs(now, timeZone);
  const localMidnight = local - (((local % DAY_MS) + DAY_MS) % DAY_MS);
  const guess = localMidnight - zoneOffsetMs(now, timeZone);
  const todayStart = new Date(localMidnight - zoneOffsetMs(new Date(guess), timeZone));
  return {
    todayStart,
    yesterdayStart: new Date(todayStart.getTime() - DAY_MS),
    yesterdayEnd: new Date(now.getTime() - DAY_MS),
  };
}

/**
 * The 24 hour starts the sparkline shows, oldest first, ending with the hour `now` is in. Hours
 * of the zone (`offsetMs` from `zoneOffsetMs`), so in a half-hour zone they start at :30 UTC.
 */
export function lastHours(now: Date, count = 24, offsetMs = 0): Date[] {
  const current = Math.floor((now.getTime() + offsetMs) / HOUR_MS) * HOUR_MS - offsetMs;
  return Array.from({ length: count }, (_, i) => new Date(current - (count - 1 - i) * HOUR_MS));
}

export { changeLabel, changePct } from "@controlclaw/console-ui/lib/stats";
