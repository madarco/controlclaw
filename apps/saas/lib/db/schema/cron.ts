import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * One row per Vercel Cron job that is running (`app/(cron)/lib/lease.server.ts`, docs/ops/cron.md).
 *
 * Vercel can start a second run of a job while the first is still going (a run longer than the
 * interval, or the same tick delivered twice). The run that holds the row does the work; the other
 * returns at once. `expiresAt` is a little past the route's `maxDuration`, so a run that Vercel
 * killed frees the job by itself.
 */
export const cronLease = pgTable("cron_lease", {
  job: text("job").primaryKey(),
  owner: text("owner").notNull(),
  acquiredAt: timestamp("acquired_at").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
});
