import "server-only";
import { runCronJob } from "@/app/(cron)/lib/run.server";
import { CRON_JOBS, type CronJob } from "@/app/(cron)/lib/jobs";
import { LEASE_MARGIN_S } from "@/app/(cron)/lib/lease.server";
import { cronMatches } from "./expr";

/**
 * The scheduled sweeps when the console runs its own jobs (`JOBS_RUNNER=local`,
 * docs/features/background-jobs.md). A timer fires at the start of each minute and runs every job of
 * `app/(cron)/lib/jobs.ts` whose schedule matches, through `runCronJob`: the same `cron_lease`, the
 * same logs and step budget as a Vercel Cron call. The HTTP routes stay for Vercel.
 *
 * A minute the process was down is not made up, as Vercel does not make one up either. A minute the
 * timer fired late for (a busy event loop) is, up to five minutes back. A job still running from its
 * last tick is not started again in this process; the lease covers other processes.
 *
 * Vercel ended a run at its `maxDuration`. Here a run that goes past it plus the lease margin is
 * logged as an error and no longer counts as running, so the next tick starts the job again (its
 * lease has run out by then). The late run cannot be stopped; it ends when it ends. Two late runs of
 * one job at once is the most: while two are still going, the job is not started again.
 *
 * A job whose schedule does not parse is left out at start, with an error, and the others run.
 */
export class CronScheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastMinute: number;
  private stopped = false;
  private readonly running = new Map<string, Promise<void>>();
  /** Runs past their time limit that have not ended yet, per job. */
  private readonly late = new Map<string, number>();
  private readonly run: (name: string) => Promise<unknown>;
  private readonly jobs: Record<string, CronJob>;
  private readonly timeoutMs: (job: CronJob) => number;

  constructor(
    jobs: Record<string, CronJob> = CRON_JOBS,
    run?: (name: string) => Promise<unknown>,
    now = Date.now(),
    opts: { timeoutMs?: (job: CronJob) => number } = {},
  ) {
    this.jobs = Object.fromEntries(
      Object.entries(jobs).filter(([name, job]) => {
        try {
          cronMatches(job.schedule, new Date(now));
          return true;
        } catch (error) {
          console.error(`[cron] ${name}: schedule "${job.schedule}" is not valid; the job will not run`, error);
          return false;
        }
      }),
    );
    this.run = run ?? ((name) => runCronJob(name, jobs));
    // Five seconds past the lease, which `runCronJob` takes a moment after this timer starts: the
    // next tick then finds the lease free.
    this.timeoutMs = opts.timeoutMs ?? ((job) => (job.maxDuration + LEASE_MARGIN_S + 5) * 1000);
    this.lastMinute = Math.floor(now / 60_000);
  }

  start(): void {
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    const next = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    this.timer = setTimeout(() => {
      try {
        this.tick(Date.now());
      } catch (error) {
        console.error("[cron] the tick failed", error);
      } finally {
        this.schedule();
      }
    }, next - Date.now() + 200);
    this.timer.unref?.();
  }

  /** Runs what is due in each whole minute since the last tick. Exposed for the test. */
  tick(now: number): string[] {
    const minute = Math.floor(now / 60_000);
    const started: string[] = [];
    for (let m = Math.max(this.lastMinute + 1, minute - 4); m <= minute; m++) {
      const at = new Date(m * 60_000);
      for (const [name, job] of Object.entries(this.jobs)) {
        if (!cronMatches(job.schedule, at)) continue;
        if (this.running.has(name)) {
          console.info(`[cron] ${name}: still running from its last tick; skipped`);
          continue;
        }
        if ((this.late.get(name) ?? 0) >= 2) {
          console.error(`[cron] ${name}: two runs past their time limit are still going; not started again`);
          continue;
        }
        started.push(name);
        const limit = this.timeoutMs(job);
        let timer: NodeJS.Timeout | undefined;
        let isLate = false;
        const runP = Promise.resolve()
          .then(() => this.run(name))
          .then(() => undefined, (error) => console.error(`[cron] ${name}: failed`, error))
          .finally(() => {
            if (isLate) this.late.set(name, (this.late.get(name) ?? 1) - 1);
          });
        const timedOut = new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            isLate = true;
            this.late.set(name, (this.late.get(name) ?? 0) + 1);
            console.error(`[cron] ${name}: still running after ${Math.round(limit / 1000)} s; the next tick may start it again`);
            resolve();
          }, limit);
          timer.unref?.();
        });
        const p: Promise<void> = Promise.race([runP, timedOut]).finally(() => {
          clearTimeout(timer);
          if (this.running.get(name) === p) this.running.delete(name);
        });
        this.running.set(name, p);
      }
    }
    this.lastMinute = Math.max(this.lastMinute, minute);
    return started;
  }

  /** No more ticks; waits up to `graceMs` for the jobs that are running. */
  async stop(graceMs = 30_000): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    let t: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(this.running.values()), new Promise((r) => (t = setTimeout(r, graceMs)))]);
    clearTimeout(t);
  }
}
