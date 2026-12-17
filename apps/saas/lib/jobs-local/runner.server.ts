import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { job } from "@/lib/db/schema/jobs";
import type { Duration, JobDefinition, JobEventPayload, JobFailureContext, JobStep } from "@/lib/jobs";
import { durationMs, retryDelayMs } from "./expr";
import { enqueueLocalJobs, loadJobDefinitions, setRunnerPoke } from "./queue.server";

/**
 * Runs the console's background jobs in this process (`JOBS_RUNNER=local`,
 * docs/features/background-jobs.md). The cloud uses Inngest instead and never starts this.
 *
 * - A run is a `job` row. The runner takes one with a single `update … where id = (select … for
 *   update skip locked)`, as `cron_lease` does, and holds no transaction or connection while the
 *   handler runs or sleeps: the database may later be PGlite, which has one connection.
 * - `step.run` calls the function and saves what it returned in the row. A run that starts again
 *   (a retry, a restart, a process that died) starts at its first step, and each step that already
 *   finished returns its saved result instead of running again. The step that was running when the
 *   process stopped runs again, as it would under Inngest.
 * - `step.sleep` saves when it ends and waits on a timer; the row is `sleeping` until then, so a
 *   restart wakes it at the same time.
 * - `retries` counts failures since the last step that succeeded, as Inngest counts per step. A
 *   failed step is tried again after a backoff; the error reaches the handler once retries are used up.
 * - `concurrency` is a queue per key, checked when a run is taken. A sleeping run keeps its place,
 *   which is stricter than Inngest (which frees it during a sleep).
 * - The process renews its rows every `heartbeatMs`. A row whose lease ran out belongs to a process
 *   that went away, and the next poll takes it again.
 * - Each claim writes its own token as the row's `owner` (`<process>~<claim>`), and every write is
 *   guarded by it. A process that paused past its lease and took its own row again cannot run it
 *   twice: the stale execution's next write fails and it stops.
 * - A stop (shutdown, a retry, a lost row, `timeouts.finish`) is never thrown into the handler, which
 *   could catch it and act (a `catch` that puts a brain back, say). From then on the step tools never
 *   settle: the handler stays parked where it was, its steps in progress finish and are saved, and the
 *   runner writes the outcome. Under Inngest a handler never sees these either.
 */

const TERMINAL = ["completed", "failed", "cancelled", "skipped"] as const;
const KEEP_FINISHED_MS = 7 * 86_400_000;

export type RunnerOptions = {
  owner?: string;
  /** The jobs this runner runs. Defaults to every job in `lib/inngest/index.ts`. */
  definitions?: () => Promise<Map<string, JobDefinition>>;
  pollMs?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  /** Runs executing at once, not counting the ones asleep. */
  maxRunning?: number;
  retryDelayMs?: (attempt: number) => number;
};

type JobRow = {
  id: string;
  functionId: string;
  eventName: string;
  eventId: string;
  data: Record<string, unknown>;
  /** It was `running` when its process went away, so a step may have stopped half way. */
  interrupted: boolean;
  attempts: number;
  starts: number;
  steps: Record<string, StepMemo>;
  /** Another run with its singleton key held a live lease when this one was taken. */
  singletonBusy: boolean;
  createdAt: Date;
};

type StepMemo = { data?: unknown; error?: { name: string; message: string }; sleepUntil?: number };

/** Why a run stopped before its handler returned. Never thrown into a handler. */
type Stop = { kind: "retry" | "shutdown" | "cancelled" | "lost"; cause?: unknown };

/** What the step tools return once a run has stopped: a promise that never settles. */
const parked = <T>(): Promise<T> => new Promise<T>(() => {});
/** Read again after an await: TypeScript would keep an earlier narrowing. */
const stopKind = (exec: { stop: Stop | null }): Stop["kind"] | null => exec.stop?.kind ?? null;

type Execution = {
  row: JobRow;
  def: JobDefinition;
  /** This claim's token, written as the row's `owner`. */
  token: string;
  stop: Stop | null;
  /** Settles when `stop` is set. */
  stopped: Promise<void>;
  signalStopped: () => void;
  /** Resolved each time no step is in progress. */
  idleWaiters: Array<() => void>;
  /**
   * A handler can run steps and sleeps side by side (`update-org-boxes` waits for every agent at
   * once). The row says `running` while any step is in progress and `sleeping`, until the earliest
   * wake-up, only when every branch is asleep: a crash then tells a half-done step from a pause.
   */
  inSteps: number;
  sleeps: Map<string, number>;
  /** What the row says now, as this process last wrote it. */
  state: "running" | "sleeping";
  runAfter: number;
  /** Writes to the row, one after another, so a late write never undoes a newer state. */
  writes: Promise<unknown>;
  /** Cancels the pending sleeps' timers; a cancelled sleep never settles. */
  wakers: Set<() => void>;
  /** Errors from a step whose retries were used up: if the handler throws one, the run fails. */
  exhausted: WeakSet<object>;
  exhaustedValues: Set<unknown>;
  seen: Map<string, number>;
  done: Promise<void>;
};

const toJson = (value: unknown): unknown => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const errorInfo = (error: unknown) => ({ name: (error as Error)?.name || "Error", message: (error as Error)?.message || String(error) });
const nonRetriable = (error: unknown) => (error as Error)?.name === "NonRetriableError";

export class LocalJobRunner {
  readonly owner: string;
  private readonly loadDefinitions: () => Promise<Map<string, JobDefinition>>;
  private readonly pollMs: number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly maxRunning: number;
  private readonly retryDelay: (attempt: number) => number;

  private definitions = new Map<string, JobDefinition>();
  private readonly executions = new Map<string, Execution>();
  private timers: NodeJS.Timeout[] = [];
  private claiming: Promise<void> | null = null;
  private claimAgain = false;
  private started = false;
  private stopping = false;
  private lastPrune = 0;

  constructor(opts: RunnerOptions = {}) {
    this.owner = opts.owner ?? `jobs-${cuid()}`;
    // `~` separates the owner from each claim's token, and `release()` matches on `<owner>~`.
    if (this.owner.includes("~")) throw new Error("A runner's owner cannot contain ~");
    this.loadDefinitions = opts.definitions ?? loadJobDefinitions;
    this.pollMs = opts.pollMs ?? 5_000;
    this.leaseMs = opts.leaseMs ?? 120_000;
    this.heartbeatMs = opts.heartbeatMs ?? 30_000;
    this.maxRunning = opts.maxRunning ?? 25;
    this.retryDelay = opts.retryDelayMs ?? retryDelayMs;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      this.definitions = await this.loadDefinitions();
    } catch (error) {
      this.started = false;
      throw error;
    }
    this.warnUnknownJobs().catch(() => {});
    setRunnerPoke(() => this.poke());
    this.timers.push(setInterval(() => this.poke(), this.pollMs));
    this.timers.push(setInterval(() => void this.heartbeat(), this.heartbeatMs));
    for (const t of this.timers) t.unref?.();
    this.poke();
  }

  /** Look for work now: a send, or a run that finished and freed its queue. */
  poke(): void {
    if (!this.started || this.stopping) return;
    if (this.claiming) {
      this.claimAgain = true;
      return;
    }
    this.claiming = (async () => {
      do {
        this.claimAgain = false;
        try {
          await this.claimAll();
        } catch (error) {
          console.error("[jobs] could not take queued jobs", error);
        }
      } while (this.claimAgain && !this.stopping);
    })().finally(() => {
      this.claiming = null;
    });
  }

  /** Runs in progress, for the logs and the tests. */
  get running(): number {
    return this.executions.size;
  }

  /**
   * Stop taking runs and stop every run where it is: nothing new starts, the steps in progress get
   * `graceMs` to finish and be saved, then each row is handed back (`queued`, a sleeping one with its
   * wake-up time). A run still in a step after that is left `running` with a lapsed lease, so the
   * next process counts it as interrupted, as if this one had died.
   */
  async stop(graceMs = 30_000): Promise<void> {
    if (!this.started || this.stopping) return;
    this.stopping = true;
    setRunnerPoke(undefined);
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    await this.claiming?.catch(() => {});
    for (const e of this.executions.values()) this.signal(e, { kind: "shutdown" });
    const all = Promise.all([...this.executions.values()].map((e) => e.done));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)))]);
    clearTimeout(timer);
    if (this.executions.size) {
      console.warn(`[jobs] ${this.executions.size} run(s) still in a step after ${graceMs} ms; leaving them to be taken as interrupted`);
      await this.release();
    }
  }

  /** Stop a run: its pending sleeps are cancelled and its step tools park from now on. */
  private signal(exec: Execution, stop: Stop): void {
    if (exec.stop) return;
    exec.stop = stop;
    for (const cancel of [...exec.wakers]) cancel();
    exec.signalStopped();
  }

  /** Settles once no step of the run is in progress. */
  private idle(exec: Execution): Promise<void> {
    return exec.inSteps === 0 ? Promise.resolve() : new Promise((resolve) => exec.idleWaiters.push(resolve));
  }

  private stepDone(exec: Execution): void {
    exec.inSteps--;
    if (exec.inSteps === 0) for (const resolve of exec.idleWaiters.splice(0)) resolve();
  }

  private async claimAll(): Promise<void> {
    const ids = [...this.definitions.keys()];
    if (ids.length === 0) return;
    while (!this.stopping && [...this.executions.values()].filter((e) => e.state !== "sleeping").length < this.maxRunning) {
      const token = `${this.owner}~${cuid()}`;
      const row = await this.claimOne(ids, token);
      if (!row) break;
      const def = this.definitions.get(row.functionId)!;
      let signalStopped = () => {};
      const stopped = new Promise<void>((resolve) => (signalStopped = resolve));
      const exec: Execution = {
        row,
        def,
        token,
        stop: null,
        stopped,
        signalStopped,
        idleWaiters: [],
        inSteps: 0,
        sleeps: new Map(),
        state: "running",
        runAfter: 0,
        writes: Promise.resolve(),
        wakers: new Set(),
        exhausted: new WeakSet(),
        exhaustedValues: new Set(),
        seen: new Map(),
        done: Promise.resolve(),
      };
      this.executions.set(token, exec);
      exec.done = this.execute(exec)
        .catch(async (error) => {
          // The run's outcome could not be written (a database error, say). Let its lease lapse, so
          // the next poll takes it as interrupted instead of it holding its queue while we live.
          console.error(`[jobs] ${row.functionId} ${row.id}: the runner failed; the run will be taken again`, error);
          await db
            .update(job)
            .set({ lockedUntil: sql`now() - interval '1 second'` })
            .where(and(eq(job.id, row.id), eq(job.owner, token), inArray(job.state, ["running", "sleeping"])))
            .catch(() => {});
        })
        .finally(() => {
          this.executions.delete(token);
          this.poke();
        });
    }
    if (Date.now() - this.lastPrune > 3_600_000) {
      this.lastPrune = Date.now();
      await this.prune().catch((error) => console.error("[jobs] could not prune finished jobs", error));
    }
  }

  /**
   * Take the next run that is due, in one statement: queued and due, or left by a process whose
   * lease ran out, and whose concurrency queue has room. Only this runner's jobs, so a test runner
   * never takes the app's rows and the other way round. `interrupted` is a run that was `running`
   * when its process went away: a step may have been half done.
   *
   * Oldest first. A run that already started and is waiting again (handed back at a stop, in a
   * retry's backoff, interrupted) keeps its place in its concurrency queue: a newer run of the same
   * key does not start ahead of it.
   */
  private async claimOne(functionIds: string[], token: string): Promise<JobRow | null> {
    const leaseS = this.leaseMs / 1000;
    const res = (await db.execute(sql`
      with picked as (
        select j.id, j.state as previous_state,
          (j.singleton_key is not null and exists (
            select 1 from job s
            where s.singleton_key = j.singleton_key and s.id <> j.id
              and s.state in ('running', 'sleeping') and s.locked_until >= now()
          )) as singleton_busy
        from job j
        where ${inArray(sql`j.function_id`, functionIds)}
          and j.run_after <= now()
          and (j.state = 'queued' or (j.state in ('running', 'sleeping') and j.locked_until < now()))
          and (j.concurrency_key is null or (
            select count(*) from job r
            where r.concurrency_key = j.concurrency_key and r.id <> j.id
              and (
                (r.state in ('running', 'sleeping') and r.locked_until >= now())
                or (r.state in ('queued', 'running', 'sleeping') and r.starts > 0
                  and (r.created_at, r.id) < (j.created_at, j.id)
                  and ${inArray(sql`r.function_id`, functionIds)})
              )
          ) < j.concurrency_limit)
        order by j.created_at, j.id
        limit 1
        for update skip locked
      )
      update job set state = 'running', owner = ${token}, locked_until = now() + make_interval(secs => ${leaseS}),
        starts = starts + 1, started_at = coalesce(started_at, now()), updated_at = now()
      from picked
      where job.id = picked.id
      returning job.id, job.function_id, job.event_name, job.event_id, job.data, job.attempts, job.starts, job.steps,
        job.created_at, picked.previous_state, picked.singleton_busy
    `)) as unknown as { rows: Array<Record<string, any>> };
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      functionId: r.function_id,
      eventName: r.event_name,
      eventId: r.event_id,
      data: r.data ?? {},
      interrupted: r.previous_state === "running",
      attempts: r.attempts,
      starts: r.starts,
      steps: r.steps ?? {},
      singletonBusy: r.singleton_busy === true,
      createdAt: new Date(r.created_at),
    };
  }

  /** Rows of a job this deployment does not define (renamed or removed) are never taken. Say so. */
  private async warnUnknownJobs(): Promise<void> {
    const ids = [...this.definitions.keys()];
    if (ids.length === 0) return;
    const res = (await db.execute(sql`
      select function_id, count(*)::int as n from job
      where state in ('queued', 'running', 'sleeping') and not (${inArray(sql`function_id`, ids)})
      group by function_id
    `)) as unknown as { rows: Array<{ function_id: string; n: number }> };
    for (const r of res.rows) console.warn(`[jobs] ${r.n} unfinished run(s) of ${r.function_id}, which no job defines; they will not run`);
  }

  /** Renew each run's lease. A run whose row is no longer its own (taken again, cancelled) stops. */
  private async heartbeat(): Promise<void> {
    if (this.stopping || this.executions.size === 0) return;
    // A stopped run still holds its row while its steps in progress finish: keep it, unless it lost it.
    const execs = [...this.executions.values()].filter((e) => e.stop?.kind !== "lost");
    if (execs.length === 0) return;
    try {
      const renewed = await db
        .update(job)
        .set({ lockedUntil: sql`now() + make_interval(secs => ${this.leaseMs / 1000})` })
        .where(and(inArray(job.owner, execs.map((e) => e.token)), inArray(job.state, ["running", "sleeping"])))
        .returning({ owner: job.owner });
      const kept = new Set(renewed.map((r) => r.owner));
      for (const e of execs) if (!kept.has(e.token) && this.executions.has(e.token)) this.signal(e, { kind: "lost" });
    } catch (error) {
      console.error("[jobs] could not renew the leases", error);
    }
  }

  /**
   * Hand back the rows still held after the grace period. A sleeping one goes back to the queue with
   * its wake-up time. A running one was in a step: it keeps `running` with a lease that has run out,
   * so the next process treats it as interrupted, as if this one had died.
   */
  private async release(): Promise<void> {
    await Promise.all([
      db
        .update(job)
        .set({ state: "queued", owner: null, lockedUntil: null, runAfter: sql`greatest(${job.runAfter}, now())`, updatedAt: sql`now()` })
        .where(and(sql`starts_with(${job.owner}, ${`${this.owner}~`})`, eq(job.state, "sleeping"))),
      db
        .update(job)
        .set({ owner: null, lockedUntil: sql`now() - interval '1 second'`, updatedAt: sql`now()` })
        .where(and(sql`starts_with(${job.owner}, ${`${this.owner}~`})`, eq(job.state, "running"))),
    ]).catch((error) => console.error("[jobs] could not hand the runs back", error));
  }

  private async prune(): Promise<void> {
    await db.execute(sql`delete from job where state in ('completed', 'failed', 'cancelled', 'skipped') and finished_at < now() - make_interval(secs => ${KEEP_FINISHED_MS / 1000})`);
  }

  /** Write to the row only while this process still holds it. False when it does not any more. */
  private async write(exec: Execution, set: Partial<typeof job.$inferInsert> | Record<string, unknown>): Promise<boolean> {
    const rows = await db
      .update(job)
      .set({ ...set, updatedAt: sql`now()` } as never)
      .where(and(eq(job.id, exec.row.id), eq(job.owner, exec.token)))
      .returning({ id: job.id });
    return rows.length > 0;
  }

  /**
   * Bring the row up to date: a step's saved result (when given) and the state the branches add up
   * to now. Queued behind the run's other writes, and worked out when its turn comes, so the last
   * write always carries the latest state. Only while the row is still this process's and not
   * finished: one set to `cancelled` by hand stays cancelled, and the run stops at its next step.
   */
  private sync(exec: Execution, memo?: { key: string; value: StepMemo }, extra: Record<string, unknown> = {}): Promise<boolean> {
    if (memo) exec.row.steps[memo.key] = memo.value;
    const write = exec.writes.then(async (): Promise<boolean> => {
      const sleeping = exec.inSteps === 0 && exec.sleeps.size > 0;
      const runAfter = sleeping ? Math.min(...exec.sleeps.values()) : 0;
      const changed = (sleeping ? "sleeping" : "running") !== exec.state || runAfter !== exec.runAfter;
      if (!changed && !memo && Object.keys(extra).length === 0) return true;
      const rows = await db
        .update(job)
        .set({
          ...(memo ? { steps: sql`${job.steps} || ${JSON.stringify({ [memo.key]: memo.value })}::jsonb` } : {}),
          ...(sleeping ? { state: "sleeping", runAfter: new Date(runAfter) } : { state: "running" }),
          lockedUntil: sql`now() + make_interval(secs => ${this.leaseMs / 1000})`,
          updatedAt: sql`now()`,
          ...extra,
        } as never)
        .where(and(eq(job.id, exec.row.id), eq(job.owner, exec.token), inArray(job.state, ["running", "sleeping"])))
        .returning({ id: job.id });
      if (rows.length === 0) {
        this.signal(exec, { kind: "lost" });
        return false;
      }
      exec.state = sleeping ? "sleeping" : "running";
      exec.runAfter = runAfter;
      if (sleeping) this.poke(); // a run whose branches all sleep does not count against `maxRunning`
      return true;
    });
    exec.writes = write.catch(() => {});
    return write;
  }

  /** Inngest gives a step id used twice in one run a suffix; so does this, so replays line up. */
  private stepKey(exec: Execution, id: string): string {
    const n = exec.seen.get(id) ?? 0;
    exec.seen.set(id, n + 1);
    return n === 0 ? id : `${id}:${n}`;
  }

  /** A timer. When the run stops it is cancelled and never settles. */
  private wait(exec: Execution, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const cancel = () => {
        clearTimeout(timer);
        exec.wakers.delete(cancel);
      };
      const timer = setTimeout(() => {
        exec.wakers.delete(cancel);
        resolve();
      }, ms);
      exec.wakers.add(cancel);
    });
  }

  private stepTools(exec: Execution): JobStep {
    const retries = exec.def.options.retries ?? 3;
    /** True when the run must not go on: then the caller returns `parked()`. */
    const halted = () => {
      if (this.stopping) this.signal(exec, { kind: "shutdown" });
      return exec.stop !== null;
    };
    const tools: JobStep = {
      run: async (id, fn) => {
        const key = this.stepKey(exec, id);
        if (exec.stop) return parked();
        const saved = exec.row.steps[key];
        if (saved && "error" in saved && saved.error) {
          const error = Object.assign(new Error(saved.error.message), { name: saved.error.name });
          exec.exhausted.add(error);
          throw error;
        }
        if (saved && "data" in saved) return saved.data as never;
        if (saved) return undefined as never;
        if (halted()) return parked();
        exec.inSteps++;
        let value: unknown;
        try {
          if (exec.state === "sleeping" && !(await this.sync(exec))) return parked(); // another branch is asleep; this one is not
          value = await fn();
        } catch (error) {
          if (stopKind(exec) === "lost") return parked();
          if (exec.stop) {
            // Failed after the run stopped (during a shutdown's grace time, say): not saved, so the
            // next start runs it again. Said here, since the outcome is the stop, not this error.
            console.warn(`[jobs] ${exec.row.functionId} ${exec.row.id}: step ${key} failed after the run stopped`, error);
            return parked();
          }
          const attempts = exec.row.attempts + 1;
          if (attempts <= retries && !nonRetriable(error)) {
            // A step that fails after the run stopped, or with retries left, is not saved: the run
            // takes it again from here. The handler does not see the error.
            this.signal(exec, { kind: "retry", cause: error });
            return parked();
          }
          // Out of retries: saved as failed, so a run that starts again gets the same error back.
          if (!(await this.sync(exec, { key, value: { error: errorInfo(error) } }, { attempts: 0 }))) return parked();
          if (stopKind(exec)) return parked(); // the run stopped meanwhile: the handler must not see it
          exec.row.attempts = 0;
          if (error && typeof error === "object") exec.exhausted.add(error);
          else exec.exhaustedValues.add(error);
          throw error;
        } finally {
          this.stepDone(exec);
        }
        // Saved even when the run stopped meanwhile (a shutdown): the step is done, and the next
        // start must not run it again. Then the handler stays parked.
        const data = toJson(value);
        if (stopKind(exec) === "lost") return parked();
        if (!(await this.sync(exec, { key, value: data === undefined ? {} : { data } }, { attempts: 0 }))) return parked();
        if (exec.stop) return parked();
        exec.row.attempts = 0;
        return data as never;
      },
      sleep: async (id: string, duration: Duration) => {
        const key = this.stepKey(exec, id);
        if (exec.stop) return parked();
        const saved = exec.row.steps[key]?.sleepUntil;
        if (saved === undefined && halted()) return parked();
        const until = saved ?? Date.now() + durationMs(duration);
        const pending = until > Date.now();
        if (pending) exec.sleeps.set(key, until);
        const ok = saved === undefined ? await this.sync(exec, { key, value: { sleepUntil: until } }, { attempts: 0 }) : pending ? await this.sync(exec) : true;
        if (!ok || exec.stop) return parked();
        if (pending) {
          await this.wait(exec, until - Date.now()); // never settles if the run stops meanwhile
          exec.sleeps.delete(key);
          if (exec.stop || !(await this.sync(exec))) return parked();
        }
      },
      sendEvent: (id: string, payload: JobEventPayload | JobEventPayload[]) =>
        tools.run(id, () => enqueueLocalJobs(Array.isArray(payload) ? payload : [payload], { definitions: this.definitions })) as Promise<{ ids: string[] }>,
    };
    return tools;
  }

  private async execute(exec: Execution): Promise<void> {
    const { row, def } = exec;
    const label = `[jobs] ${row.functionId} ${row.id}`;
    const started = Date.now();
    const finish = async (state: (typeof TERMINAL)[number], extra: Record<string, unknown> = {}) =>
      this.write(exec, { state, owner: null, lockedUntil: null, finishedAt: sql`now()`, ...extra });

    // Decided in the claim, which this process makes one at a time: of two runs taken back to
    // back, the first is not busy and the second sees the first already `running`.
    if (row.singletonBusy) {
      console.info(`${label}: skipped, another run with the same singleton key is in progress`);
      await finish("skipped");
      return;
    }

    // Inngest counts a step whose worker went away as a failed attempt; so does this. A job with
    // `retries: 0` fails rather than run a half-done step again (a resize, an update, a batch row),
    // and the sweep that watches it settles it. One with retries starts again from its first step.
    if (row.interrupted) {
      const attempts = row.attempts + 1;
      const message = "The process running this job stopped in the middle of it";
      if (attempts > (def.options.retries ?? 3)) {
        await finish("failed", { attempts, error: `Error: ${message}` });
        console.error(`${label}: failed, ${message.toLowerCase()}`);
        await this.runOnFailure(exec, new Error(message));
        return;
      }
      row.attempts = attempts;
      if (!(await this.write(exec, { attempts, error: message }))) return;
      console.warn(`${label}: ${message.toLowerCase()}; attempt ${attempts}, starting again from its first step`);
    }

    const timeouts = def.options.timeouts;
    if (timeouts?.start && row.starts === 1 && Date.now() - row.createdAt.getTime() > durationMs(timeouts.start)) {
      console.warn(`${label}: cancelled, it waited longer than ${timeouts.start} to start`);
      await finish("cancelled", { error: "timeouts.start" });
      return;
    }
    let finishTimer: NodeJS.Timeout | undefined;
    if (timeouts?.finish) {
      finishTimer = setTimeout(() => this.signal(exec, { kind: "cancelled" }), durationMs(timeouts.finish));
    }

    const event = { name: row.eventName, id: row.eventId, data: row.data };
    const step = this.stepTools(exec);
    // The handler returns, throws, or is parked by a stop; a stop wins.
    const settled = await Promise.race([
      Promise.resolve()
        .then(() => def.handler({ event: event as never, step, runId: row.id, attempt: row.attempts }))
        .then(
          (value) => ({ value, failure: null as unknown }),
          (failure: unknown) => ({ value: undefined, failure: failure ?? new Error("The job threw nothing") }),
        ),
      exec.stopped.then(() => null),
    ]);
    clearTimeout(finishTimer);
    // The handler settled first: its outcome stands, whatever stops after this (a shutdown while a
    // step it did not wait for is still going). Only a lost row overrides it, since nothing can be
    // written then.
    const handlerFirst = settled !== null;
    // Steps still in progress in other branches finish and are saved before the row is written. At a
    // shutdown `stop()` bounds this with its grace time and leaves what is still running interrupted.
    // A `timeouts.finish` cancel ends the run now: a step still in progress keeps going in the
    // background (it cannot be stopped) and its result is refused, since the row is `cancelled`.
    if (exec.stop?.kind !== "cancelled") await this.idle(exec);
    await exec.writes; // a branch's last state write lands before the outcome
    const result = settled?.value;
    const failure = settled?.failure ?? null;
    const stop = handlerFirst ? (exec.stop?.kind === "lost" ? exec.stop : null) : exec.stop;

    if (stop?.kind === "lost") {
      console.warn(`${label}: the row was cancelled or taken by another process; leaving it`);
      await db.update(job).set({ owner: null, lockedUntil: null }).where(and(eq(job.id, row.id), eq(job.owner, exec.token), inArray(job.state, [...TERMINAL])));
      return;
    }
    if (stop?.kind === "shutdown") {
      await this.write(exec, { state: "queued", owner: null, lockedUntil: null, runAfter: sql`greatest(${job.runAfter}, now())` });
      console.info(`${label}: handed back at shutdown`);
      return;
    }
    if (stop?.kind === "cancelled") {
      await finish("cancelled", { error: "timeouts.finish" });
      console.warn(`${label}: cancelled, it ran longer than ${timeouts?.finish}`);
      return;
    }
    const wasExhausted = (failure !== null && typeof failure === "object" && exec.exhausted.has(failure)) || exec.exhaustedValues.has(failure);
    if (stop?.kind === "retry" || (failure && !wasExhausted && !nonRetriable(failure) && row.attempts + 1 <= (def.options.retries ?? 3))) {
      const cause = stop?.cause ?? failure;
      const attempts = row.attempts + 1;
      const delay = this.retryDelay(attempts);
      await this.write(exec, { state: "queued", owner: null, lockedUntil: null, attempts, runAfter: new Date(Date.now() + delay), error: errorInfo(cause).message });
      console.warn(`${label}: attempt ${attempts} failed; trying again in ${Math.round(delay / 1000)} s`, cause);
      return;
    }
    if (failure) {
      const info = errorInfo(failure);
      await finish("failed", { error: `${info.name}: ${info.message}` });
      console.error(`${label}: failed after ${Date.now() - started} ms`, failure);
      await this.runOnFailure(exec, failure);
      return;
    }
    await finish("completed", { result: toJson(result) ?? null, error: null });
    console.info(`${label}: completed in ${Date.now() - started} ms`);
  }

  /** `onFailure` once the run has failed for good. Its steps are not saved: it runs once, now. */
  private async runOnFailure(exec: Execution, error: unknown): Promise<void> {
    const onFailure = exec.def.options.onFailure;
    if (!onFailure) return;
    const { row } = exec;
    const step: JobStep = {
      run: async (_id, fn) => toJson(await fn()) as never,
      sleep: async (_id, duration) => {
        await new Promise((r) => setTimeout(r, durationMs(duration)));
      },
      sendEvent: (_id, payload) => enqueueLocalJobs(Array.isArray(payload) ? payload : [payload], { definitions: this.definitions }),
    };
    const err = error instanceof Error ? error : new Error(String(error));
    const ctx: JobFailureContext<never> = {
      event: {
        name: "inngest/function.failed",
        id: cuid(),
        data: { function_id: row.functionId, run_id: row.id, event: { name: row.eventName, id: row.eventId, data: row.data } as never, error: errorInfo(error) },
      },
      error: err,
      step,
      runId: row.id,
      attempt: row.attempts,
    };
    try {
      await onFailure(ctx as never);
    } catch (failure) {
      console.error(`[jobs] ${row.functionId} ${row.id}: onFailure failed`, failure);
    }
  }
}
