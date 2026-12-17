/**
 * PGlite backups on disk, no database: names that sort by time, a write that never leaves a damaged
 * file under a real name, keeping the last N, clearing what a killed run left, the copy of a data
 * folder that is a link, the copy and archive checks, the run lock, free space, the refused backups
 * folder, the status line, Settings' view and the Problem.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backupName,
  backupProblem,
  backupsDir,
  backupsDirProblem,
  backupsEnabled,
  backupStatusView,
  backupsToKeep,
  backupSummary,
  checkCopy,
  copyFolder,
  copyTimeoutMs,
  describeBackups,
  ensureBackupsDir,
  failureReason,
  finishDurably,
  folderStats,
  lastRunProblem,
  listBackups,
  packBackup,
  pruneBackups,
  readBackupStatus,
  runningStatus,
  spaceProblem,
  stagingPath,
  takeRunLock,
  unpackBackup,
  writeBackupStatus,
} from "./pglite-backup";
import { PGLITE_BACKUP_JOB, PGLITE_VACUUM_JOB, pgliteCronJobs } from "./pglite.cron";
import { problemScope, problemText } from "@/app/(problems)/lib/problem-rules";

const DAY = 24 * 60 * 60_000;

async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pglite-backup-test-")));
  try {
    // Names: UTC, no colons, sort by time.
    assert.equal(backupName(new Date("2026-12-02T04:50:07.123Z")), "controlclaw-db-2026-12-02T04-50-07Z.tar.gz");
    assert.ok(backupName(new Date("2026-12-02T09:00:00Z")) < backupName(new Date("2026-12-10T01:00:00Z")));

    // The folders: backups beside PGLITE_DIR, the copy beside the real data folder.
    assert.equal(backupsDir({ PGLITE_DIR: "/var/lib/cc/db/" }), "/var/lib/cc/db-backups");
    assert.equal(backupsDir({ PGLITE_DIR: "/var/lib/cc/db", PGLITE_BACKUP_DIR: "/mnt/b" }), "/mnt/b");
    assert.throws(() => backupsDir({}));

    // Settings with defaults; a bad value falls back.
    assert.equal(backupsToKeep({}), 7);
    assert.equal(backupsToKeep({ PGLITE_BACKUP_KEEP: "3" }), 3);
    assert.equal(backupsToKeep({ PGLITE_BACKUP_KEEP: "0" }), 7);
    assert.equal(copyTimeoutMs({}), 20_000);
    assert.equal(copyTimeoutMs({ PGLITE_BACKUP_COPY_TIMEOUT_MS: "45000" }), 45_000);
    assert.equal(copyTimeoutMs({ PGLITE_BACKUP_COPY_TIMEOUT_MS: "5" }), 20_000);

    const data = join(root, "data", "db");
    mkdirSync(data, { recursive: true });
    const env = { DB_DRIVER: "pglite", PGLITE_DIR: data, JOBS_RUNNER: "local" };

    // The copy: beside the real folder when its parent is writable, else in the backups folder,
    // or where PGLITE_BACKUP_STAGING_DIR says.
    assert.equal(stagingPath(data, env), `${data}.backup-staging`);
    const ro = join(root, "ro");
    mkdirSync(join(ro, "mount"), { recursive: true });
    chmodSync(ro, 0o555);
    const roEnv = { PGLITE_DIR: join(ro, "mount"), PGLITE_BACKUP_DIR: join(root, "bk") };
    if (process.getuid?.() !== 0) assert.equal(stagingPath(join(ro, "mount"), roEnv), join(root, "bk", "controlclaw-db-copy.staging"), "a mount point's parent is not writable");
    chmodSync(ro, 0o755);
    assert.equal(stagingPath(data, { ...env, PGLITE_BACKUP_STAGING_DIR: join(root, "scratch") }), join(root, "scratch", "controlclaw-db-copy.staging"));

    // The scheduler that runs backups must be on, or Settings and the Problem say so.
    const noRunner = { DB_DRIVER: "pglite", PGLITE_DIR: data };
    assert.match(describeBackups(backupSummary(noRunner)), /backups do not run: JOBS_RUNNER is not local/);
    assert.equal(backupProblem(backupSummary(noRunner))?.reason, "settings");
    assert.equal(backupStatusView("x", noRunner).problem, "Backups do not run: the console's scheduled jobs do not run (JOBS_RUNNER is not local).");

    // A missing backups folder has no backups and says so.
    const dir = join(root, "data", "db-backups");
    assert.deepEqual(listBackups(dir), []);
    assert.match(describeBackups(backupSummary(env)), /^no backup yet in /);

    // A folder made here is the owner's only; an existing one keeps its mode.
    ensureBackupsDir(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    const shared = join(root, "shared");
    mkdirSync(shared);
    chmodSync(shared, 0o755);
    ensureBackupsDir(shared);
    assert.equal(statSync(shared).mode & 0o777, 0o755, "an existing folder is not locked down");

    // finishDurably: the file is there with its bytes, the owner's only, no .partial left.
    for (let day = 1; day <= 9; day++) {
      await finishDurably(dir, backupName(new Date(`2026-11-0${day}T04:50:00Z`)), (partial) => writeFileSync(partial, new Uint8Array(1000 + day)));
    }
    assert.equal(listBackups(dir).length, 9);
    assert.equal(listBackups(dir)[0].name, "controlclaw-db-2026-11-09T04-50-00Z.tar.gz", "newest first");
    assert.equal(listBackups(dir)[0].bytes, 1009);
    assert.equal(statSync(listBackups(dir)[0].path).mode & 0o777, 0o600);
    await assert.rejects(
      () =>
        finishDurably(dir, "controlclaw-db-x.tar.gz", (partial) => {
          writeFileSync(partial, "half");
          throw new Error("disk full");
        }),
      /disk full/,
    );
    assert.ok(!readdirSync(dir).some((n) => n.startsWith("controlclaw-db-x")));

    // A killed run's leftovers go, then the oldest past `keep`; other files stay; never down to none.
    writeFileSync(join(dir, "controlclaw-db-2026-11-10T04-50-00Z.tar.gz.partial"), "half");
    mkdirSync(join(dir, "controlclaw-db-2026-11-10T04-50-00Z.tar.gz.staging", "base"), { recursive: true });
    writeFileSync(join(dir, "last-backup.json.partial"), "{");
    writeFileSync(join(dir, "notes.txt"), "not ours");
    assert.deepEqual(pruneBackups(dir, 7).sort(), [
      "controlclaw-db-2026-11-01T04-50-00Z.tar.gz",
      "controlclaw-db-2026-11-02T04-50-00Z.tar.gz",
      "controlclaw-db-2026-11-10T04-50-00Z.tar.gz.partial",
      "controlclaw-db-2026-11-10T04-50-00Z.tar.gz.staging",
      "last-backup.json.partial",
    ]);
    assert.ok(existsSync(join(dir, "notes.txt")));
    assert.throws(() => pruneBackups(dir, 0), /at least one backup/);
    assert.equal(listBackups(dir).length, 7);

    // The status line: the log gets the error, pages a plain reason.
    const newest = listBackups(dir)[0];
    utimesSync(newest.path, new Date("2026-11-09T04:50:02Z"), new Date("2026-11-09T04:50:02Z"));
    await writeBackupStatus(dir, { at: "2026-11-09T04:50:00.000Z", ok: true, ms: 900, file: newest.path, bytes: 1009 });
    const at = new Date("2026-11-09T12:00:00Z");
    assert.equal(describeBackups(backupSummary(env), at), `last backup 2026-11-09T04:50:02.000Z, 1 kB, 7 kept in ${dir}`);
    assert.equal(backupProblem(backupSummary(env), at), null);
    const failedRun = { at: "2026-11-10T04:50:00.000Z", ok: false, error: "Command failed: tar -czf /var/lib/x.partial: No space left on device" };
    await writeBackupStatus(dir, failedRun);
    assert.match(describeBackups(backupSummary(env), at), /; the last backup failed at 2026-11-10T04:50:00.000Z: Command failed: tar -czf \/var\/lib\/x.partial/);
    assert.equal(lastRunProblem(failedRun, (t) => t), "the last backup failed at 2026-11-10T04:50:00.000Z: the disk is full");
    assert.deepEqual(backupProblem(backupSummary(env), at), { severity: "err", reason: "failed", why: "the disk is full" });
    assert.equal(failureReason("cp: cannot create directory: Permission denied"), "the console may not write to the backups folder");
    assert.equal(failureReason("the copy of the database folder took more than 20 s and was stopped"), "the database is too big to copy in the time allowed");
    assert.equal(failureReason("something odd at /secret/path"), "the console's log says why");
    // Settings' view: plain data, a plain problem, never the error.
    const view = backupStatusView("50 4 * * *", env, at);
    assert.equal(view.latestAt, "2026-11-09T04:50:02.000Z");
    assert.equal(view.problem, "The last backup failed at 2026-11-10 04:50 UTC: the disk is full.");
    assert.ok(!JSON.stringify(view).includes("tar -czf"));

    // A run going on in this process is not a problem; one whose process is gone is.
    await writeBackupStatus(dir, runningStatus(at));
    assert.equal(backupProblem(backupSummary(env), at), null);
    assert.equal(backupStatusView("x", env, at).running, true);
    await writeBackupStatus(dir, { at: at.toISOString(), ok: false, running: true, pid: process.pid, boot: "an earlier start" });
    assert.deepEqual(backupProblem(backupSummary(env), at), { severity: "err", reason: "unfinished", why: "the console stopped during it" });
    assert.match(describeBackups(backupSummary(env), at), /did not finish; the console stopped during it/);

    // An old newest backup is a warning after two days.
    await writeBackupStatus(dir, { at: "2026-11-09T04:50:00.000Z", ok: true });
    assert.deepEqual(backupProblem(backupSummary(env), new Date(Date.parse("2026-11-09T04:50:02Z") + 3 * DAY)), {
      severity: "warn",
      reason: "old",
      why: "the newest is 3 days old",
    });

    // The Problem as people read it.
    const text = (reason: string, why = "") => problemText({ kind: "db_backup_failed", vmId: null, target: "database", reason, severity: "err", detail: { why } });
    assert.equal(text("failed", "the disk is full").text, "The last backup of the console’s database failed: the disk is full.");
    assert.equal(text("failed").fix?.href, "/settings/organization#database-backup");
    assert.match(text("old", "the newest is 3 days old").text, /not been backed up for over two days: the newest is 3 days old/);
    assert.match(text("unfinished").text, /did not finish/);
    assert.equal(problemScope("db_backup_failed", null, []), "The console’s own database.");

    // The run lock: a second run is refused while the first holds it; a dead holder's lock is taken
    // over, also one with this pid from an earlier start (a container's pid 1).
    const release = takeRunLock(dir);
    assert.throws(() => takeRunLock(dir), new RegExp(`still running in process ${process.pid}`));
    release();
    takeRunLock(dir)();
    writeFileSync(join(dir, ".backup-run.lock"), `${process.pid} an-earlier-start x`);
    takeRunLock(dir)();
    writeFileSync(join(dir, ".backup-run.lock"), "2147483646 gone x");
    takeRunLock(dir)();
    // A live holder's lock older than two hours: its pid may be another process after a restart.
    writeFileSync(join(dir, ".backup-run.lock"), `${process.ppid} someone x`);
    assert.throws(() => takeRunLock(dir), /still running/);
    utimesSync(join(dir, ".backup-run.lock"), new Date(Date.now() - 3 * 60 * 60_000), new Date(Date.now() - 3 * 60 * 60_000));
    takeRunLock(dir)();

    // Free space, with the volumes' free bytes given.
    const GB = 1e9;
    const sp = (free: number, sameVolume = true) =>
      spaceProblem({ dataBytes: 2 * GB, staging: "/a", backups: "/b", lastArchiveBytes: 0.2 * GB, free: () => free, sameVolume });
    assert.equal(sp(3 * GB), null);
    assert.match(sp(2 * GB) ?? "", /not enough free space for a copy of the database: 2.0 GB free beside the database folder/);
    assert.equal(sp(2.3 * GB, false), null, "the archive goes to another volume");
    assert.match(
      spaceProblem({ dataBytes: GB, staging: "/a", backups: "/b", lastArchiveBytes: GB, sameVolume: false, free: (p) => (p === "/a" ? 10 * GB : 0.5 * GB) }) ?? "",
      /not enough free space in the backups folder/,
    );

    // A data folder that is a link (a Docker volume): `cp -R` copies the link itself, which the
    // check catches; copying its real path gives the folder.
    const volume = join(root, "volume", "db");
    mkdirSync(join(volume, "base", "1"), { recursive: true });
    for (let i = 0; i < 20; i++) writeFileSync(join(volume, "base", "1", `${16384 + i}`), Buffer.alloc(8192, i));
    writeFileSync(join(volume, "PG_VERSION"), "18\n");
    const link = join(root, "linked-db");
    symlinkSync(volume, link);
    const asLink = join(root, "copy-of-link");
    await copyFolder(link, asLink, 10_000);
    assert.throws(() => checkCopy(link, asLink), /is not a folder/);
    const staging = stagingPath(realpathSync(link), env);
    assert.equal(staging, `${volume}.backup-staging`, "the copy is made beside the real folder");
    await copyFolder(realpathSync(link), staging, 10_000);
    const stats = checkCopy(realpathSync(link), staging);
    assert.deepEqual(stats, { files: 21, dirs: 2, links: 0, bytes: 20 * 8192 + 3 });
    writeFileSync(join(staging, "PG_VERSION"), "1");
    assert.throws(() => checkCopy(volume, staging), /does not match the database folder/);
    writeFileSync(join(staging, "PG_VERSION"), "18\n");

    // The archive is listed in full before it gets its name; a short one never does.
    const packed = await packBackup(dir, "controlclaw-db-2026-11-20T04-50-00Z.tar.gz", staging, stats);
    const out = join(root, "unpacked");
    mkdirSync(out);
    await unpackBackup(packed, out);
    assert.deepEqual(folderStats(out), stats);
    await assert.rejects(
      () => packBackup(dir, "controlclaw-db-2026-11-21T04-50-00Z.tar.gz", staging, { ...stats, files: stats.files + 1 }),
      /the archive lists 23 entries, the copy has 24/,
    );
    assert.ok(!readdirSync(dir).some((n) => n.startsWith("controlclaw-db-2026-11-21")));

    // A backups folder inside the database folder is refused, however it is written.
    assert.equal(backupsDirProblem({ PGLITE_DIR: data }), null, "beside it, the default");
    assert.match(backupsDirProblem({ PGLITE_DIR: data, PGLITE_BACKUP_DIR: join(data, "backups") }) ?? "", /inside the database folder/);
    assert.match(backupsDirProblem({ PGLITE_DIR: data, PGLITE_BACKUP_DIR: join(data, "..", "db", "x", "y") }) ?? "", /inside/);
    assert.match(backupsDirProblem({ PGLITE_DIR: link, PGLITE_BACKUP_DIR: join(volume, "b") }) ?? "", /inside/, "through the data folder's link");
    assert.match(backupsDirProblem({ PGLITE_DIR: data, PGLITE_BACKUP_DIR: `${data}.backup-staging` }) ?? "", /copies the database into and deletes/);
    assert.match(backupsDirProblem({ PGLITE_DIR: data, PGLITE_BACKUP_DIR: join(`${data}.backup-staging`, "keep") }) ?? "", /copies the database into/);
    const cwd = process.cwd();
    process.chdir(join(root, "data"));
    try {
      assert.match(backupsDirProblem({ PGLITE_DIR: data, PGLITE_BACKUP_DIR: "db/backups" }) ?? "", /inside/, "a relative path");
      assert.equal(backupsDirProblem({ PGLITE_DIR: "db", PGLITE_BACKUP_DIR: "db-backups" }), null);
    } finally {
      process.chdir(cwd);
    }
    assert.ok(!existsSync(join(data, "backups")), "nothing is created to find out");
    const refused = { DB_DRIVER: "pglite", PGLITE_DIR: data, PGLITE_BACKUP_DIR: join(data, "backups"), JOBS_RUNNER: "local" };
    assert.match(describeBackups(backupSummary(refused)), /^backups do not run: the backups folder .* is inside the database folder/);
    assert.equal(backupProblem(backupSummary(refused))?.reason, "settings");
    assert.equal(backupStatusView("x", refused).problem, "Backups do not run: the backups folder is inside the database folder.");

    // Backups only for a folder on disk; the jobs only on PGlite, so the cloud's list is unchanged.
    assert.equal(backupsEnabled(env), true);
    assert.equal(backupsEnabled({ DB_DRIVER: "pglite", PGLITE_DIR: "memory://test" }), false);
    assert.equal(backupsEnabled({ PGLITE_DIR: data }), false);
    assert.deepEqual(pgliteCronJobs({}), {});
    assert.deepEqual(pgliteCronJobs({ DB_DRIVER: "postgres" }), {});
    assert.deepEqual(Object.keys(pgliteCronJobs({ DB_DRIVER: "pglite", PGLITE_DIR: "memory://test" })), [PGLITE_VACUUM_JOB]);
    const jobs = pgliteCronJobs(env);
    assert.deepEqual(Object.keys(jobs).sort(), [PGLITE_BACKUP_JOB, PGLITE_VACUUM_JOB]);
    assert.equal(jobs[PGLITE_VACUUM_JOB].schedule, "40 4 * * *");
    assert.equal(jobs[PGLITE_BACKUP_JOB].schedule, "50 4 * * *");
    const fast = pgliteCronJobs({ ...env, PGLITE_BACKUP_SCHEDULE: "*/2 * * * *", PGLITE_VACUUM_SCHEDULE: " * * * * * " });
    assert.equal(fast[PGLITE_BACKUP_JOB].schedule, "*/2 * * * *");
    assert.equal(fast[PGLITE_VACUUM_JOB].schedule, "* * * * *");

    assert.ok(readBackupStatus(dir));
    console.log("pglite-backup: ok");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
