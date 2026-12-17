import "server-only";
import { z } from "zod";
import { db, cuid } from "@/lib/db";
import { brainStat } from "@/lib/db/schema/brain";
import type { ActivitySink } from "@/app/(vm)/lib/activity-sinks";
import { allowedTypeCounts } from "./brain-stats";

/**
 * `brain_stats` records from the brain box (`rust/bins/vm-agent/src/gbrain/stats.rs`): the brain's
 * page count, pages per GBrain type and its disk, every 15 minutes. Into `brain_stat`, one row per
 * reading, `ON CONFLICT DO NOTHING` on (box, ts) because the box resends a batch that failed.
 * Docs: docs/plans/brain-overview-charts.md.
 */

/** A reading this far ahead of the console's clock is a box with a wrong clock: dropped. */
const FUTURE_SKEW_MS = 5 * 60_000;
/** Older than the year the rows are kept for: dropped, the nightly job would delete it anyway. */
const OLDEST_MS = 366 * 24 * 60 * 60_000;

/** `integer` columns hold page and chunk counts; bytes are `bigint`. */
const count = z.number().int().nonnegative().max(2_147_483_647);
const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const brainStatsRecordSchema = z
  .object({
    source: z.literal("brain_stats"),
    /** Unix seconds on the box. */
    ts: z.number().finite(),
    page_count: count,
    chunk_count: count.default(0),
    // Same caps as the box: at most 30 types, names of at most 40 characters.
    pages_by_type: z
      .record(z.string().min(1).max(40), count)
      .refine((r) => Object.keys(r).length <= 30, { message: "too many types" })
      .default({}),
    disk_used_bytes: bytes.nullish(),
    disk_free_bytes: bytes.nullish(),
  })
  .strip();
export type BrainStatsRecord = z.infer<typeof brainStatsRecordSchema>;

// A type-only import of the registry, so this file never loads it: the registry imports this one.
export const brainStatsSink: ActivitySink<BrainStatsRecord> = {
  source: "brain_stats",
  schema: brainStatsRecordSchema,
  roles: ["gbrain"],
  async write(records, ctx) {
    const rows = records
      .map((r) => ({ r, ms: Math.floor(r.ts) * 1000 }))
      .filter(({ ms }) => ms <= ctx.now + FUTURE_SKEW_MS && ms >= ctx.now - OLDEST_MS)
      .map(({ r, ms }) => ({
        id: cuid(),
        organizationId: ctx.organizationId,
        boxId: ctx.vmId,
        ts: new Date(ms),
        pageCount: r.page_count,
        chunkCount: r.chunk_count,
        // The box sends only GBrain's base types by name; anything else is folded here too.
        byType: allowedTypeCounts(r.pages_by_type),
        diskUsedBytes: r.disk_used_bytes ?? null,
        diskFreeBytes: r.disk_free_bytes ?? null,
      }));
    if (rows.length === 0) return 0;
    const inserted = await db.insert(brainStat).values(rows).onConflictDoNothing({ target: [brainStat.boxId, brainStat.ts] }).returning({ id: brainStat.id });
    return inserted.length;
  },
};
