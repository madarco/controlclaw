/**
 * Broken connections during a transaction, on a real server (Postgres direct, or through PgBouncer
 * in transaction mode as Neon's pooled URL). Skipped on PGlite, which has no server connections to
 * break.
 *
 * - A connection that drops while a transaction holds it is logged, not thrown: the process lives,
 *   the transaction fails, and the pool goes on working (lib/db/index.ts, `logPoolErrors`).
 * - A `begin` that fails does not keep its client checked out (`releaseOnFailedBegin`), and a client
 *   given back without a query does not carry that guard into a later `pool.query`.
 *
 * Run: node scripts/run-tests.mjs db lib/db/pool-errors.e2e.test.ts
 */
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { db, pool } from "./index";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Counts = { totalCount: number; idleCount: number; end(): Promise<void> };
const counts = pool as unknown as Counts;
const rowsOf = (r: unknown) => (r as { rows: Record<string, unknown>[] }).rows;

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fails++;
    console.log(`  ❌ ${name}: ${(err as Error).message}`);
  }
}

async function main() {
  console.log("broken connections in a transaction");
  if (process.env.DB_DRIVER === "pglite") {
    console.log("  (skipped on PGlite)");
    return;
  }
  let uncaught: unknown = null;
  process.on("uncaughtException", (error) => (uncaught = error));

  await check("a connection killed while a transaction holds it fails the transaction, not the process", async () => {
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.join(" "));
    try {
      await assert.rejects(
        db.transaction(async (tx) => {
          const pid = rowsOf(await tx.execute(sql`select pg_backend_pid() as pid`))[0].pid;
          await db.execute(sql`select pg_terminate_backend(${pid}::int)`);
          await sleep(300); // the drop arrives while no query is in flight
          await tx.execute(sql`select 1`);
        }),
      );
    } finally {
      console.warn = warn;
    }
    assert.equal(uncaught, null, `uncaught: ${String(uncaught)}`);
    assert.ok(
      warnings.some((w) => /a connection in use failed/.test(w)),
      `logged: ${JSON.stringify(warnings)}`,
    );
    assert.equal(counts.totalCount, counts.idleCount, "no client left checked out");
    assert.equal(rowsOf(await db.execute(sql`select 1 as one`))[0].one, 1);
  });

  await check("a begin that fails gives its client back", async () => {
    const before = counts.totalCount;
    for (let i = 0; i < 3; i++) {
      await assert.rejects(db.transaction(async () => {}, { isolationLevel: "no such level" as never }));
    }
    assert.equal(counts.totalCount, counts.idleCount, "no client left checked out");
    assert.ok(counts.totalCount <= Math.max(before, 1), `clients: ${before} before, ${counts.totalCount} after`);
    await db.transaction(async (tx) => void (await tx.execute(sql`select 1`)));
  });

  await check("a client given back without a query does not make a later failing pool.query release twice", async () => {
    const c = await (pool as unknown as { connect(): Promise<{ release(): void }> }).connect();
    c.release();
    for (let i = 0; i < 3; i++) {
      await assert.rejects((pool as unknown as { query(q: string): Promise<unknown> }).query("select 1/0"), /division by zero/);
    }
    assert.equal(counts.totalCount, counts.idleCount, "no client left checked out");
    assert.equal(rowsOf(await db.execute(sql`select 1 as one`))[0].one, 1);
  });

  await counts.end();
  if (fails > 0) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
}

void main();
