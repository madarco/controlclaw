/**
 * What the console says about automatic updates, from the settings row and what the firewall
 * reports. Plain functions, shared by the Firewall page's section and the Overview's update line.
 *
 * The console's `auto_update` is a wish. What runs a night is the standing permission on the
 * firewall (`update_state.autoUpdateConfirmedAt`), and a new firewall starts without it: the
 * firewall deleted with the last agent took it along. So updates count as on only when the firewall
 * reports the permission.
 */

/** The last nightly run, from its batch (`org_update_batch`, kind `auto`). */
export type AutoRunView = {
  at: string;
  status: "running" | "done" | "failed" | "cancelled";
  /** Why it failed, in the firewall's or the batch's words. Null unless `failed`. */
  error: string | null;
};

export type AutoUpdateRead = {
  autoUpdate: boolean;
  /** The firewall can run automatic updates (it reports `update_state.autoUpdate`). */
  supported: boolean;
  /** When the firewall's standing permission was written, as the firewall reports it. */
  firewallConfirmedAt: string | null;
  lastRun: AutoRunView | null;
};

/**
 * On in the console, but the firewall holds no permission: every nightly run is refused ("Automatic
 * updates are off."). Only said of a firewall that reports automatic updates at all; one that has
 * not reported yet says nothing either way.
 */
export function needsConfirmAgain(s: Pick<AutoUpdateRead, "autoUpdate" | "supported" | "firewallConfirmedAt">): boolean {
  return s.autoUpdate && s.supported && !s.firewallConfirmedAt;
}

/** On, and the firewall agrees. */
export function autoUpdateActive(s: Pick<AutoUpdateRead, "autoUpdate" | "supported" | "firewallConfirmedAt">): boolean {
  return s.autoUpdate && !needsConfirmAgain(s);
}

/**
 * The last nightly run when it failed and nothing has fixed it since: a run that failed before the
 * firewall was given the permission again is history, not a problem.
 */
export function failedLastRun(s: Pick<AutoUpdateRead, "autoUpdate" | "firewallConfirmedAt" | "lastRun">): AutoRunView | null {
  const run = s.lastRun;
  if (!s.autoUpdate || run?.status !== "failed") return null;
  if (s.firewallConfirmedAt && Date.parse(s.firewallConfirmedAt) > Date.parse(run.at)) return null;
  return run;
}

/** A batch's status, as the last-run line needs it. A run someone cancelled is not a failure. */
export function autoRunStatus(status: string): AutoRunView["status"] {
  if (status === "done") return "done";
  if (status === "cancelled") return "cancelled";
  if (status === "failed" || status === "expired") return "failed";
  return "running";
}

/**
 * When the firewall's permission was written, as far as the console knows: what the firewall last
 * reported, or, when the console recorded a grant after that report (the firewall applied it
 * between two beats), the console's own time for it. Without the second case a permission granted
 * on first use reads as missing until the next beat, and "Confirm again" would ask for a second one.
 */
export function firewallGrantAt(
  report: { autoUpdateConfirmedAt?: string | null; at?: string | null } | null | undefined,
  consoleConfirmedAt: Date | string | null | undefined,
): string | null {
  if (report?.autoUpdateConfirmedAt) return report.autoUpdateConfirmedAt;
  if (!consoleConfirmedAt || !report?.at) return null;
  const granted = new Date(consoleConfirmedAt);
  return granted.getTime() > Date.parse(report.at) ? granted.toISOString() : null;
}
