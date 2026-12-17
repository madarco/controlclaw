import "server-only";
import { cuid } from "@/lib/db";
import { baseImageRebuildRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import { prodAnsibleCommit, sweepStaleBuildServers } from "./base-image.server";
import { claimBaseImageLease, releaseBaseImageLease, wasBaseImageCommitPromoted } from "./base-image-automation.server";

const defaults = {
  prodAnsibleCommit,
  wasBaseImageCommitPromoted,
  claimBaseImageLease,
  releaseBaseImageLease,
  sweepStaleBuildServers,
  send: async (sha: string, id: string) => {
    await jobs.send({ ...baseImageRebuildRequested.create({ branch: "main", sha }), id });
  },
};
export type BaseImageScheduleDependencies = typeof defaults;

/** How long the check holds the build lease: past the cron route's 120-second limit, and no more. */
export const CHECK_LEASE_MS = 3 * 60_000;

export type BaseImageCheck =
  | { requested: false; reason: string; sweptServers?: number[] }
  | { requested: true; commit: string; sweptServers: number[] };

/**
 * The hourly backstop for the base image (docs/ops/base-image.md), run by the `base-image-check`
 * Vercel Cron job. It used to be an hourly trigger on the Inngest function itself, which cost about
 * six Inngest steps an hour to find out there was nothing to do, and a minute-by-minute claim loop
 * when a build was already running.
 *
 * What it does, in the order the Inngest run did it:
 *
 * 1. Takes the build lease for a moment. If a build holds it, there is nothing to do: that run
 *    catches up to the tip itself when it finishes.
 * 2. Deletes build servers older than the build timeout (a crashed run's leftovers), as the run
 *    did under the same lease, then lets the lease go.
 * 3. Reads the production tip. If it has been promoted (or rolled back by an operator, which keeps
 *    the promoted marker), nothing is due. Otherwise it sends `base-image/rebuild.requested` for
 *    that tip, which promotes a ready candidate or builds one, exactly as the hourly run did.
 *
 * The event id carries the tip and the hour, so a tick Vercel delivers twice sends one event, and a
 * failed build is tried again the next hour, as before.
 */
export async function requestDueBaseImageRebuild(now = new Date(), deps: BaseImageScheduleDependencies = defaults): Promise<BaseImageCheck> {
  const owner = `cron-${cuid()}`;
  // Held only for the sweep, and short: if Vercel kills this run (its limit is 120 s) before the
  // release, the next build waits minutes for it, not the 90 minutes a build's own lease lasts.
  if (!(await deps.claimBaseImageLease(owner, now, CHECK_LEASE_MS))) return { requested: false, reason: "a build is running" };
  let sweptServers: number[];
  try {
    sweptServers = await deps.sweepStaleBuildServers();
  } finally {
    await deps.releaseBaseImageLease(owner);
  }
  const tip = await deps.prodAnsibleCommit();
  if (!tip) return { requested: false, reason: "could not read the Ansible tip", sweptServers };
  if (await deps.wasBaseImageCommitPromoted(tip)) return { requested: false, reason: "the tip is promoted", sweptServers };
  const hour = now.toISOString().slice(0, 13);
  await deps.send(tip, `base-image-hourly-${tip}-${hour}`);
  return { requested: true, commit: tip, sweptServers };
}
