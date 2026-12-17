import { z } from "zod";

/**
 * Resource history for the CPU and Memory cards on an agent's Home tab (docs/plans/agent-stats.md,
 * step 2). The pure parts: the record the vm-agent ships, the minute it lands in, and the
 * downsampling the cards read. The table is `agent_metric` (lib/db/schema/metrics.ts).
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
/** Minute rows older than this become hour rows. */
export const METRIC_MINUTE_KEEP_MS = 48 * HOUR_MS;
/** Hour rows older than this are deleted. */
export const METRIC_HOUR_KEEP_MS = 90 * 24 * HOUR_MS;
/**
 * The cards' line: 24 hours in 15-minute points. The plan said 5 minutes; 288 points on a card
 * 150 to 300 px wide drew a jagged band, 96 reads as a line and still shows a short spike.
 */
export const SERIES_HOURS = 24;
export const SERIES_STEP_MS = 15 * MINUTE_MS;
/** The newest sample stands for "now" while it is younger than this; else the card asks the box. */
export const SAMPLE_FRESH_MS = 3 * MINUTE_MS;

const pct = z.number().finite().min(0).max(100).nullish().catch(null);

/** One sample from the vm-agent (`rust/bins/vm-agent/src/platform/metrics.rs`). Anything else is stripped. */
export const metricRecordSchema = z.object({
  source: z.literal("metric"),
  /** Epoch ms on the box's clock. */
  ts: z.number().finite().positive(),
  cpu_pct: pct,
  mem_pct: pct,
  disk_pct: pct,
  disk_volume: z.enum(["system", "data"]).nullish().catch(null),
  load1: z.number().finite().min(0).max(10_000).nullish().catch(null),
  /** OpenClaw's state, for the problems list (docs/features/problems.md). Absent from older agents. */
  openclaw: z.enum(["running", "starting", "restarting", "crashing", "stopped", "failed", "unknown"]).optional().catch(undefined),
  /** The chat channels, as the agent reads them; the error is a fixed code, never OpenClaw's text. */
  channels: z
    .array(
      z
        .object({
          type: z.enum(["telegram", "slack", "whatsapp"]),
          configured: z.boolean(),
          running: z.boolean(),
          connected: z.boolean(),
          reason: z.enum(["auth", "logged_out", "network", "other"]).nullable(),
          /** It has connected on this agent at least once (WhatsApp waiting for its QR scan has not). */
          seen: z.boolean().optional(),
        })
        .strip(),
    )
    .max(10)
    .optional()
    .catch(undefined),
});
export type MetricRecord = z.infer<typeof metricRecordSchema>;

/** A box clock up to this far ahead of ours is taken as it is (NTP steps, a slightly fast clock). */
export const FUTURE_TOLERANCE_MS = 5 * MINUTE_MS;

/**
 * How far back to move a batch's samples so none lands in the future: by how much its newest sample
 * is ahead of us, once that is past `FUTURE_TOLERANCE_MS`; else 0. The whole batch moves together, so
 * a queue of samples from a box whose clock runs ahead keeps one minute per sample instead of all of
 * them landing in our current minute (and all but one being dropped as duplicates).
 */
export function batchSkewMs(tsList: readonly number[], now: number): number {
  const ahead = Math.max(0, ...tsList) - now;
  return ahead > FUTURE_TOLERANCE_MS ? ahead : 0;
}

/**
 * The minute a sample lands in, on the box's clock less the batch's `skewMs`, and never more than
 * `FUTURE_TOLERANCE_MS` ahead of ours. Null for a sample older than the minute rows are kept: its
 * hour may already be rolled up, and a box queues a day at most, so only a box with a clock far
 * behind sends one.
 */
export function minuteBucket(tsMs: number, now: number, skewMs = 0): Date | null {
  const ms = Math.min(tsMs - skewMs, now + FUTURE_TOLERANCE_MS);
  if (ms < now - METRIC_MINUTE_KEEP_MS + HOUR_MS) return null;
  return new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS);
}

export type MetricPoint = { at: number; cpuPct: number | null; memPct: number | null };

/** What the cards draw: `slots` evenly spaced points, null where the box sent nothing. */
export type ResourceSeries = {
  /** ISO start of each slot, oldest first. */
  slots: string[];
  cpu: (number | null)[];
  mem: (number | null)[];
  /**
   * The newest sample, if any: its time and values, and whether it is younger than
   * `SAMPLE_FRESH_MS` by the server's clock (the reader's may be off).
   */
  latest: { at: string; cpuPct: number | null; memPct: number | null; fresh: boolean } | null;
};

const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

/**
 * Averages minute samples into `SERIES_STEP_MS` slots covering the `hours` before `now`. A slot with
 * no sample is null, so a box that was off shows as a gap, not as zero.
 */
export function downsample(points: readonly MetricPoint[], now: number, hours = SERIES_HOURS, stepMs = SERIES_STEP_MS): ResourceSeries {
  const n = Math.round((hours * HOUR_MS) / stepMs);
  // The last slot is the one `now` is in.
  const lastStart = Math.floor(now / stepMs) * stepMs;
  const first = lastStart - (n - 1) * stepMs;
  const cpu: number[][] = Array.from({ length: n }, () => []);
  const mem: number[][] = Array.from({ length: n }, () => []);
  let latest: MetricPoint | null = null;
  for (const p of points) {
    const i = Math.floor((p.at - first) / stepMs);
    if (i < 0 || i >= n) continue;
    if (p.cpuPct !== null) cpu[i]!.push(p.cpuPct);
    if (p.memPct !== null) mem[i]!.push(p.memPct);
    if (!latest || p.at > latest.at) latest = p;
  }
  return {
    slots: Array.from({ length: n }, (_, i) => new Date(first + i * stepMs).toISOString()),
    cpu: cpu.map(avg),
    mem: mem.map(avg),
    latest: latest ? { at: new Date(latest.at).toISOString(), cpuPct: latest.cpuPct, memPct: latest.memPct, fresh: now - latest.at <= SAMPLE_FRESH_MS } : null,
  };
}

/** Memory in GB (decimal, as the meters), as the design draws it: the share times the box's total. */
export function memGb(pct: number, totalBytes: number): number {
  return ((pct / 100) * totalBytes) / 1e9;
}
