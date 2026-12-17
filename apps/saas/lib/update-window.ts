/** Windows follow local wall-clock hours. A skipped DST hour does not start a run. */
export type UpdateWindow = {
  windowStartHour: number;
  windowHours: number;
  timezone: string;
};
export function localHour(now: Date, timezone: string): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );
}
export function inUpdateWindow(window: UpdateWindow, now: Date): boolean {
  return (
    (localHour(now, window.timezone) - window.windowStartHour + 24) % 24 <
    window.windowHours
  );
}
export function autoUpdateDue(
  window: UpdateWindow & { lastAutoRunAt: Date | null },
  now: Date,
): boolean {
  return (
    localHour(now, window.timezone) === window.windowStartHour &&
    (!window.lastAutoRunAt ||
      now.getTime() - window.lastAutoRunAt.getTime() > 20 * 60 * 60_000)
  );
}
/** Find the first local hour outside this window, including offset changes at DST. */
export function updateWindowEndsAt(
  window: UpdateWindow,
  now: Date,
): Date | null {
  if (!inUpdateWindow(window, now)) return null;
  const minute = 60_000;
  for (
    let t = Math.floor(now.getTime() / minute) * minute + minute;
    t <= now.getTime() + 26 * 60 * minute;
    t += minute
  ) {
    const candidate = new Date(t);
    if (!inUpdateWindow(window, candidate)) return candidate;
  }
  return null;
}
export function canStartAutoItem(
  enabled: boolean,
  windowEndsAt: Date | null,
  now: Date,
): boolean {
  return (
    enabled && windowEndsAt !== null && now.getTime() < windowEndsAt.getTime()
  );
}
