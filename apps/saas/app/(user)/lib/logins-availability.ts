import type { VmAccessState } from "@/lib/db/schema/vm";

/**
 * Whether the Secrets page can show website logins (docs/plans/website-credentials.md §4.8). The
 * firewall keeps them, so an older one (before 1.3.0) has none to list, and asking it would only
 * time out as "did not answer". Pure, for the client and for tests.
 */

export const LOGINS_NEED_UPDATE = "Update your firewall to use website logins.";
export const LOGINS_DID_NOT_ANSWER = "Your firewall didn’t answer. Start or update it, then refresh.";

/**
 * True when the firewall is online but does not say it keeps website logins (`logins` in its
 * heartbeat within `onlineMs`). An offline firewall is not judged by what it said last: it did not answer.
 */
export function loginsNeedUpdate(box: { access: VmAccessState | null; lastSeenAt: Date | null }, now: Date, onlineMs: number): boolean {
  const online = !!box.lastSeenAt && now.getTime() - box.lastSeenAt.getTime() <= onlineMs;
  return online && box.access?.logins !== true;
}
