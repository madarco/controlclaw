# Backups and upkeep of a PGlite console

A self-hosted console on PGlite (`DB_DRIVER=pglite`, `PGLITE_DIR`) keeps its whole database in one
folder. Two jobs look after it every night:

- **VACUUM.** PGlite has no autovacuum, so rows that were deleted or updated stay on disk until a
  `VACUUM` clears them, and the statistics the planner uses go stale. At 04:40 UTC the console runs
  `VACUUM (ANALYZE)` on each table in turn.
- **Backup.** At 04:50 UTC it copies the folder, checks the copy, packs it into
  `controlclaw-db-<time>.tar.gz` in the backups folder and checks the archive. It keeps the last 7.

Both run after the nightly prunes (03:00 to 04:25 UTC), so there is less to vacuum and copy. They run
on the console's own scheduler, so they need `JOBS_RUNNER=local`
([background-jobs.md](features/background-jobs.md)). Without it the console logs at start that they
do not run, and Settings says so. The cloud runs Postgres, which vacuums itself, and has neither job.

PGlite never flushes its writes to disk (no fsync). A crash of the console loses nothing, but a crash
of the machine or a power cut can lose the last commits or damage the folder. The backups are what
you go back to then. Copy them off the machine (below).

## Settings

| Variable | Default | What it does |
| --- | --- | --- |
| `PGLITE_BACKUP_DIR` | `<PGLITE_DIR>-backups` | Where backups go. A folder inside `PGLITE_DIR` is refused, and Settings and the start log say so. |
| `PGLITE_BACKUP_KEEP` | `7` | How many backups to keep. Older ones are deleted once a new one is checked. |
| `PGLITE_BACKUP_SCHEDULE` | `50 4 * * *` | When the backup runs. Five-field cron, UTC. |
| `PGLITE_VACUUM_SCHEDULE` | `40 4 * * *` | When `VACUUM (ANALYZE)` runs. Five-field cron, UTC. |
| `PGLITE_BACKUP_COPY_TIMEOUT_MS` | `20000` | How long the copy may make requests wait before the run gives up. |
| `PGLITE_BACKUP_STAGING_DIR` | beside the database folder | Where each run makes its copy of the folder, then deletes it. |

The machine needs `cp` and `tar`. Every Linux and macOS has both. An in-memory database
(`PGLITE_DIR=memory://…`) gets the VACUUM and no backup.

`PGLITE_DIR` may be a link to the real folder. The console opens, locks and backs up the folder it
points at. PGlite alone cannot open a data folder that is a link (it fails with `ErrnoError 44`).

### Disk space

A run makes a full copy of the folder beside it, `<folder>.backup-staging`, on the same disk, and
deletes it at the end. When the console may not write beside the folder (the folder is a volume's
mount point, such as `/data` in a container), the copy goes in the backups folder instead, or where
`PGLITE_BACKUP_STAGING_DIR` says. A copy on a slower disk makes requests wait longer. It also needs room for the archive in the backups folder, about a quarter of
the folder. Before the copy it checks there is room for both plus 256 MB, and refuses the run if not.

That check matters: when the database's disk is full, PGlite's next write fails and the console stops
answering until there is room again. In a test on a full 48 MB disk the write failed with "No space
left on device", the next query never returned, and the folder would not open while the disk was
full. Once there was room, it opened with every committed row.

## What the console waits for

PGlite has one connection. While a job holds it, every request that reads or writes the database
waits. PGlite cannot cut a statement short (it ignores `statement_timeout`), so the jobs keep each
wait short instead.

| | A console of normal size (60 MB folder) | A large one (2.8 GB folder, 1.3 million activity rows) |
| --- | --- | --- |
| `VACUUM (ANALYZE)` in all | 0.4 to 0.7 s | 7.7 s |
| `VACUUM (ANALYZE)`, the longest wait (one table) | under 0.1 s | 7.0 s (`agent_activity`, nearly all of the data) |
| Backup, in all | 2 to 3 s | 46 to 47 s |
| Backup, the wait (the copy of the folder) | 0.15 to 0.3 s | 2.9 to 5.6 s |
| Backup file | 10 MB | 200 to 220 MB |
| Memory of the console during the backup | not measured | 0.9 GB at most, 0.8 GB before |

Measured with 20 agents and a firewall sending their usual traffic, on a machine with a local SSD.
Going one table at a time keeps the other tables' VACUUM from adding to a wait, but one large table
is still one wait: on the large console `agent_activity` held requests for 7 s.

The copy is the only part of a backup that makes requests wait. Checking and packing the copy run
afterwards, in a separate `tar` process, while the console carries on. If the copy takes longer than
`PGLITE_BACKUP_COPY_TIMEOUT_MS` (20 s), the run stops it and fails with "the database is too big to
copy in the time allowed". The 20 s keeps a box's request inside the 30 s its signature is valid for.
On the test machine the copy ran at 0.5 to 1.1 GB a second, so 20 s covers a folder of about 10 to 20 GB. A slower
disk copies less. For a database that size: raise the limit and accept the wait, copy the folder with
the console stopped, or move to Postgres.

PGlite's own `dumpDataDir` was tried first and dropped. It holds every request for the whole backup
(33 s on the large folder) and builds the archive in memory (6.4 GB on the large folder). Boxes
whose requests waited longer than 30 s were refused, because their signed token had expired.

## Seeing how backups went

- **Settings → Organization** has a "Database backup" section on PGlite: the last backup, its size,
  and what went wrong with the last run in plain words (the disk is full, not enough free space, the
  database is too big to copy in time, the scheduled jobs do not run). Owners and admins also see
  where backups are kept.
- **A Problem** opens when the last backup failed or did not finish, when the settings stop backups,
  or when the newest backup is more than two days old. It shows on the Overview, and goes out in the
  daily problems email ([features/problems.md](features/problems.md)). The next good backup closes
  it, within five minutes.
- **The start log.** On PGlite the console says when it starts:
  `[pglite] last backup 2026-12-02T04:50:35.897Z, 198.3 MB, 7 kept in /var/lib/controlclaw/db-backups`,
  or `no backup yet in …`, with the error of the last run if it failed.
- **The log of each run**: `[pglite] backup <file>: 198.3 MB of 2.8 GB in 34681 ms, queries paused
  4204 ms for the copy`, `[pglite] VACUUM (ANALYZE) of 159 tables in 7692 ms, the longest wait …`,
  and `[cron] pglite-backup: failed` with the error.
- **`last-backup.json`** in the backups folder: the last run, with `ok`, the file, its size, how long
  it took and how long requests waited, or the error.

Pages show a reason in plain words, never the error itself. The error, with its paths and the output
of `cp` or `tar`, is in the log and in `last-backup.json`.

The `job` table does not show these runs. It records the jobs started by events, and the scheduled
sweeps are not among them.

## What a backup checks

1. The copy is checked against the folder while requests still wait, so neither has changed: the same
   files, folders and bytes. A copy that came out as a link or short is never packed.
2. The archive is listed in full (`tar -tzf`, which reads every byte of it) and must hold every entry
   of the copy. Only then does it get its name, and only then are older backups deleted. At least one
   backup is always kept.

A trial restore would also check that Postgres opens it, but costs a full unpack and an open: 14 s and
650 MB of memory for the large folder. `pnpm db:restore` into a spare folder does it when you want it.

## If the console stops during a backup

Nothing that was already backed up is touched. A backup is written under a `.partial` name, flushed
to disk, and only then renamed, so a stopped run leaves the copy beside the database folder and a
`.partial` file, never a damaged backup under a real name. The next run deletes both. A run that is
still going is never cleaned up after: each run holds a lock that names its process, and a second run
is refused while the first is alive. A lock older than two hours is taken over, since after a restart
its process id can belong to another process.

The next run can start 30 minutes after the stopped one at the earliest. Each run holds a lease for
its time limit of 30 minutes, so two never overlap. On the nightly schedule that changes nothing.

I checked this by killing the console (`kill -9`) while it packed a backup of the large folder. The
backup before it was intact (`gzip -t`, and a restore), the console started again on its folder, and
the next run deleted the leftovers and finished. The `tar` that was packing carried on alone until it
was done; its file is one of the leftovers.

## Restoring a backup

1. Restore into a new, empty folder:

   ```bash
   cd apps/saas
   pnpm db:restore /var/lib/controlclaw/db-backups/controlclaw-db-2026-12-02T04-50-00Z.tar.gz /var/lib/controlclaw/db-restored
   ```

   It unpacks the backup as your own files, opens it (Postgres replays the last writes), and prints
   the number of migrations, users and organizations in it. It refuses a folder that is not empty, so
   it can never write over a database, and a folder a running console holds. An empty mount point
   with only `lost+found` in it is fine.

2. Stop the console.
3. Point `PGLITE_DIR` at the new folder, or move the old folder aside and the new one into its place.
4. If the console's code is newer than the backup, run the migrations on the new folder first:
   `DB_DRIVER=pglite PGLITE_DIR=<new folder> pnpm db:migrate`.
5. Start the console.

Keep the old folder until the console works on the restored one.

A backup is a plain gzipped tar of the folder, so `mkdir new && tar -xzf <backup> --no-same-owner -C new`
does the same as step 1 by hand.

## Copying backups off the machine

A backup on the same disk as the database does not survive the loss of that disk. Copy the finished
`.tar.gz` files elsewhere, for example after the backup each night:

```bash
# On the machine, to another machine:
rsync -a --include='controlclaw-db-*.tar.gz' --exclude='*' /var/lib/controlclaw/db-backups/ backup-host:/srv/controlclaw/

# Or pull them from another machine:
rsync -a --include='controlclaw-db-*.tar.gz' --exclude='*' console-host:/var/lib/controlclaw/db-backups/ /srv/controlclaw/

# Or to an object store, with rclone:
rclone copy /var/lib/controlclaw/db-backups remote:controlclaw-backups --include 'controlclaw-db-*.tar.gz'
```

Copy only names that end in `.tar.gz`. A `.partial` name is a backup in progress.

A backup holds the whole database, with every secret the console keeps in it. Each backup is
readable by the console's own user only (`600`), and a backups folder the console makes is too
(`700`). A folder that already exists keeps its own mode. Keep the copies as private.

## Moving to Postgres

A large install can move the folder to Postgres, where backups are the database's own:
[pglite-move-to-postgres.md](pglite-move-to-postgres.md).
