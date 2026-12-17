import "server-only";
import { cuid } from "@/lib/db";
import { cronAuthorized } from "./auth";
import { isSelfHosted } from "@/lib/runtime-env";
import { CRON_JOBS, type CronContext, type CronJob, type CronJobName } from "./jobs";
import { acquireCronLease, LEASE_MARGIN_S, releaseCronLease } from "./lease.server";

/** Thrown by `steps` when a part failed; carries what every part returned so the response shows it. */
export class CronStepsFailed extends Error {
  constructor(
    readonly results: Record<string, unknown>,
    readonly failed: string[],
  ) {
    super(`steps failed: ${failed.join(", ")}`);
  }
}

/**
 * Steps stop being started this long before the route's `maxDuration`, so a long list ends with a
 * clear "not reached" in the logs and the response, rather than being killed mid-step with nothing
 * said about the steps after it.
 */
export const STEP_BUDGET_MARGIN_S = 60;

function stepsFor(job: string, deadline: number): CronContext["steps"] {
  return async (list, opts = {}) => {
    const results: Record<string, unknown> = {};
    const failed: string[] = [];
    for (const [i, [id, run]] of list.entries()) {
      if (Date.now() >= deadline) {
        const rest = list.slice(i).map(([skipped]) => skipped);
        for (const skipped of rest) results[skipped] = { skipped: "out of time" };
        failed.push(...rest);
        console.error(`[cron] ${job}: out of time before step ${id}; not run: ${rest.join(", ")}`);
        break;
      }
      try {
        results[id] = await run();
      } catch (error) {
        failed.push(id);
        results[id] = { failed: true };
        console.error(`[cron] ${job}: step ${id} failed`, error);
        if (opts.stopOnError) break;
      }
    }
    if (failed.length) throw new CronStepsFailed(results, failed);
    return results;
  };
}

export type CronRunResult = { status: 200 | 500; body: Record<string, unknown> };

/**
 * One run of a job: take its lease, run it, let the lease go. A run that finds the lease taken
 * returns 200 with `skipped`, since the other run is doing the work. A failure is logged with the
 * job's name and answered with a 500 that says nothing more than which steps failed; the next tick
 * runs the job again (Vercel does not retry).
 */
export async function runCronJob(job: string, jobs: Record<string, CronJob> = CRON_JOBS): Promise<CronRunResult> {
  if (!Object.hasOwn(jobs, job)) return { status: 500, body: { job, ok: false, error: "Unknown job" } };
  const def = jobs[job];
  if (def.cloudOnly && isSelfHosted()) {
    return { status: 200, body: { job, ok: true, skipped: "This job runs only in ControlClaw's cloud." } };
  }
  const owner = cuid();
  const started = Date.now();
  const ms = () => Date.now() - started;

  let acquired: boolean;
  try {
    acquired = await acquireCronLease(job, owner, (def.maxDuration + LEASE_MARGIN_S) * 1000);
  } catch (error) {
    console.error(`[cron] ${job}: could not take the lease`, error);
    return { status: 500, body: { job, ok: false, error: "The job failed; see the logs." } };
  }
  if (!acquired) {
    console.info(`[cron] ${job}: skipped, another run holds the lease`);
    return { status: 200, body: { job, ok: true, skipped: "Another run of this job is in progress." } };
  }

  try {
    const deadline = started + Math.max(def.maxDuration - STEP_BUDGET_MARGIN_S, def.maxDuration / 2) * 1000;
    const result = await def.run({ job, steps: stepsFor(job, deadline) });
    console.info(`[cron] ${job}: done in ${ms()} ms`);
    return { status: 200, body: { job, ok: true, ms: ms(), result } };
  } catch (error) {
    if (error instanceof CronStepsFailed) {
      return { status: 500, body: { job, ok: false, ms: ms(), error: "Some steps failed; see the logs.", failedSteps: error.failed, result: error.results } };
    }
    console.error(`[cron] ${job}: failed`, error);
    return { status: 500, body: { job, ok: false, ms: ms(), error: "The job failed; see the logs." } };
  } finally {
    await releaseCronLease(job, owner).catch((error) => console.error(`[cron] ${job}: could not release the lease`, error));
  }
}

/**
 * The GET handler for a job's route. Vercel Cron calls it with `Authorization: Bearer $CRON_SECRET`;
 * anything else is a 401, and so is every call while `CRON_SECRET` is unset.
 */
export function cronRoute(job: CronJobName) {
  return async function GET(request: Request): Promise<Response> {
    if (!cronAuthorized(request.headers.get("authorization"))) {
      if (!process.env.CRON_SECRET?.trim()) console.error(`[cron] ${job}: CRON_SECRET is not set; refusing the call`);
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { status, body } = await runCronJob(job);
    return Response.json(body, { status, headers: { "cache-control": "no-store" } });
  };
}
