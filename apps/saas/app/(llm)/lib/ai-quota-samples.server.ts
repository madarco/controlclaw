import "server-only";
import { and, asc, desc, eq, gte, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { aiQuotaSample, llmRunUsage, llmUsageHourly } from "@/lib/db/schema/ai-usage";
import { FORECAST_WINDOW_DAYS, type QuotaSample } from "./ai-usage";

/**
 * The included tokens' use over time (docs/features/ai-usage.md#forecast). The gateway only says
 * what a key spent this month, so the 15-minute read keeps one sample an hour: the forecast's rate
 * is the difference between them.
 */

const HOUR_MS = 60 * 60_000;
export const SAMPLE_RETENTION_DAYS = 62;
export const USAGE_RETENTION_MONTHS = 13;

/** The newest read of the hour wins. */
export async function recordQuotaSample(organizationId: string, now: Date, usedUsd: number, availableUsd: number): Promise<void> {
  const hour = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  await db
    .insert(aiQuotaSample)
    .values({ organizationId, hour, usedUsd, availableUsd })
    .onConflictDoUpdate({ target: [aiQuotaSample.organizationId, aiQuotaSample.hour], set: { usedUsd, availableUsd } });
}

/** The samples the forecast reads, the last week's, oldest first. */
export async function quotaSamples(organizationId: string, now: Date): Promise<QuotaSample[]> {
  const rows = await db
    .select({ hour: aiQuotaSample.hour, usedUsd: aiQuotaSample.usedUsd })
    .from(aiQuotaSample)
    .where(and(eq(aiQuotaSample.organizationId, organizationId), gte(aiQuotaSample.hour, new Date(now.getTime() - FORECAST_WINDOW_DAYS * 24 * HOUR_MS - HOUR_MS))))
    .orderBy(asc(aiQuotaSample.hour));
  return rows.map((r) => ({ at: r.hour.getTime(), usedUsd: r.usedUsd }));
}

/**
 * An earlier month's last sample (the included tokens used by its end and what it had then) and the
 * last one before it began (`before`, used by plans whose tokens do not reset). Null when the
 * month's samples are past their 62 days.
 */
export async function monthQuotaUse(organizationId: string, start: Date, end: Date): Promise<{ usedUsd: number; availableUsd: number; before: number | null } | null> {
  const last = (from: Date | null, to: Date) =>
    db
      .select({ usedUsd: aiQuotaSample.usedUsd, availableUsd: aiQuotaSample.availableUsd })
      .from(aiQuotaSample)
      .where(and(eq(aiQuotaSample.organizationId, organizationId), ...(from ? [gte(aiQuotaSample.hour, from)] : []), lt(aiQuotaSample.hour, to)))
      .orderBy(desc(aiQuotaSample.hour))
      .limit(1)
      .then((r) => r[0] ?? null);
  const [row, before] = await Promise.all([last(start, end), last(null, start)]);
  return row ? { ...row, before: before?.usedUsd ?? null } : null;
}

export const RUN_RETENTION_DAYS = 35;

/** The nightly prune step: samples past 62 days, runs past 35, usage rows past 13 months. */
export async function pruneAiUsage(now = new Date()): Promise<{ samples: number; runs: number; usage: number }> {
  const sampleCutoff = new Date(now.getTime() - SAMPLE_RETENTION_DAYS * 24 * HOUR_MS);
  const usageCutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - USAGE_RETENTION_MONTHS, now.getUTCDate()));
  const samples = await db.delete(aiQuotaSample).where(lt(aiQuotaSample.hour, sampleCutoff));
  const usage = await db.execute(
    sql`delete from ${llmUsageHourly} where ctid in (select ctid from ${llmUsageHourly} where ${lt(llmUsageHourly.hour, usageCutoff)} limit 50000)`,
  );
  const runs = await db.delete(llmRunUsage).where(lt(llmRunUsage.at, new Date(now.getTime() - RUN_RETENTION_DAYS * 24 * HOUR_MS)));
  return { samples: samples.rowCount ?? 0, runs: runs.rowCount ?? 0, usage: usage.rowCount ?? 0 };
}
