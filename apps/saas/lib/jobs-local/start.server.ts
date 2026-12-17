import "server-only";
import { LocalJobRunner } from "./runner.server";
import { CronScheduler } from "./scheduler.server";
import { CRON_JOBS } from "@/app/(cron)/lib/jobs";
import { pgliteCronJobs } from "@/lib/db/pglite.cron";
import { dockerCronJobs } from "@/app/(vm)/lib/docker/docker.cron";
import { backupsEnabled, backupSummary, describeBackups } from "@/lib/db/pglite-backup";

/** On PGlite, says at start when the last backup was and how big it is (docs/pglite-backups.md). */
function logPgliteBackups(): void {
  if (!backupsEnabled()) return;
  try {
    console.info(`[pglite] ${describeBackups(backupSummary())}`);
  } catch (error) {
    console.error("[pglite] could not read the backups folder", error);
  }
}

/**
 * Starts the local job runner and the cron timer, once per process (`instrumentation.ts`, only with
 * `JOBS_RUNNER=local`; docs/features/background-jobs.md).
 *
 * Kept on `globalThis`: `next dev` evaluates modules again after an edit, and a second runner in the
 * same process would take runs beside the first.
 *
 * On SIGTERM or SIGINT it stops taking runs and ticks, waits up to `JOBS_SHUTDOWN_GRACE_MS` (default
 * 25 s) for the steps in progress, and hands back what is left. Next.js also listens for these
 * signals and exits when its server has closed, which can be sooner. With `NEXT_MANUAL_SIG_HANDLE=true`
 * Next.js leaves the signals alone and this exits once the jobs have stopped.
 */
type LocalJobs = { runner: LocalJobRunner; scheduler: CronScheduler; stopping?: Promise<void> };
const globalForJobs = globalThis as typeof globalThis & { __controlclawLocalJobs?: LocalJobs };

export function startLocalJobs(): LocalJobs {
  const existing = globalForJobs.__controlclawLocalJobs;
  if (existing) return existing;
  const runner = new LocalJobRunner();
  // On PGlite, the nightly VACUUM and backup run here too; the cloud's list has no such jobs.
  // Agents in Docker: the egress sweep (docker.cron.ts), on a self-hosted console with Docker only.
  const scheduler = new CronScheduler({ ...CRON_JOBS, ...pgliteCronJobs(), ...dockerCronJobs() });
  logPgliteBackups();
  const jobs: LocalJobs = { runner, scheduler };
  globalForJobs.__controlclawLocalJobs = jobs;

  // A start that fails (a job module that throws while loading) is tried again every 30 seconds,
  // loudly, rather than leaving a console that queues jobs nothing runs.
  const startRunner = () =>
    runner.start().then(
      () => console.info(`[jobs] local runner started (${runner.owner})`),
      (error) => {
        console.error("[jobs] the local runner did not start; trying again in 30 s", error);
        if (!jobs.stopping) setTimeout(startRunner, 30_000).unref?.();
      },
    );
  void startRunner();
  scheduler.start();
  console.info("[cron] local scheduler started");

  const grace = Number(process.env.JOBS_SHUTDOWN_GRACE_MS) || 25_000;
  const onSignal = (signal: NodeJS.Signals) => {
    if (jobs.stopping) return;
    console.info(`[jobs] ${signal}: no new runs; waiting up to ${grace} ms for the running steps`);
    jobs.stopping = Promise.all([runner.stop(grace), scheduler.stop(grace)]).then(() => {
      console.info("[jobs] stopped");
      if (process.env.NEXT_MANUAL_SIG_HANDLE) process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  return jobs;
}
