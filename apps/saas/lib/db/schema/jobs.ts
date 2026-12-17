import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * One row per run of a background job when the console runs its own jobs (`JOBS_RUNNER=local`,
 * `lib/jobs-local/runner.server.ts`, docs/features/background-jobs.md). Empty in the cloud, where
 * Inngest runs them.
 *
 * - `state`: `queued` (waiting for `run_after`), `running`, `sleeping` (inside a `step.sleep`, until
 *   `run_after`), then `completed`, `failed`, `cancelled` or `skipped`.
 * - `steps`: what each finished step returned, by step id, and when each sleep ends. A run that starts
 *   again (a restart, a retry) gets these back instead of running the step again.
 * - `owner` and `locked_until`: the process running it. A process renews its rows every half minute;
 *   a row whose `locked_until` has passed belongs to a process that went away and is taken again.
 * - `attempts`: failures since the last step that succeeded, which is the handler's `attempt`.
 */
export const job = pgTable(
  "job",
  {
    id: text("id").primaryKey(),
    functionId: text("function_id").notNull(),
    eventName: text("event_name").notNull(),
    /** The sender's id when it gave one (a second send with it is dropped), else a new one. */
    eventId: text("event_id").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    state: text("state", { enum: ["queued", "running", "sleeping", "completed", "failed", "cancelled", "skipped"] }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    /** How many times a process took the run: the first start, each retry and each restart. */
    starts: integer("starts").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
    /** From the job's `concurrency` and `singleton` options, worked out when the event was sent. */
    concurrencyKey: text("concurrency_key"),
    concurrencyLimit: integer("concurrency_limit"),
    singletonKey: text("singleton_key"),
    steps: jsonb("steps").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    owner: text("owner"),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    result: jsonb("result"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("job_function_event_idx").on(t.functionId, t.eventId),
    index("job_state_run_after_idx").on(t.state, t.runAfter),
    index("job_concurrency_idx").on(t.concurrencyKey, t.state),
  ],
);

export type Job = typeof job.$inferSelect;
