/**
 * The nightly upkeep of a PGlite database (`DB_DRIVER=pglite`): `VACUUM (ANALYZE)` and a backup.
 *
 * Scheduled jobs for the local scheduler only (`lib/jobs-local/start.server.ts`). They are not in
 * `app/(cron)/lib/jobs.ts`: the cloud runs Postgres, which has autovacuum and its own backups, and has
 * no route or Vercel Cron entry for them. With any other driver the list is empty.
 *
 * - PGlite runs Postgres in single-user mode with no background workers, so autovacuum never runs
 *   (docs/plans/oss-fleet-pglite-findings.md, question 7). Dead rows pile up until a `VACUUM`.
 * - The backup is a copy of the folder, packed with `tar` (`pglite-backup.ts`). Every query in the
 *   console waits while the files are copied, and only then.
 *
 * Neither wait can be cut short from inside: PGlite ignores `statement_timeout` (it has no signals;
 * a 2 s `pg_sleep` under a 200 ms limit ran to the end). So the VACUUM goes one table at a time, and
 * the copy, which runs in `cp`, is killed past `PGLITE_BACKUP_COPY_TIMEOUT_MS`.
 *
 * Both run after the nightly prunes (03:00 to 04:25 UTC), so they vacuum and copy less. The times
 * can be changed with `PGLITE_VACUUM_SCHEDULE` and `PGLITE_BACKUP_SCHEDULE` (five-field cron, UTC).
 */
import { realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { sql } from "drizzle-orm";
import type { CronJob } from "@/app/(cron)/lib/jobs";
import {
  type Env,
  backupName,
  backupsDir,
  backupsDirProblem,
  backupsEnabled,
  backupsToKeep,
  checkCopy,
  copyFolder,
  copyTimeoutMs,
  CopyTooSlowError,
  folderStats,
  formatBytes,
  listBackups,
  packBackup,
  pruneBackups,
  runningStatus,
  spaceProblem,
  stagingPath,
  takeRunLock,
  writeBackupStatus,
} from "./pglite-backup";
import type { PglitePool } from "./pglite";

export const PGLITE_VACUUM_JOB = "pglite-vacuum";
export const PGLITE_BACKUP_JOB = "pglite-backup";
export const DEFAULT_BACKUP_SCHEDULE = "50 4 * * *";

/** Dead rows in every user table, from the statistics `VACUUM` resets. */
async function deadRows(): Promise<number> {
  const { db } = await import("@/lib/db");
  // Counts reach the statistics at most once a second; this makes the pending ones land at the end
  // of this statement, so the next one reads them.
  await db.execute(sql`select pg_stat_force_next_flush()`);
  const rows = await db.execute<{ n: string | number | null }>(sql`select sum(n_dead_tup) as n from pg_stat_user_tables`);
  return Number(rows.rows[0]?.n ?? 0);
}

/**
 * `VACUUM (ANALYZE)` one table at a time, so requests wait for one table rather than the whole
 * database: they run between the tables. The longest single wait is logged. Then the system
 * catalogs, which are small.
 */
export async function vacuumPglite(): Promise<{ ms: number; longestMs: number; longestTable: string; tables: number; deadRowsBefore: number; deadRowsAfter: number }> {
  const { db } = await import("@/lib/db");
  const deadRowsBefore = await deadRows();
  const tables = await db.execute<{ name: string }>(
    sql`select format('%I.%I', schemaname, relname) as name from pg_stat_user_tables order by n_dead_tup desc, relname`,
  );
  const started = performance.now();
  let longestMs = 0;
  let longestTable = "";
  for (const { name } of tables.rows) {
    const t = performance.now();
    // The name comes from the catalog, quoted by `format('%I')`.
    await db.execute(sql.raw(`VACUUM (ANALYZE) ${name}`));
    const took = performance.now() - t;
    if (took > longestMs) [longestMs, longestTable] = [took, name];
  }
  const t = performance.now();
  await db.execute(sql`VACUUM pg_catalog.pg_attribute, pg_catalog.pg_class, pg_catalog.pg_type, pg_catalog.pg_depend, pg_catalog.pg_statistic`);
  if (performance.now() - t > longestMs) [longestMs, longestTable] = [performance.now() - t, "the system catalogs"];
  const ms = Math.round(performance.now() - started);
  const deadRowsAfter = await deadRows();
  longestMs = Math.round(longestMs);
  console.info(
    `[pglite] VACUUM (ANALYZE) of ${tables.rows.length} tables in ${ms} ms, the longest wait ${longestMs} ms (${longestTable}); ` +
      `dead rows ${deadRowsBefore} before, ${deadRowsAfter} after`,
  );
  return { ms, longestMs, longestTable, tables: tables.rows.length, deadRowsBefore, deadRowsAfter };
}

/** Set while a backup runs in this process: a late run of the scheduler does not start a second. */
let backupRunning = false;

/**
 * Writes a backup, removes the ones past `PGLITE_BACKUP_KEEP` once the new one is checked, and
 * records the run in `last-backup.json`, failed or not. A failure is thrown, so the scheduler logs
 * `[cron] pglite-backup: failed` as well, and the problems sweep opens a Problem.
 *
 * 1. The settings and the run lock: nothing is written for a refused backups folder, and a run
 *    still going (in this process or another) is never cleaned up after.
 * 2. `CHECKPOINT`, so a restore has little WAL to replay.
 * 3. Free space for the copy and the archive, or the run is refused: a full database volume stops
 *    PGlite.
 * 4. The copy, inside a PGlite transaction, which holds PGlite's lock: no other query runs while the
 *    files are copied, so the copy is the folder as a crash at that instant would leave it, and
 *    Postgres recovers from that. Checked against the folder before the lock is let go.
 * 5. `tar`, outside the lock, in another process; the archive is listed in full before it is named.
 */
export async function backupPglite(now = new Date()): Promise<{ file: string; bytes: number; ms: number; pausedMs: number; removed: string[] }> {
  const dir = backupsDir();
  // Refused before anything is written, so nothing lands in a folder that may be the database's own.
  const problem = backupsDirProblem();
  if (problem) throw new Error(`The PGlite backup did not run: ${problem}`);
  if (backupRunning) throw new Error("The PGlite backup did not run: a backup is still running in this process");
  backupRunning = true;
  const started = performance.now();
  let release: (() => void) | undefined;
  let staging: string | undefined;
  try {
    release = takeRunLock(dir);
    await writeBackupStatus(dir, runningStatus(now));
    // A data folder that is a link (a Docker volume) is copied as the folder it points at.
    const dataDir = realpathSync(process.env.PGLITE_DIR!.trim());
    staging = stagingPath(dataDir);
    // What a run killed half way left behind: room for this one. The run lock says none is live.
    // Removed without blocking: a folder the size of the database would stall every request.
    await rm(staging, { recursive: true, force: true });
    pruneBackups(dir, Number.MAX_SAFE_INTEGER);

    const { db, pool } = await import("@/lib/db");
    await db.execute(sql`CHECKPOINT`);
    const lastArchive = listBackups(dir)[0]?.bytes ?? null;
    const space = spaceProblem({ dataBytes: folderStats(dataDir).bytes, staging, backups: dir, lastArchiveBytes: lastArchive });
    if (space) throw new Error(space);

    const limit = copyTimeoutMs();
    let pausedMs = 0;
    const to = staging;
    const copied = await (pool as unknown as PglitePool).client.withClient((c) =>
      c.transaction(async () => {
        const t = performance.now();
        try {
          await copyFolder(dataDir, to, limit);
          return checkCopy(dataDir, to);
        } finally {
          pausedMs = Math.round(performance.now() - t);
        }
      }),
    );
    const file = await packBackup(dir, backupName(now), staging, copied);
    const bytes = statSync(file).size;
    const removed = pruneBackups(dir, backupsToKeep());
    const ms = Math.round(performance.now() - started);
    await writeBackupStatus(dir, { at: now.toISOString(), ok: true, ms, pausedMs, file, bytes });
    console.info(
      `[pglite] backup ${file}: ${formatBytes(bytes)} of ${formatBytes(copied.bytes)} in ${ms} ms, ` +
        `queries paused ${pausedMs} ms for the copy${removed.length ? `; removed ${removed.join(", ")}` : ""}`,
    );
    return { file, bytes, ms, pausedMs, removed };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    if (error instanceof CopyTooSlowError) {
      message +=
        `: requests would have waited longer. The database is too big to back up this way at this disk's speed. ` +
        `Raise PGLITE_BACKUP_COPY_TIMEOUT_MS (requests wait that long, and a box's request expires after 30 s), ` +
        `copy the folder with the console stopped, or move to Postgres (apps/saas/docs/pglite-move-to-postgres.md)`;
    }
    // A refused run lock is another live run: its status stays as it is.
    if (release) {
      try {
        await writeBackupStatus(dir, { at: now.toISOString(), ok: false, ms: Math.round(performance.now() - started), error: message.split("\n")[0] });
      } catch (statusError) {
        console.error("[pglite] could not record the failed backup in last-backup.json", statusError);
      }
    }
    throw new Error(`The PGlite backup failed: ${message}`, { cause: error });
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch((error) => console.error(`[pglite] could not remove ${staging}`, error));
    release?.();
    backupRunning = false;
  }
}

/**
 * The two jobs when the console runs on PGlite, otherwise none. An in-memory database (`memory://`)
 * gets the VACUUM and no backup.
 */
export function pgliteCronJobs(env: Env = process.env): Record<string, CronJob> {
  if (env.DB_DRIVER !== "pglite") return {};
  const jobs: Record<string, CronJob> = {
    [PGLITE_VACUUM_JOB]: {
      schedule: env.PGLITE_VACUUM_SCHEDULE?.trim() || "40 4 * * *",
      maxDuration: 1800,
      title: "PGlite: VACUUM (ANALYZE), since PGlite has no autovacuum",
      run: () => vacuumPglite(),
    },
  };
  if (backupsEnabled(env)) {
    jobs[PGLITE_BACKUP_JOB] = {
      schedule: backupSchedule(env),
      maxDuration: 1800,
      title: "PGlite: back up the database folder, keep the last PGLITE_BACKUP_KEEP",
      run: () => backupPglite(),
    };
  }
  return jobs;
}

export function backupSchedule(env: Env = process.env): string {
  return env.PGLITE_BACKUP_SCHEDULE?.trim() || DEFAULT_BACKUP_SCHEDULE;
}
