import type { EventType } from "inngest";
import { inngest } from "@/lib/inngest/client";

/**
 * Background jobs, run by Inngest in the cloud or inside the console's own process when it is
 * self-hosted (docs/features/background-jobs.md).
 *
 * `defineJob` declares a function the way `inngest.createFunction` did, and `jobs.send` starts one.
 * `JOBS_RUNNER` picks who runs them:
 *
 * - `inngest` (the default): `defineJob` is `inngest.createFunction` with the same options, and
 *   `jobs.send` is `inngest.send`. Nothing else changes; the cloud runs exactly as before.
 * - `local`: the handler runs in this process (`lib/jobs-local/runner.server.ts`). Each run is a
 *   row in the `job` table, so a restart picks up what was queued, sleeping or half done.
 *
 * Every definition also makes the Inngest function, whatever the runner, so the list Inngest sees
 * never depends on the environment. With `local`, `/api/inngest` answers 404 and nothing calls it.
 */

export type JobsRunner = "inngest" | "local";

let warnedRunner: string | null = null;

/**
 * The runner this process uses. Read on every call, so a test can switch it. Anything but `local`
 * is `inngest`, as `instrumentation.ts` reads it; an unknown value is logged once.
 */
export function jobsRunner(): JobsRunner {
  const value = process.env.JOBS_RUNNER?.trim().toLowerCase();
  if (value === "local") return "local";
  if (value && value !== "inngest" && warnedRunner !== value) {
    warnedRunner = value;
    console.error(`[jobs] JOBS_RUNNER="${value}" is not "inngest" or "local"; using inngest`);
  }
  return "inngest";
}

/** "30s", "1m", "2h", "1d", "250ms", or milliseconds. Other strings throw when the sleep starts. */
export type Duration = number | string;

/** What a step returns once it has been through JSON, as Inngest hands it back. */
export type Jsonified<T> = T extends Date
  ? string
  : T extends (...args: never[]) => unknown
    ? never
    : T extends ReadonlyArray<infer U>
      ? Jsonified<U>[]
      : T extends object
        ? { [K in keyof T]: Jsonified<T[K]> }
        : T;

export type AnyEventType = EventType<string, any>;
export type EventData<E extends AnyEventType> = Parameters<E["create"]>[0] extends infer D ? (D extends Record<string, unknown> ? D : Record<string, unknown>) : never;

/** An event as `jobs.send` takes it: what `someEvent.create(data, { id })` returns, or a plain object. */
export type JobEventPayload = { name: string; data?: Record<string, unknown>; id?: string; ts?: number };

export type JobEvent<E extends AnyEventType> = { name: E["name"]; id: string; data: EventData<E>; ts?: number };

export interface JobStep {
  /** Runs `fn` once per run and returns its result through JSON. A run that starts again gets the saved result. */
  run<T>(id: string, fn: () => T | Promise<T>): Promise<Jsonified<Awaited<T>>>;
  /** Waits, also across a restart. */
  sleep(id: string, duration: Duration): Promise<void>;
  /** Sends events as a step, so a run that starts again does not send them twice. */
  sendEvent(id: string, payload: JobEventPayload | JobEventPayload[]): Promise<{ ids: string[] }>;
}

export type JobContext<E extends AnyEventType> = {
  event: JobEvent<E>;
  step: JobStep;
  /** This run's id: the `job` row's id with `local`, Inngest's run id otherwise. */
  runId: string;
  /** 0 on the first try, 1 on the first retry, and so on. */
  attempt: number;
};

/** The event `onFailure` gets, in Inngest's shape: `data.run_id` is the failed run's `runId`. */
export type JobFailureContext<E extends AnyEventType> = {
  event: { name: "inngest/function.failed"; id: string; data: { function_id: string; run_id: string; event: JobEvent<E>; error: { name: string; message: string } } };
  error: Error;
  step: JobStep;
  runId: string;
  attempt: number;
};

export type JobConcurrency = number | { key?: string; limit: number; scope?: "fn" | "env" | "account" };

export type JobOptions<E extends AnyEventType = AnyEventType> = {
  id: string;
  name?: string;
  /** Retries after the first try, for each step and for the run. Inngest's default is 3. */
  retries?: number;
  /** At most `limit` runs at a time, per value of `key` (an expression on `event.data`). */
  concurrency?: JobConcurrency;
  /** `skip`: a run whose key already has one in progress is skipped. */
  singleton?: { key?: string; mode: "skip" };
  /** `start`: give up on a run that waited longer than this; `finish`: cancel one running longer. */
  timeouts?: { start?: Duration; finish?: Duration };
  onFailure?: (ctx: JobFailureContext<E>) => Promise<unknown>;
};

export type JobHandler<E extends AnyEventType> = (ctx: JobContext<E>) => Promise<unknown>;

/** A job as the local runner keeps it. */
export type JobDefinition = {
  id: string;
  event: string;
  options: JobOptions;
  handler: JobHandler<AnyEventType>;
};

const globalForJobs = globalThis as typeof globalThis & { __controlclawJobDefinitions?: Map<string, JobDefinition> };

/**
 * Every job defined in this process, by id. On `globalThis` so the runner, which `instrumentation.ts`
 * starts, sees the same list as the route modules (`next dev` evaluates a module once per bundle).
 * A module evaluated again replaces its own entries.
 */
export function jobDefinitions(): Map<string, JobDefinition> {
  return (globalForJobs.__controlclawJobDefinitions ??= new Map());
}

/**
 * Declare a job. `options` are Inngest's (`id`, `name`, `retries`, `concurrency`, `singleton`,
 * `timeouts`, `onFailure`); `trigger` is the event that starts it. Returns the Inngest function,
 * which `lib/inngest/index.ts` lists for `/api/inngest`.
 */
export function defineJob<E extends AnyEventType>(options: JobOptions<E>, trigger: E, handler: JobHandler<E>) {
  jobDefinitions().set(options.id, {
    id: options.id,
    event: trigger.name,
    options: options as JobOptions,
    handler: handler as unknown as JobHandler<AnyEventType>,
  });
  // The handler and `onFailure` get Inngest's context, which has everything `JobContext` names.
  return inngest.createFunction({ ...options, triggers: [trigger] } as any, handler as any);
}

/**
 * Start jobs: one event or several. Returns the events' ids, in order, as `inngest.send` does. An
 * event with an `id` that was sent before starts nothing the second time.
 */
async function send(payload: JobEventPayload | JobEventPayload[]): Promise<{ ids: string[] }> {
  if (jobsRunner() === "local") {
    const { enqueueLocalJobs } = await import("@/lib/jobs-local/queue.server");
    return enqueueLocalJobs(Array.isArray(payload) ? payload : [payload]);
  }
  // Looked up on each call, not bound once: tests replace `inngest.send`.
  return inngest.send(payload as any);
}

export const jobs = { send };
