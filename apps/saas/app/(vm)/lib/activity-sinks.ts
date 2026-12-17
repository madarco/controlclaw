import type { z } from "zod";
import { sessionSink } from "@/app/(health)/lib/session-sink";
import { metricSink } from "@/app/(health)/lib/metric-sink";
import { ACTIVITY_SOURCES, issuePath, SOURCES_BY_ROLE, type RecordIssue } from "@/app/(activity)/lib/activity-ingest.schema";
import { teamChatStatsSink } from "@/app/(mitm)/lib/team-chat-stats.sink";
import { brainStatsSink } from "@/app/(brain)/lib/brain-stats.sink";
import { llmRunUsageSink, llmUsageSink } from "@/app/(llm)/lib/llm-usage.sink";

/**
 * Activity sources that do not become `agent_activity` rows: resource samples (`metric`), the
 * brain's counts (`brain_stats`), team chat's counts (`teamchat_stats`). They ride the same upload
 * as the activity log, with the same token and the same at-least-once shipping, and each writes
 * to its own table.
 *
 * The ingest route (`app/(vm)/api/vm-agent/activity/route.ts`) looks a record's `source` up here
 * before it reads it as activity, so a new source is one file with its sink and one line in
 * `ACTIVITY_SINKS`, and nobody edits the route's dispatch for it. Plan: docs/plans/console-v3.md.
 *
 * A sink's source must be new: one that is already an activity source would take those records
 * away from the activity path and its role check, so `splitBySink` refuses it.
 *
 * Sinks run after the batch's activity inserts, not in a transaction with them. If a sink throws,
 * the route answers 500 and the box sends the whole batch again: the activity rows are deduplicated
 * by their keys, and the sink sees its records a second time. So every sink must be idempotent:
 * its table has a unique key built from the record (a dedupe key, or for example
 * (vm_id, resolution, bucket)), and `write` inserts with `ON CONFLICT` on it.
 */

export type VmRole = "openclaw" | "mitm" | "gbrain";

export type SinkContext = {
  organizationId: string;
  /** The box that shipped the batch. */
  vmId: string;
  role: VmRole;
  /** Milliseconds; the route's clock for the whole batch. */
  now: number;
};

export interface ActivitySink<T = unknown> {
  source: string;
  /** Strips anything the sink does not keep, as the activity schemas do: metadata only. */
  schema: z.ZodType<T>;
  /** The box roles that may ship this source. Any other role gets the route's 403. */
  roles: readonly VmRole[];
  /**
   * Writes the batch's records of this source, after the activity inserts and outside their
   * transaction. Must be idempotent (`ON CONFLICT` on a unique key from the record): the box ships
   * at-least-once and resends the whole batch when any write fails. Returns how many rows it took.
   */
  write(records: T[], ctx: SinkContext): Promise<number>;
}

/** Lets a sink of any record type sit in one list without widening its own `write`. */
export function defineSink<T>(sink: ActivitySink<T>): ActivitySink<unknown> {
  return sink as unknown as ActivitySink<unknown>;
}

/** Every sink. Each unit that adds a source adds its line. */
export const ACTIVITY_SINKS: readonly ActivitySink<unknown>[] = [defineSink(teamChatStatsSink), defineSink(brainStatsSink), defineSink(sessionSink), defineSink(metricSink), defineSink(llmUsageSink), defineSink(llmRunUsageSink)];

export type SinkBatch = { sink: ActivitySink<unknown>; records: unknown[] };

/** The sources a sink may not claim: every activity source, and every source a role may ship. */
const RESERVED_SOURCES = new Set(["egress", ...ACTIVITY_SOURCES, ...Object.values(SOURCES_BY_ROLE).flat()]);

/** Throws when a sink claims an activity source, or two sinks claim the same source. */
export function assertSinkSources(sinks: readonly ActivitySink<unknown>[]): void {
  const seen = new Set<string>();
  for (const s of sinks) {
    if (RESERVED_SOURCES.has(s.source)) throw new Error(`activity sink "${s.source}" claims an activity source`);
    if (seen.has(s.source)) throw new Error(`two activity sinks claim "${s.source}"`);
    seen.add(s.source);
  }
}

/**
 * Splits the raw records of a batch into the ones a sink takes, parsed and grouped by sink, and
 * the rest, still raw, for the activity path. A sink record its schema refuses is skipped with an
 * issue, like an activity record the route cannot read.
 */
export function splitBySink(
  raw: readonly unknown[],
  sinks: readonly ActivitySink<unknown>[] = ACTIVITY_SINKS,
): { batches: SinkBatch[]; rest: Array<{ raw: unknown; index: number }>; skipped: number; firstIssue: RecordIssue | null } {
  assertSinkSources(sinks);
  const bySource = new Map(sinks.map((s) => [s.source, s]));
  const batches = new Map<ActivitySink<unknown>, unknown[]>();
  const rest: Array<{ raw: unknown; index: number }> = [];
  let skipped = 0;
  let firstIssue: RecordIssue | null = null;
  raw.forEach((r, index) => {
    const source = r && typeof r === "object" && !Array.isArray(r) ? (r as { source?: unknown }).source : undefined;
    const sink = typeof source === "string" ? bySource.get(source) : undefined;
    if (!sink) {
      rest.push({ raw: r, index });
      return;
    }
    const parsed = sink.schema.safeParse(r);
    if (!parsed.success) {
      skipped++;
      const first = parsed.error.issues[0];
      firstIssue ??= { path: issuePath(`records[${index}]`, first?.path ?? []), code: first?.code ?? "invalid" };
      return;
    }
    const list = batches.get(sink) ?? [];
    list.push(parsed.data);
    batches.set(sink, list);
  });
  return { batches: [...batches].map(([sink, records]) => ({ sink, records })), rest, skipped, firstIssue };
}
