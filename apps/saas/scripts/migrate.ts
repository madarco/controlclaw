/**
 * `pnpm db:migrate`: applies lib/db/migrations to the database at POSTGRES_URL.
 *
 * It does what `drizzle-kit migrate` did, with two additions:
 *
 * - On failure it prints the Postgres error (message, code, detail, the failing statement).
 *   `drizzle-kit migrate` printed only "applying migrations..." and exited 1, which is all the
 *   Vercel build log showed while preview builds were failing (docs/vercel-deployment.md,
 *   "Preview DB drift").
 * - Before migrating it warns about migrations that drizzle will never apply. Drizzle only applies
 *   journal entries newer than the newest `created_at` in `drizzle.__drizzle_migrations`. When a
 *   branch's preview build records a migration with a later timestamp than one merged afterwards,
 *   the merged one is skipped for good on that database.
 */
import { readFileSync } from "node:fs";
import { config } from "dotenv";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

config({ quiet: true });

const migrationsFolder = "./lib/db/migrations";

type PgError = Error & {
  code?: string;
  detail?: string;
  hint?: string;
  where?: string;
  table?: string;
  column?: string;
  constraint?: string;
};

function printError(error: unknown) {
  const query = (error as { query?: string }).query;
  const pgError = ((error as { cause?: unknown }).cause ?? error) as PgError;
  console.error("Migration failed:", pgError.message ?? String(pgError));
  for (const key of ["code", "detail", "hint", "where", "table", "column", "constraint"] as const) {
    if (pgError[key]) console.error(`  ${key}: ${pgError[key]}`);
  }
  if (query) console.error(`  statement:\n${query}`);
}

/** `pg.Pool` and PGlite both answer `query(text)` with `{ rows }`. */
type Queryable = { query<R>(text: string): Promise<{ rows: R[] }> };

async function warnAboutSkipped(pool: Queryable) {
  const exists = await pool.query<{ present: boolean }>(
    `select to_regclass('drizzle.__drizzle_migrations') is not null as present`,
  );
  if (!exists.rows[0]?.present) return;
  const { rows } = await pool.query<{ hash: string; created_at: string }>(
    `select hash, created_at from drizzle.__drizzle_migrations`,
  );
  if (rows.length === 0) return;
  const hashes = new Set(rows.map((r) => r.hash));
  const times = new Set(rows.map((r) => Number(r.created_at)));
  const newest = Math.max(...times);
  const tags = new Map<number, string>(
    (
      JSON.parse(readFileSync(`${migrationsFolder}/meta/_journal.json`, "utf8")) as {
        entries: { when: number; tag: string }[];
      }
    ).entries.map((e) => [e.when, e.tag]),
  );
  const skipped = readMigrationFiles({ migrationsFolder }).filter(
    (m) => m.folderMillis <= newest && !hashes.has(m.hash) && !times.has(m.folderMillis),
  );
  for (const m of skipped) {
    console.warn(
      `Warning: migration ${tags.get(m.folderMillis) ?? m.folderMillis} is older than the newest recorded one ` +
        `(${newest}) and has no row in drizzle.__drizzle_migrations. Drizzle will not apply it. ` +
        `See "Preview DB drift" in docs/vercel-deployment.md.`,
    );
  }
}

/** `DB_DRIVER=pglite`: the same migrations on the PGlite folder at PGLITE_DIR (lib/db/pglite.ts). */
async function migratePglite() {
  const { createPglite } = await import("../lib/db/pglite");
  const { db, client } = createPglite(process.env.PGLITE_DIR);
  const { migrate: migrateWithPglite } = await import("drizzle-orm/pglite/migrator");
  const started = Date.now();
  try {
    await warnAboutSkipped(client);
    console.log(`Applying migrations to PGlite at ${process.env.PGLITE_DIR}...`);
    await migrateWithPglite(db, { migrationsFolder });
    console.log(`Migrations applied in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
  } catch (error) {
    printError(error);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

async function main() {
  if (process.env.DB_DRIVER === "pglite") return migratePglite();
  const url = process.env.POSTGRES_URL;
  if (!url) {
    console.error("POSTGRES_URL is not set");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    await warnAboutSkipped(pool);
    console.log("Applying migrations...");
    await migrate(drizzle(pool), { migrationsFolder });
    console.log("Migrations applied.");
  } catch (error) {
    printError(error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
