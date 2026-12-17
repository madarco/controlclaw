import { sameCommit } from "./software.schema";
import type { UpstreamCommit } from "./update-available";
import type { UpdateSkipReason } from "./update-all.schema";

/**
 * Which boxes the nightly automatic update leaves alone (docs/features/agent-updates.md).
 *
 * In auto mode `cc-reprovision` installs the newest commit on the pinned branch that is at least 24
 * hours old, whatever the box runs now and whatever `update_allow_unverified` says. The console
 * works out that same commit (the "candidate", `autoUpdateCandidate`) and uses it for two checks:
 *
 *   - a box already on the candidate, or on something newer, is skipped. Without this a box someone
 *     updated by hand to a release younger than a day was put back on the older one every night;
 *   - an agent is skipped while the candidate is older than `MIN_AUTO_AGENT_COMMIT`.
 *
 * When the candidate cannot be found (GitHub down, a dev mirror), agents are skipped for this run.
 * The firewall goes ahead as before: it is not affected by the minimum.
 */

/**
 * The oldest release the nightly update may install on an agent (an `openclaw` or `gbrain` box).
 *
 * v1.35.1. Every release before it installs OpenClaw 2026.9.35, and its Meet step refuses that
 * version, which leaves the agent's gateway stopped. Until 1.35.1 is a day old the nightly run would
 * otherwise put v1.35.0 (03f4090a2e06) on every agent in the window.
 *
 * Raise it the same way for a future bad release: the commit and committer date of the first good
 * release after it. Compared by date, so any commit after this one passes. Firewalls are not checked.
 */
export const MIN_AUTO_AGENT_COMMIT: UpstreamCommit & { version: string } = {
  sha: "741591ca8d29cc65521f683f36296bd00d11df6f",
  date: "2026-10-28T12:32:05Z",
  version: "1.35.1",
};

/** What the nightly run would install, or why the console could not find out. */
export type AutoCandidate = { commit: UpstreamCommit | null; reason: string | null };

/** Whether `commit` is `than` or newer, by committer date. False when a date can't be read. */
export function atOrAfter(commit: UpstreamCommit, than: UpstreamCommit): boolean {
  if (sameCommit(commit.sha, than.sha)) return true;
  const a = Date.parse(commit.date);
  const b = Date.parse(than.date);
  return Number.isFinite(a) && Number.isFinite(b) && a >= b;
}

/**
 * Why the nightly run skips this box, or null to run it.
 *
 * `installedCommit` and `installedDate` are what the box reports (the plan row). A box that has not
 * reported a release can't be compared and is not skipped for that, same as before.
 */
export function autoSkipFor(
  row: { role: "mitm" | "openclaw" | "gbrain"; installedCommit: string | null; installedDate: string | null },
  candidate: AutoCandidate,
  min: UpstreamCommit = MIN_AUTO_AGENT_COMMIT,
): Extract<UpdateSkipReason, "auto_same" | "auto_newer" | "auto_waiting" | "auto_unknown"> | null {
  const agent = row.role !== "mitm";
  const target = candidate.commit;
  if (!target) return agent ? "auto_unknown" : null;
  if (row.installedCommit) {
    if (sameCommit(row.installedCommit, target.sha)) return "auto_same";
    if (row.installedDate && atOrAfter({ sha: row.installedCommit, date: row.installedDate }, target)) return "auto_newer";
  }
  if (agent && !atOrAfter(target, min)) return "auto_waiting";
  return null;
}
