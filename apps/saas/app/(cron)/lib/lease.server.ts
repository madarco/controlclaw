import "server-only";
import { and, eq, lte } from "drizzle-orm";
import { db } from "@/lib/db";
import { cronLease } from "@/lib/db/schema/cron";

/**
 * One run of a Vercel Cron job at a time (docs/ops/cron.md).
 *
 * A row in `cron_lease` per job, taken with one `insert … on conflict do update … where expired`:
 * of two runs that arrive together, Postgres lets one insert or take over the row and the other
 * gets nothing back. A table rather than a Postgres advisory lock: the app reaches Neon through its
 * pooler, where a session lock can be taken on one connection and released on another, and a
 * transaction lock (`pg_advisory_xact_lock`, used elsewhere for short critical sections) would hold
 * a transaction and a pooled connection open for the whole sweep, which can run for minutes and
 * call the provider and the boxes.
 *
 * The lease is released when the run ends. If Vercel kills a run at its `maxDuration`, the lease
 * runs out `LEASE_MARGIN_S` later and the next tick takes it.
 */
export const LEASE_MARGIN_S = 30;

export async function acquireCronLease(job: string, owner: string, ttlMs: number, now = new Date()): Promise<boolean> {
  const expiresAt = new Date(now.getTime() + ttlMs);
  const rows = await db
    .insert(cronLease)
    .values({ job, owner, acquiredAt: now, expiresAt })
    .onConflictDoUpdate({
      target: cronLease.job,
      set: { owner, acquiredAt: now, expiresAt },
      setWhere: lte(cronLease.expiresAt, now),
    })
    .returning({ job: cronLease.job });
  return rows.length > 0;
}

export async function releaseCronLease(job: string, owner: string): Promise<void> {
  await db.delete(cronLease).where(and(eq(cronLease.job, job), eq(cronLease.owner, owner)));
}
