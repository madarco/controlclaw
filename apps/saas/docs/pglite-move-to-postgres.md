# Moving the console's database between PGlite and Postgres

A self-hosted console keeps its database in a PGlite folder (`DB_DRIVER=pglite`, `PGLITE_DIR`). A
larger install, or one that already runs Postgres, can move it to Postgres (`POSTGRES_URL`), and
back. Both ways are a plain SQL dump and take seconds for a console of normal size. Measured on a
seeded console: 0.8 s to dump the folder, 5.6 s to load it into Postgres, 2.9 s to load a dump back
into a new folder, and every table's row count matched both ways.

**Stop the console first.** PGlite allows one process per folder, and two processes on one folder
lose data without an error. The console's own scripts check its lock (`<PGLITE_DIR>.lock`), but the
commands below open the folder with PGlite directly and do not, so make sure no console process is
running. Copy the folder as a backup before you start; the folder is the whole database. The nightly
backups and how to restore one: [pglite-backups.md](pglite-backups.md).

The commands use the PGlite release the console uses and the `pg_dump` built for it
(`@electric-sql/pglite-tools`; each tools release goes with one PGlite release). Install them in a
folder of their own:

```bash
mkdir -p ~/pglite-move && cd ~/pglite-move
npm init -y >/dev/null
npm install @electric-sql/pglite@0.5.17 @electric-sql/pglite-tools@0.4.17
```

## PGlite to Postgres

1. Dump the folder to SQL:

   ```bash
   cat > dump.mjs <<'EOF'
   import { writeFileSync } from "node:fs";
   import { PGlite } from "@electric-sql/pglite";
   import { pgDump } from "@electric-sql/pglite-tools/pg_dump";
   const pg = new PGlite(process.argv[2]);
   const file = await pgDump({ pg, args: ["--no-owner", "--no-privileges"] });
   writeFileSync(process.argv[3], Buffer.from(await file.arrayBuffer()));
   await pg.close();
   EOF
   node dump.mjs /var/lib/controlclaw/db console.sql
   ```

2. Load it into an empty Postgres database (17 or newer):

   ```bash
   psql "$POSTGRES_URL" -v ON_ERROR_STOP=1 -q -f console.sql
   ```

3. Start the console with `POSTGRES_URL` set and without `DB_DRIVER`. The dump includes
   `drizzle.__drizzle_migrations`, so `pnpm db:migrate` carries on from where the folder was.

## Postgres to PGlite

1. Dump Postgres as `INSERT` statements (PGlite cannot read the `COPY … FROM stdin` blocks of a
   default dump), and drop the `\restrict` lines that `pg_dump` 17 writes for `psql`:

   ```bash
   pg_dump "$POSTGRES_URL" --no-owner --no-privileges --inserts \
     | sed '/^\\restrict /d; /^\\unrestrict /d' > console.sql
   ```

   Use a `pg_dump` at least as new as the server: an older one refuses ("server version
   mismatch"). With Postgres in Docker, `docker exec <container> pg_dump -U <user> -d <db> …` uses
   the server's own.

2. Load it into a new, empty folder:

   ```bash
   cat > load.mjs <<'EOF'
   import { readFileSync } from "node:fs";
   import { PGlite } from "@electric-sql/pglite";
   const pg = new PGlite(process.argv[2]);
   await pg.exec(readFileSync(process.argv[3], "utf8"));
   await pg.close();
   EOF
   node load.mjs /var/lib/controlclaw/db-new console.sql
   ```

3. Start the console with `DB_DRIVER=pglite` and `PGLITE_DIR` pointing at the new folder.

## Checking

Count the rows of a few tables on both sides, for example `select count(*) from "user"`,
`agent_activity` and `drizzle.__drizzle_migrations`. The counts are equal when the move worked.

Background and the measurements: [`docs/plans/oss-fleet-pglite-findings.md`](../../../docs/plans/oss-fleet-pglite-findings.md),
question 7.
