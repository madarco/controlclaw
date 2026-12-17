import { sql } from "drizzle-orm";
import { db, pool } from "./index";

async function main() {
  console.log("Resetting database...");

  await db.execute(sql`DROP SCHEMA IF EXISTS drizzle CASCADE;`);
  // One statement per execute: PGlite (DB_DRIVER=pglite) takes one per query, as pg does with parameters.
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE;`);
  await db.execute(sql`CREATE SCHEMA public;`);
  //await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector;`);
  console.log("Database reset.");
  await pool.end();
  process.exit(0);
}

main();
