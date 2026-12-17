/**
 * The nightly PGlite upkeep against the real database folder (`run-tests.mjs db --pglite`): VACUUM
 * clears dead rows, a backup is a gzipped copy of the folder that opens in a new PGlite with the rows
 * written just before it, a backup taken while another request writes holds only whole
 * transactions, only the last `PGLITE_BACKUP_KEEP` are kept, a failed run is recorded and leaves
 * nothing behind, and a second run at once is refused. On Postgres there is nothing to test: the
 * jobs do not exist there.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";

async function main() {
  if (process.env.DB_DRIVER !== "pglite") {
    console.log("pglite-maintenance: skipped (not on PGlite)");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "pglite-maint-"));
  process.env.PGLITE_BACKUP_DIR = join(root, "backups");
  process.env.PGLITE_BACKUP_KEEP = "2";
  const { db, pool } = await import("@/lib/db");
  const { backupPglite, vacuumPglite } = await import("./pglite.cron");
  const { listBackups, readBackupStatus, unpackBackup } = await import("./pglite-backup");
  const { PGlite } = await import("@electric-sql/pglite");
  try {
    // Dead rows from an update, cleared by the VACUUM.
    await db.execute(sql`create table if not exists pglite_maint_probe (id int primary key, v text)`);
    await db.execute(sql`delete from pglite_maint_probe`);
    await db.execute(sql`insert into pglite_maint_probe select g, 'a' from generate_series(1, 2000) g`);
    await db.execute(sql`update pglite_maint_probe set v = 'b'`);
    const v = await vacuumPglite();
    assert.ok(v.deadRowsBefore >= 2000, `dead rows before: ${v.deadRowsBefore}`);
    assert.equal(v.deadRowsAfter, 0);
    assert.ok(v.tables > 100, `tables vacuumed: ${v.tables}`);

    // Three backups, two kept; the newest holds the row written just before it.
    await backupPglite(new Date("2026-11-01T04:50:00Z"));
    await backupPglite(new Date("2026-11-02T04:50:00Z"));
    await db.execute(sql`insert into pglite_maint_probe values (999999, 'just before the backup')`);
    const last = await backupPglite(new Date("2026-11-03T04:50:00Z"));
    assert.deepEqual(
      listBackups(process.env.PGLITE_BACKUP_DIR).map((b) => b.name),
      ["controlclaw-db-2026-11-03T04-50-00Z.tar.gz", "controlclaw-db-2026-11-02T04-50-00Z.tar.gz"],
    );
    assert.equal(readBackupStatus(process.env.PGLITE_BACKUP_DIR)?.ok, true);
    assert.equal(readBackupStatus(process.env.PGLITE_BACKUP_DIR)?.bytes, last.bytes);

    // The backup opens, as `pnpm db:restore` opens it, with the rows in it.
    const into = join(root, "restored");
    mkdirSync(into);
    await unpackBackup(last.file, into);
    const restored = await PGlite.create(into);
    const probe = await restored.query<{ v: string }>("select v from pglite_maint_probe where id = 999999");
    assert.equal(probe.rows[0]?.v, "just before the backup");
    const count = await restored.query<{ n: number }>("select count(*)::int as n from pglite_maint_probe");
    assert.equal(count.rows[0].n, 2001);
    await restored.close();

    // A backup taken while another request keeps writing: the writes wait for the copy, and the
    // copy holds whole transactions only (each adds a row and counts it in one transaction).
    await db.execute(sql`drop table if exists pglite_maint_writes, pglite_maint_count`);
    await db.execute(sql`create table pglite_maint_writes (seq int primary key)`);
    await db.execute(sql`create table pglite_maint_count (n int not null)`);
    await db.execute(sql`insert into pglite_maint_count values (0)`);
    let seq = 0;
    let writing = true;
    const committed: number[] = [];
    const writer = (async () => {
      while (writing) {
        const n = ++seq;
        await db.transaction(async (tx) => {
          await tx.execute(sql`insert into pglite_maint_writes values (${n})`);
          await tx.execute(sql`update pglite_maint_count set n = n + 1`);
        });
        committed.push(n);
        // A request at a time, as traffic comes. A loop with no pause at all keeps PGlite's lock to
        // itself and nothing else, the copy included, gets a turn (findings, question 7).
        await new Promise((r) => setTimeout(r, 2));
      }
    })();
    await new Promise((r) => setTimeout(r, 300));
    const before = committed.length;
    const during = await backupPglite(new Date("2026-11-03T05:00:00Z"));
    writing = false;
    await writer;
    assert.ok(before > 10 && committed.length > before, `writes went on around the backup: ${before}, then ${committed.length}`);
    const into2 = join(root, "restored-during");
    mkdirSync(into2);
    await unpackBackup(during.file, into2);
    const copy = await PGlite.create(into2);
    const rows = (await copy.query<{ seq: number }>("select seq from pglite_maint_writes order by seq")).rows.map((r) => r.seq);
    const counted = (await copy.query<{ n: number }>("select n from pglite_maint_count")).rows[0].n;
    await copy.close();
    assert.equal(counted, rows.length, "every row in the copy is counted: no transaction half in it");
    assert.ok(rows.length >= before, `the copy has the ${before} writes committed before it began (${rows.length})`);
    assert.deepEqual(rows, Array.from({ length: rows.length }, (_, i) => i + 1), "and no gap");
    await db.execute(sql`drop table pglite_maint_writes, pglite_maint_count`);

    // Two runs at once: the second is refused and leaves the first's files alone.
    const [first, second] = await Promise.allSettled([backupPglite(new Date("2026-11-03T06:00:00Z")), backupPglite(new Date("2026-11-03T06:00:01Z"))]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.status, "rejected");
    assert.match(String((second as PromiseRejectedResult).reason), /still running/);
    assert.equal(readBackupStatus(process.env.PGLITE_BACKUP_DIR)?.ok, true, "the refused run did not overwrite the status");

    // A run that fails is recorded, and the backups already there stay. A folder where the file
    // should go makes the rename fail after the dump.
    const dir = process.env.PGLITE_BACKUP_DIR;
    const blocked = join(dir, "controlclaw-db-2026-11-04T04-50-00Z.tar.gz");
    mkdirSync(blocked);
    await assert.rejects(() => backupPglite(new Date("2026-11-04T04:50:00Z")), /The PGlite backup failed/);
    const status = readBackupStatus(dir);
    assert.equal(status?.ok, false);
    assert.equal(status?.at, "2026-11-04T04:50:00.000Z");
    assert.ok(status?.error);
    rmSync(blocked, { recursive: true });
    assert.equal(listBackups(dir).length, 2);
    assert.ok(!readdirSync(dir).some((n) => n.endsWith(".partial") || n.endsWith(".staging") || n.endsWith(".lock")), "the failed run left nothing behind");
    assert.ok(!existsSync(`${realpathSync(process.env.PGLITE_DIR ?? "")}.backup-staging`), "nor a copy beside the database");

    // A backups folder inside the database folder is refused before anything is written there.
    const inside = join(process.env.PGLITE_DIR ?? "", "backups-inside");
    process.env.PGLITE_BACKUP_DIR = inside;
    await assert.rejects(() => backupPglite(new Date("2026-11-05T04:50:00Z")), /did not run: the backups folder .* is inside the database folder/);
    assert.ok(!existsSync(inside), "nothing was created inside the database folder");
    process.env.PGLITE_BACKUP_DIR = dir;

    await db.execute(sql`drop table pglite_maint_probe`);
    console.log("pglite-maintenance: ok");
  } finally {
    await pool.end();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
