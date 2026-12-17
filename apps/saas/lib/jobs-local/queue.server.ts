import "server-only";
import { cuid, db } from "@/lib/db";
import { job } from "@/lib/db/schema/jobs";
import { jobDefinitions, type JobDefinition, type JobEventPayload } from "@/lib/jobs";
import { concurrencyOf, singletonOf } from "./expr";

/**
 * Sending events when the console runs its own jobs (`JOBS_RUNNER=local`,
 * docs/features/background-jobs.md): one `job` row per job the event starts, then a nudge to this
 * process's runner so it does not wait for its next poll.
 */

/** Every job, loaded through the same list `/api/inngest` serves. */
export async function loadJobDefinitions(): Promise<Map<string, JobDefinition>> {
  await import("@/lib/inngest");
  return jobDefinitions();
}

const globalForRunner = globalThis as typeof globalThis & { __controlclawJobRunnerPoke?: () => void };

/** Set by the runner of this process, so a send wakes it at once. */
export function setRunnerPoke(poke: (() => void) | undefined): void {
  globalForRunner.__controlclawJobRunnerPoke = poke;
}

export type EnqueueOptions = { definitions?: Map<string, JobDefinition>; now?: Date };

/**
 * One row per job the events start, in one insert. An event that carries an `id` already sent to a
 * job is dropped by the unique index, as Inngest drops it (Inngest forgets ids after 24 hours; the
 * table keeps them until finished rows are pruned, 7 days). Returns each event's id, in order.
 */
export async function enqueueLocalJobs(events: JobEventPayload[], opts: EnqueueOptions = {}): Promise<{ ids: string[] }> {
  const definitions = opts.definitions ?? (await loadJobDefinitions());
  const byEvent = new Map<string, JobDefinition[]>();
  for (const def of definitions.values()) byEvent.set(def.event, [...(byEvent.get(def.event) ?? []), def]);

  const ids: string[] = [];
  const rows: Array<typeof job.$inferInsert> = [];
  for (const event of events) {
    if (!event?.name) throw new Error("An event needs a name");
    const eventId = event.id ?? cuid();
    ids.push(eventId);
    const data = event.data ?? {};
    const targets = byEvent.get(event.name) ?? [];
    if (targets.length === 0) console.warn(`[jobs] no job runs on ${event.name}; the event is dropped`);
    for (const def of targets) {
      const concurrency = concurrencyOf(def.id, def.options.concurrency, { data });
      rows.push({
        id: cuid(),
        functionId: def.id,
        eventName: event.name,
        eventId,
        data,
        concurrencyKey: concurrency?.key ?? null,
        concurrencyLimit: concurrency?.limit ?? null,
        singletonKey: singletonOf(def.id, def.options.singleton, { data }),
        ...(opts.now ? { runAfter: opts.now, createdAt: opts.now } : {}),
      });
    }
  }
  if (rows.length) {
    await db.insert(job).values(rows).onConflictDoNothing({ target: [job.functionId, job.eventId] });
    globalForRunner.__controlclawJobRunnerPoke?.();
  }
  return { ids };
}
