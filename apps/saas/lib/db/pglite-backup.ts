/**
 * Backups of a PGlite folder (`DB_DRIVER=pglite`, apps/saas/docs/pglite-backups.md).
 *
 * The files, with no database code, so the restore script, the start log, Settings and the problems
 * sweep can use them without opening anything. The nightly job that writes them is `pglite.cron.ts`.
 *
 * A backup is `controlclaw-db-<UTC time>.tar.gz` in the backups folder (`PGLITE_BACKUP_DIR`, by
 * default `<PGLITE_DIR>-backups` beside the database folder): a gzipped tar of the database folder,
 * the files at its root.
 *
 * - The folder is copied first, to `<real data folder>.backup-staging` beside it, on the same volume
 *   as the database, so the copy that every request waits for runs at the database disk's speed
 *   whatever the backups folder is on. A data folder that is a link (a Docker volume) is resolved
 *   first: `cp -R` copies a link named on its command line as a link.
 * - The copy is checked against the folder (files, bytes) before it is packed, and the archive is
 *   listed in full (`tar -tzf`, which also reads every byte of the gzip) before it gets its name.
 *   Only then are older backups removed.
 * - The archive is written under a `.partial` name, flushed to disk, renamed, and the backups folder
 *   flushed. A crash or a power cut leaves at worst a staging folder or a `.partial` file, which the
 *   next run removes, and never a damaged backup under a real name. PGlite itself never flushes
 *   (findings, question 7), which is why this does.
 *
 * `cp` and `tar` are the system's. `tar` streams, where PGlite's `dumpDataDir` builds the whole
 * archive in memory (6.4 GB of memory for a 2.8 GB folder) and holds every query for all of it.
 *
 * `last-backup.json` in the backups folder says how the last run went, also when it failed.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The settings read here; `process.env` or a test's own. */
export type Env = Record<string, string | undefined>;

export const BACKUP_PREFIX = "controlclaw-db-";
export const BACKUP_SUFFIX = ".tar.gz";
const PARTIAL_SUFFIX = ".partial";
/** The old layout put the copy in the backups folder; a leftover of it is still removed. */
const OLD_STAGING_SUFFIX = ".staging";
const STATUS_FILE = "last-backup.json";
const RUN_LOCK_FILE = ".backup-run.lock";

/** Days after which the last backup counts as missing: a Problem opens (`backupProblem`). */
export const BACKUP_STALE_MS = 2 * 24 * 60 * 60_000;
/** A run still marked running this long after it started died with its console. */
const RUN_DEAD_MS = 2 * 60 * 60_000;

/** The backups folder: `PGLITE_BACKUP_DIR`, or `<PGLITE_DIR>-backups`. */
export function backupsDir(env: Env = process.env): string {
  const own = env.PGLITE_BACKUP_DIR?.trim();
  if (own) return own;
  const data = env.PGLITE_DIR?.trim();
  if (!data) throw new Error("PGLITE_DIR is not set, so there is no backups folder");
  return `${data.replace(/\/+$/, "")}-backups`;
}

/**
 * Whether this console backs up its folder: on PGlite, with a folder on disk. An in-memory database
 * (`memory://`, tests) has nothing to copy.
 */
export function backupsEnabled(env: Env = process.env): boolean {
  const data = env.PGLITE_DIR?.trim();
  return env.DB_DRIVER === "pglite" && !!data && !data.startsWith("memory://");
}

/** `realpath` of the nearest folder of `p` that exists, with the rest of `p` after it. Absolute. */
export function realPathSoFar(p: string): string {
  const rest: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch (error) {
      const parent = dirname(cur);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === cur) throw error;
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

/** The copy beside the real data folder: `<folder>.backup-staging`, on the database's own disk. */
export function besideStagingPath(realDataDir: string): string {
  return `${realDataDir.replace(/\/+$/, "")}.backup-staging`;
}

/**
 * Where the copy of the database folder is made. `PGLITE_BACKUP_STAGING_DIR` when set; otherwise
 * beside the real data folder, on the database's own disk, so the copy runs at that disk's speed;
 * and when the console may not write there (the data folder is a volume's mount point, `/data`,
 * whose parent is the container's root), in the backups folder.
 */
export function stagingPath(realDataDir: string, env: Env = process.env): string {
  const own = env.PGLITE_BACKUP_STAGING_DIR?.trim();
  if (own) return join(realPathSoFar(own), `${BACKUP_PREFIX}copy${OLD_STAGING_SUFFIX}`);
  try {
    accessSync(dirname(realDataDir.replace(/\/+$/, "")), constants.W_OK);
    return besideStagingPath(realDataDir);
  } catch {
    return join(realPathSoFar(backupsDir(env)), `${BACKUP_PREFIX}copy${OLD_STAGING_SUFFIX}`);
  }
}

/** Whether the console's own scheduler runs here; the backup is one of its jobs. */
export function jobsRunLocally(env: Env = process.env): boolean {
  return env.JOBS_RUNNER?.trim().toLowerCase() === "local";
}

/**
 * Why backups do not run with these settings, or null: the scheduler that runs them is off, or the
 * backups folder is refused (`backupsDirProblem`).
 */
export function backupSettingsProblem(env: Env = process.env): string | null {
  if (!jobsRunLocally(env)) return "JOBS_RUNNER is not local, so the console runs no scheduled jobs and makes no backups; set JOBS_RUNNER=local";
  return backupsDirProblem(env);
}

/**
 * Why backups cannot run with these settings, or null. A backups folder inside the database folder
 * would copy into itself until the disk is full, and put files in Postgres's data folder. Both
 * paths are resolved first (relative paths, `..`, links), and nothing is created to find out.
 */
export function backupsDirProblem(env: Env = process.env): string | null {
  const data = env.PGLITE_DIR?.trim();
  if (!data) return "PGLITE_DIR is not set";
  const dir = backupsDir(env);
  const realData = realPathSoFar(data);
  const realDir = realPathSoFar(dir);
  if (realDir === realData || realDir.startsWith(`${realData}${sep}`)) {
    return `the backups folder ${dir} is inside the database folder ${data}; set PGLITE_BACKUP_DIR to a folder beside it`;
  }
  // The copy beside the data folder is deleted at the start and end of every run.
  const beside = besideStagingPath(realData);
  if (realDir === beside || realDir.startsWith(`${beside}${sep}`)) {
    return `the backups folder ${dir} is the folder each backup copies the database into and deletes; set PGLITE_BACKUP_DIR to another folder`;
  }
  return null;
}

/** How many backups to keep: `PGLITE_BACKUP_KEEP`, default 7, at least 1. */
export function backupsToKeep(env: Env = process.env): number {
  const raw = env.PGLITE_BACKUP_KEEP?.trim();
  const n = raw ? Number(raw) : NaN;
  if (Number.isInteger(n) && n >= 1) return n;
  if (raw) console.warn(`[pglite] PGLITE_BACKUP_KEEP=${raw} is not a whole number of 1 or more; keeping 7`);
  return 7;
}

/**
 * How long the copy may make every request wait: `PGLITE_BACKUP_COPY_TIMEOUT_MS`, default 20 s.
 * Under the 30 s a box's signed request stays valid, so a box whose request waited is not refused.
 */
export function copyTimeoutMs(env: Env = process.env): number {
  const raw = env.PGLITE_BACKUP_COPY_TIMEOUT_MS?.trim();
  const n = raw ? Number(raw) : NaN;
  if (Number.isFinite(n) && n >= 1000) return n;
  if (raw) console.warn(`[pglite] PGLITE_BACKUP_COPY_TIMEOUT_MS=${raw} is not a number of milliseconds of 1000 or more; using 20000`);
  return 20_000;
}

/** `2026-12-02T04:50:00.123Z` as `controlclaw-db-2026-12-02T04-50-00Z.tar.gz`: sorts by time, no colons. */
export function backupName(at: Date): string {
  return `${BACKUP_PREFIX}${at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-")}${BACKUP_SUFFIX}`;
}

export type BackupFile = { name: string; path: string; bytes: number; at: Date };

/** The finished backups in `dir`, newest first. A missing folder has none. */
export function listBackups(dir: string): BackupFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith(BACKUP_SUFFIX))
    .sort()
    .reverse()
    .map((name) => {
      const path = join(dir, name);
      const st = statSync(path);
      return { name, path, bytes: st.size, at: st.mtime };
    });
}

/** Files, folders, links and bytes under `dir`, without following links. */
export type FolderStats = { files: number; dirs: number; links: number; bytes: number };

export function folderStats(dir: string): FolderStats {
  const s: FolderStats = { files: 0, dirs: 0, links: 0, bytes: 0 };
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) s.links++;
      else if (st.isDirectory()) {
        s.dirs++;
        walk(p);
      } else {
        s.files++;
        s.bytes += st.size;
      }
    }
  };
  walk(dir);
  return s;
}

/** Bytes free for this user on the volume that holds `p` (or would: its nearest existing folder). */
export function freeBytes(p: string): number {
  let cur = p;
  while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
  const st = statfsSync(cur);
  return Number(st.bavail) * Number(st.bsize);
}

/** Room left after a run, so the database itself can still write while `tar` runs. */
const SPACE_MARGIN_BYTES = 256 * 1024 * 1024;

/**
 * Why there is not enough room for a run, or null. The copy needs the folder's size on the database
 * volume, and the archive needs about the last one's size (or a third of the folder) in the backups
 * folder; both with a margin. A full database volume stops PGlite: its next write fails and the
 * console hangs until there is room again (apps/saas/docs/pglite-backups.md), so a run that would
 * fill it does not start.
 */
export function spaceProblem(opts: {
  dataBytes: number;
  staging: string;
  backups: string;
  lastArchiveBytes: number | null;
  free?: (p: string) => number;
  sameVolume?: boolean;
}): string | null {
  const free = opts.free ?? freeBytes;
  const archive = Math.ceil((opts.lastArchiveBytes ?? opts.dataBytes / 3) * 1.5);
  const sameVolume = opts.sameVolume ?? sameDevice(opts.staging, opts.backups);
  const needData = opts.dataBytes + SPACE_MARGIN_BYTES + (sameVolume ? archive : 0);
  const haveData = free(opts.staging);
  if (haveData < needData) {
    return `not enough free space for a copy of the database: ${formatBytes(haveData)} free beside the database folder, ${formatBytes(needData)} needed`;
  }
  if (!sameVolume) {
    const haveBackups = free(opts.backups);
    if (haveBackups < archive) return `not enough free space in the backups folder: ${formatBytes(haveBackups)} free, about ${formatBytes(archive)} needed`;
  }
  return null;
}

function sameDevice(a: string, b: string): boolean {
  const existing = (p: string) => {
    let cur = p;
    while (!existsSync(cur) && dirname(cur) !== cur) cur = dirname(cur);
    return cur;
  };
  return statSync(existing(a)).dev === statSync(existing(b)).dev;
}

/** Flushes a file, or a folder's entries (a rename or a delete in it), to disk. */
function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Makes the backups folder if needed. A folder made here is the owner's only; one that exists (a
 * shared mount, say) keeps its mode. Each backup file is the owner's only either way.
 */
export function ensureBackupsDir(dir: string): void {
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (made) chmodSync(dir, 0o700);
}

/**
 * Makes `dir/name` so that the name only ever points at a complete file: `write` fills a `.partial`
 * file, which is flushed, renamed, and the folder flushed. On any failure the `.partial` is removed.
 */
export async function finishDurably(dir: string, name: string, write: (partial: string) => Promise<void> | void): Promise<string> {
  ensureBackupsDir(dir);
  const final = join(dir, name);
  const partial = `${final}${PARTIAL_SUFFIX}`;
  try {
    await write(partial);
    // A backup holds the whole database, secrets included: the owner only, whatever the umask.
    chmodSync(partial, 0o600);
    fsyncPath(partial);
    renameSync(partial, final);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  fsyncPath(dir);
  return final;
}

function writeAll(path: string, data: string): void {
  const fd = openSync(path, "w", 0o600);
  try {
    const buf = Buffer.from(data);
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

/** Thrown when the copy ran past its limit and was killed: the folder is too big for this method. */
export class CopyTooSlowError extends Error {}

/**
 * Copies the real database folder to `to`, which must not exist: the system's `cp` (2.8 s for a
 * 2.8 GB folder of 1,900 files, where Node's `fs.cp` took 4.9 s). Every query waits while it runs,
 * so past `timeoutMs` it is killed and the run fails with `CopyTooSlowError`.
 */
export async function copyFolder(from: string, to: string, timeoutMs: number): Promise<void> {
  try {
    await run("cp", ["-R", "--", from, to], { maxBuffer: 1 << 20, timeout: timeoutMs, killSignal: "SIGKILL" });
  } catch (error) {
    const e = error as { killed?: boolean; signal?: string };
    if (e.killed || e.signal === "SIGKILL") {
      throw new CopyTooSlowError(`the copy of the database folder took more than ${Math.round(timeoutMs / 1000)} s and was stopped`, { cause: error });
    }
    throw error;
  }
}

/**
 * Checks the copy against the folder it was copied from, while every query still waits (so neither
 * changed): a real folder, the same files, folders, links and bytes. A copy that is a link, or
 * short, never reaches `tar`.
 */
export function checkCopy(source: string, copy: string): FolderStats {
  if (lstatSync(copy).isSymbolicLink() || !lstatSync(copy).isDirectory()) throw new Error(`the copy ${copy} is not a folder`);
  const want = folderStats(source);
  const got = folderStats(copy);
  if (got.files !== want.files || got.dirs !== want.dirs || got.links !== want.links || got.bytes !== want.bytes) {
    throw new Error(
      `the copy does not match the database folder: ${got.files} files and ${got.bytes} bytes, against ${want.files} and ${want.bytes}`,
    );
  }
  if (want.files === 0) throw new Error("the database folder is empty");
  return want;
}

/** 1 hour. Packing a 2.8 GB folder took 30 s, while the console carried on. */
const PACK_TIMEOUT_MS = 60 * 60_000;

/**
 * Packs the copy in `staging` into `dir/name`, durably, and checks the archive before it gets its
 * name: `tar -tzf` reads every byte of it (a broken gzip fails here) and must list every entry of
 * the copy. A trial restore would also replay the WAL, but costs a full unpack and a PGlite open
 * (14 s and 650 MB for the 2.8 GB folder); `pnpm db:restore` does that when wanted.
 */
export function packBackup(dir: string, name: string, staging: string, expected: FolderStats): Promise<string> {
  return finishDurably(dir, name, async (partial) => {
    await run("tar", ["-czf", partial, "-C", staging, "--", "."], { maxBuffer: 1 << 20, timeout: PACK_TIMEOUT_MS, killSignal: "SIGKILL" });
    const { stdout } = await run("tar", ["-tzf", partial], { maxBuffer: 256 << 20, timeout: PACK_TIMEOUT_MS, killSignal: "SIGKILL" });
    // Every file, folder and link, plus the `./` of the folder itself.
    const listed = stdout.split("\n").filter((l) => l && l !== "./" && l !== ".").length;
    const want = expected.files + expected.dirs + expected.links;
    if (listed !== want) throw new Error(`the archive lists ${listed} entries, the copy has ${want}`);
  });
}

/** Unpacks a backup into `folder`, which must exist and be empty, as the current user's files. */
export async function unpackBackup(file: string, folder: string): Promise<void> {
  await run("tar", ["-xzf", file, "--no-same-owner", "-C", folder], { maxBuffer: 1 << 20 });
}

/**
 * Removes what a backup that was killed half way left in the backups folder (`.partial` files, the
 * old layout's `.staging` folders) and every finished backup past the newest `keep`. Call it only
 * while holding the run lock, so a run that is still going is never cleaned up after. Returns the
 * names removed.
 */
export function pruneBackups(dir: string, keep: number): string[] {
  if (!Number.isInteger(keep) || keep < 1) throw new Error("at least one backup is always kept");
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    const leftover =
      (name.startsWith(BACKUP_PREFIX) && (name.endsWith(PARTIAL_SUFFIX) || name.endsWith(OLD_STAGING_SUFFIX))) ||
      name === `${STATUS_FILE}${PARTIAL_SUFFIX}`;
    if (leftover) {
      rmSync(join(dir, name), { recursive: true, force: true });
      removed.push(name);
    }
  }
  for (const old of listBackups(dir).slice(keep)) {
    unlinkSync(old.path);
    removed.push(old.name);
  }
  if (removed.length) fsyncPath(dir);
  return removed;
}

/**
 * This process, as a run lock and the status name it: the pid and a random id made at start. A pid
 * alone is not enough: in a container the console is often pid 1 at every start, so a lock left by
 * the last start would look like this process's own.
 */
// On `globalThis`: Next loads this module more than once in one process (the scheduler's bundle and
// each page's), and every copy must agree on which process this is.
const BOOT_ID = ((globalThis as typeof globalThis & { __controlclawBootId?: string }).__controlclawBootId ??= randomUUID());

/** Whether the process that wrote `pid` and `boot` is still running. */
function holderAlive(pid: number | undefined, boot: string | undefined): boolean {
  if (!pid) return false;
  if (pid === process.pid) return boot === BOOT_ID;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One backup run at a time, across processes and across runs of one process that outlived their
 * lease: `.backup-run.lock` in the backups folder names the process of the run. Another live run is
 * refused. A lock whose process is gone is taken over, and so is one older than two hours: after a
 * restart its pid may belong to another process (a container's), which would otherwise hold it for
 * good. Returns the release.
 */
export function takeRunLock(dir: string): () => void {
  ensureBackupsDir(dir);
  const file = join(dir, RUN_LOCK_FILE);
  const token = `${process.pid} ${BOOT_ID} ${randomUUID()}`;
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(file, token, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 2) throw error;
      const [pid, boot] = readFileSync(file, "utf8").split(" ");
      const stale = Date.now() - statSync(file).mtimeMs > RUN_DEAD_MS;
      if (!stale && holderAlive(Number(pid), boot)) throw new Error(`a backup is still running in process ${pid}`);
      unlinkSync(file);
    }
  }
  return () => {
    try {
      if (readFileSync(file, "utf8") === token) unlinkSync(file);
    } catch {
      // Already gone.
    }
  };
}

/** What `last-backup.json` holds: the last run, failed or not. */
export type BackupStatus = {
  /** When the last run started (ISO). */
  at: string;
  ok: boolean;
  /**
   * Written when a run starts, replaced when it ends. Still there afterwards means the run never
   * ended: the console stopped or was killed during it.
   */
  running?: boolean;
  /** The process of the run, while it runs (`holderAlive`). */
  pid?: number;
  boot?: string;
  ms?: number;
  /** How long every query waited while the folder was copied. */
  pausedMs?: number;
  /** The file written, its size. */
  file?: string;
  bytes?: number;
  /** Why the last run failed, one line, for the log and the operator. */
  error?: string;
};

/**
 * A short reason for a failed run that a page can show: the common causes in plain words. Pages do
 * not show the error itself, which carries paths and the output of `cp` or `tar`; the log and
 * `last-backup.json` have it.
 */
export function failureReason(error: string | undefined): string {
  if (!error) return "the console's log says why";
  if (/took more than \d+ s and was stopped/.test(error)) return "the database is too big to copy in the time allowed";
  if (/not enough free space/.test(error)) return "there is not enough free disk space";
  if (/No space left|ENOSPC/i.test(error)) return "the disk is full";
  if (/Permission denied|EACCES|EPERM/i.test(error)) return "the console may not write to the backups folder";
  if (/inside the database folder/.test(error)) return "the backups folder is inside the database folder";
  if (/JOBS_RUNNER is not local/.test(error)) return "the console's scheduled jobs do not run (JOBS_RUNNER is not local)";
  if (/copies the database into/.test(error)) return "the backups folder is where each backup makes its copy";
  if (/still running in process/.test(error)) return "another backup was still running";
  if (/SIGKILL|timed out|ETIMEDOUT/i.test(error)) return "it took too long and was stopped";
  if (/does not match|lists \d+ entries|too small|is empty|is not a folder/.test(error)) return "the copy of the database did not check out";
  return "the console's log says why";
}

export function writeBackupStatus(dir: string, status: BackupStatus): Promise<string> {
  return finishDurably(dir, STATUS_FILE, (partial) => writeAll(partial, `${JSON.stringify(status, null, 2)}\n`));
}

export function readBackupStatus(dir: string): BackupStatus | null {
  try {
    return JSON.parse(readFileSync(join(dir, STATUS_FILE), "utf8")) as BackupStatus;
  } catch {
    return null;
  }
}

/** `65.2 MB`, `812 kB`. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`;
  return `${bytes} B`;
}

/** What the start log, Settings and the problems sweep read about backups. */
export type BackupSummary = {
  dir: string;
  kept: number;
  latest: BackupFile | null;
  lastRun: BackupStatus | null;
  /** Why backups cannot run with these settings (`backupsDirProblem`). */
  problem: string | null;
};

export function backupSummary(env: Env = process.env): BackupSummary {
  const dir = backupsDir(env);
  const problem = backupSettingsProblem(env);
  // A refused folder is not read: it may be the database's own.
  const all = problem ? [] : listBackups(dir);
  return { dir, kept: all.length, latest: all[0] ?? null, lastRun: problem ? null : readBackupStatus(dir), problem };
}

/** Whether the last run is still going in a live process, rather than dead with its console. */
function runAlive(run: BackupStatus, now: Date): boolean {
  if (!run.running) return false;
  // A status from before the run named its process: judged by its age alone.
  const alive = run.pid ? holderAlive(run.pid, run.boot) : true;
  return alive && now.getTime() - Date.parse(run.at) < RUN_DEAD_MS;
}

/** The process fields a run writes into its status when it starts. */
export function runningStatus(at: Date): BackupStatus {
  return { at: at.toISOString(), ok: false, running: true, pid: process.pid, boot: BOOT_ID };
}

/** One line: the last backup, its size, and what went wrong with the last run. */
export function describeBackups(s: BackupSummary, now = new Date()): string {
  if (s.problem) return `backups do not run: ${s.problem}`;
  const latest = s.latest
    ? `last backup ${s.latest.at.toISOString()}, ${formatBytes(s.latest.bytes)}, ${s.kept} kept in ${s.dir}`
    : `no backup yet in ${s.dir}`;
  return latest + lastRunProblem(s.lastRun, (at) => at, { prefix: "; ", detail: true, now });
}

/**
 * What went wrong with the last run, or "": it failed, or it started and never ended. A run still
 * going in a live process is not a problem.
 */
export function lastRunProblem(
  run: BackupStatus | null,
  when: (iso: string) => string,
  { prefix = "", detail = false, now = new Date() }: { prefix?: string; detail?: boolean; now?: Date } = {},
): string {
  if (!run || run.ok) return "";
  if (run.running) {
    if (runAlive(run, now)) return "";
    return `${prefix}the backup started at ${when(run.at)} did not finish; the console stopped during it`;
  }
  const why = detail ? (run.error ?? "unknown error") : failureReason(run.error);
  return `${prefix}the last backup failed at ${when(run.at)}: ${why}`;
}

/**
 * Whether there is a backup problem for the problems list (docs/features/problems.md): the settings
 * stop backups, the last run failed or never ended, or the newest backup is older than two days.
 * None before the first backup is due: a new console has none yet and nothing has failed.
 */
export function backupProblem(s: BackupSummary, now = new Date()): { severity: "err" | "warn"; reason: string; why: string } | null {
  if (s.problem) return { severity: "err", reason: "settings", why: failureReason(s.problem) };
  const run = s.lastRun;
  if (run && !run.ok && run.running && !runAlive(run, now)) return { severity: "err", reason: "unfinished", why: "the console stopped during it" };
  if (run && !run.ok && !run.running) return { severity: "err", reason: "failed", why: failureReason(run.error) };
  if (s.latest && now.getTime() - s.latest.at.getTime() > BACKUP_STALE_MS) {
    const days = Math.floor((now.getTime() - s.latest.at.getTime()) / (24 * 60 * 60_000));
    return { severity: "warn", reason: "old", why: `the newest is ${days} days old` };
  }
  return null;
}

/** What Settings → Organization shows (`DatabaseBackupSection`): plain data, no Dates. */
export type BackupStatusView = {
  dir: string;
  kept: number;
  latestAt: string | null;
  latestBytes: number | null;
  schedule: string;
  /** In plain words, never the error itself. */
  problem: string | null;
  /** A run going on right now. */
  running: boolean;
};

export function backupStatusView(schedule: string, env: Env = process.env, now = new Date()): BackupStatusView {
  let s: BackupSummary;
  try {
    s = backupSummary(env);
  } catch {
    return { dir: "", kept: 0, latestAt: null, latestBytes: null, schedule, problem: "The backups folder could not be read.", running: false };
  }
  const problem = s.problem
    ? `Backups do not run: ${failureReason(s.problem)}.`
    : (() => {
        const p = backupProblem(s, now);
        if (!p) return null;
        if (p.reason === "old") return `The newest backup is more than two days old: ${p.why}.`;
        if (p.reason === "unfinished") return `The backup started at ${s.lastRun!.at.slice(0, 16).replace("T", " ")} UTC did not finish: the console stopped during it.`;
        return `The last backup failed at ${s.lastRun!.at.slice(0, 16).replace("T", " ")} UTC: ${p.why}.`;
      })();
  return {
    dir: s.dir,
    kept: s.kept,
    latestAt: s.latest?.at.toISOString() ?? null,
    latestBytes: s.latest?.bytes ?? null,
    schedule,
    problem,
    running: !!s.lastRun && runAlive(s.lastRun, now),
  };
}
