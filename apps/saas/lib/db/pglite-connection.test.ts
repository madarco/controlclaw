/**
 * PGlite has one connection (lib/db/pglite.ts). These check what that means for the app's patterns,
 * on an in-memory PGlite with the drizzle driver the app uses. No database server needed.
 * Findings: docs/plans/oss-fleet-pglite-findings.md, question 4.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx -r ./scripts/server-only-shim.cjs lib/db/pglite-connection.test.ts
 */
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envMs } from "./env-ms";
import { createPglite, NestedQueryError } from "./pglite";

const { db, pool } = createPglite("memory://");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** drizzle wraps a driver error in "Failed query" with the original as `cause`. */
const isNested = (e: unknown) =>
  e instanceof NestedQueryError || (e instanceof Error && e.cause instanceof NestedQueryError);

/** Resolves to "timeout" if `p` has not settled after `ms`. */
function within<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([p, sleep(ms).then(() => "timeout" as const)]);
}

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
  await db.execute(sql`create table t (id int primary key, v text)`);
  await db.execute(sql`create table cron_lease (job text primary key, owner text, expires_at timestamptz)`);

  await check("a query from another request waits for an open transaction and does not join it", async () => {
    const order: string[] = [];
    const tx = db
      .transaction(async (t) => {
        await t.execute(sql`insert into t values (1, 'in tx')`);
        order.push("tx inserted");
        await sleep(300);
        order.push("tx about to roll back");
        throw new Error("roll back");
      })
      .catch(() => order.push("tx rolled back"));
    await sleep(20);
    const started = Date.now();
    const outside = db.execute(sql`insert into t values (2, 'outside')`).then(() => order.push("outside inserted"));
    await Promise.all([tx, outside]);
    const waited = Date.now() - started;
    assert.ok(waited >= 250, `outside query ran after ${waited}ms, inside the transaction`);
    assert.deepEqual(order, ["tx inserted", "tx about to roll back", "tx rolled back", "outside inserted"]);
    // Row 1 rolled back with the transaction; row 2 was not part of it.
    assert.deepEqual((await db.execute(sql`select id from t order by id`)).rows, [{ id: 2 }]);
  });

  await check("calling db (not tx) inside db.transaction fails at once instead of hanging", async () => {
    // Without the guard in lib/db/pglite.ts this waits forever, and so does every later query.
    const r = await within(
      db.transaction(async () => {
        await db.execute(sql`select 1`);
      }),
      1000,
    ).catch((e: unknown) => e);
    assert.ok(isNested(r), `got ${String(r)}`);
    // Also from a helper the transaction calls, the shape that hung billing-expiry's sweep.
    const helper = () => db.execute(sql`select 1`);
    const r2 = await db.transaction(async () => helper()).catch((e: unknown) => e);
    assert.ok(isNested(r2));
    // The connection is free again.
    assert.notEqual(await within(db.execute(sql`select 1`), 500), "timeout");
  });

  await check("a query started inside a transaction but awaited after it is refused too", async () => {
    // A known cost of the guard: fire-and-forget work begun inside the callback is refused, though
    // on its own it would only have waited for the commit.
    let later: Promise<unknown> = Promise.resolve();
    await db.transaction(async (t) => {
      await t.execute(sql`select 1`);
      later = db.execute(sql`select 1`).catch((e: unknown) => e);
    });
    assert.ok(isNested(await later));
  });

  await check("work started inside a transaction may query after the commit", async () => {
    // A timer begun in the callback inherits its context; on Postgres it would just run later.
    let later: Promise<unknown> = Promise.resolve();
    await db.transaction(async (t) => {
      await t.execute(sql`select 1`);
      later = new Promise((resolve) => setTimeout(resolve, 50)).then(() => db.execute(sql`select 1 as ok`));
    });
    const r = (await later) as { rows: { ok: number }[] };
    assert.equal(r.rows[0].ok, 1);
  });

  await check("a parameterless pool.query with several statements answers as pg does", async () => {
    const one = (await pool.query("select 1 as a")) as unknown as { rows: { a: number }[] };
    assert.equal(one.rows[0].a, 1);
    const several = (await pool.query("select 1 as a; select 2 as b")) as unknown as { rows: unknown[] }[];
    assert.ok(Array.isArray(several) && several.length === 2, "expected one result per statement");
    assert.deepEqual(several[1].rows, [{ b: 2 }]);
  });

  await check("a setting that is not a number falls back to its default", async () => {
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => void warned.push(args.join(" "));
    process.env.PGLITE_TEST_MS = "60s";
    try {
      assert.equal(envMs("PGLITE_TEST_MS", 1234), 1234);
      assert.match(warned.join(""), /not a number/);
      process.env.PGLITE_TEST_MS = "250";
      assert.equal(envMs("PGLITE_TEST_MS", 1234), 250);
    } finally {
      console.warn = warn;
      delete process.env.PGLITE_TEST_MS;
    }
  });

  await check("pg_advisory_xact_lock: two transactions on the same key run one after the other", async () => {
    const order: string[] = [];
    const run = (name: string) =>
      db.transaction(async (t) => {
        await t.execute(sql`select pg_advisory_xact_lock(42)`);
        order.push(`${name} in`);
        await sleep(100);
        order.push(`${name} out`);
      });
    await Promise.all([run("a"), run("b")]);
    assert.deepEqual(order, ["a in", "a out", "b in", "b out"]);
  });

  await check("pg_advisory_lock (session): a second caller gets the same lock at once, no exclusion", async () => {
    await db.execute(sql`select pg_advisory_lock(7)`);
    // Same connection, so the lock is re-entrant: it is granted again, not waited for.
    const r = await within(db.execute(sql`select pg_advisory_lock(7)`), 500);
    assert.notEqual(r, "timeout");
    const tried = await db.execute<{ ok: boolean }>(sql`select pg_try_advisory_lock(7) as ok`);
    assert.equal(tried.rows[0].ok, true);
    await db.execute(sql`select pg_advisory_unlock_all()`);
  });

  await check("select … for update works and never waits on itself", async () => {
    await db.execute(sql`insert into t values (10, 'x')`);
    const both = await within(
      Promise.all([
        db.transaction(async (t) => {
          await t.execute(sql`select * from t where id = 10 for update`);
          await sleep(100);
          await t.execute(sql`update t set v = 'a' where id = 10`);
        }),
        db.transaction(async (t) => {
          await t.execute(sql`select * from t where id = 10 for update`);
          await t.execute(sql`update t set v = 'b' where id = 10`);
        }),
      ]),
      2000,
    );
    assert.notEqual(both, "timeout");
    assert.equal((await db.execute<{ v: string }>(sql`select v from t where id = 10`)).rows[0].v, "b");
  });

  await check("cron_lease: of two takers at once, one gets the lease", async () => {
    const take = (owner: string) =>
      db.execute(sql`insert into cron_lease values ('job', ${owner}, now() + interval '1 minute')
        on conflict (job) do update set owner = excluded.owner, expires_at = excluded.expires_at
        where cron_lease.expires_at <= now() returning job`);
    const [a, b] = await Promise.all([take("a"), take("b")]);
    assert.equal(a.rows.length + b.rows.length, 1);
  });

  await check("db.execute reports rowCount as pg does (the prunes stop when it is 0)", async () => {
    await db.execute(sql`create table rc (id int)`);
    await db.execute(sql`insert into rc select generate_series(1, 5)`);
    const res = await db.execute(sql`delete from rc where id <= ${3}`);
    assert.equal((res as { rowCount?: number }).rowCount, 3);
  });

  await check("pool.connect holds the connection: other queries wait for release", async () => {
    const c = await pool.connect();
    await c.query("insert into t values (20, 'held')");
    let done = false;
    const other = db.execute(sql`select 1`).then(() => (done = true));
    await sleep(200);
    assert.equal(done, false, "a query ran while the connection was held");
    c.release();
    await other;
    // The held block is rolled back at release unless the caller committed.
    const left = await db.execute<{ n: number }>(sql`select count(*)::int as n from t where id = 20`);
    assert.equal(left.rows[0].n, 0);
  });

  await check("a pool.connect() client never released is rolled back and freed after the timeout", async () => {
    process.env.PGLITE_CONNECT_TIMEOUT_MS = "300";
    const errors: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.join(" "));
    try {
      const c = await pool.connect();
      await c.query("insert into t values (30, 'forgotten')");
      // Not released. Another query waits only until the timeout.
      const started = Date.now();
      await db.execute(sql`select 1`);
      assert.ok(Date.now() - started < 2000, "the other query waited past the timeout");
      assert.match(errors.join("\n"), /was not released after 300 ms/);
      const left = await db.execute<{ n: number }>(sql`select count(*)::int as n from t where id = 30`);
      assert.equal(left.rows[0].n, 0, "the forgotten block was not rolled back");
      await assert.rejects(c.query("select 1"), /timed out/);
      c.release(); // late release is harmless
    } finally {
      console.error = error;
      delete process.env.PGLITE_CONNECT_TIMEOUT_MS;
    }
  });

  await check("a folder open in another live process is refused; a stale lock is taken over", async () => {
    const root = mkdtempSync(join(tmpdir(), "pglite-lock-"));
    const dir = join(root, "data");
    try {
      // The parent of this test (the runner, or the shell) is alive and is not us.
      writeFileSync(`${dir}.lock`, String(process.ppid));
      const held = createPglite(dir);
      const e = await held.db.execute(sql`select 1`).catch((err: unknown) => err);
      assert.match(String((e as Error).cause ?? e), /is in use by process/);
      assert.equal(existsSync(join(dir, "PG_VERSION")), false, "the folder was opened anyway");
      // A pid with no process behind it: the lock of a crashed console.
      writeFileSync(`${dir}.lock`, "999999");
      const taken = createPglite(dir);
      await taken.db.execute(sql`select 1`);
      assert.equal(existsSync(`${dir}.lock`), true);
      await taken.pool.end();
      assert.equal(existsSync(`${dir}.lock`), false, "end() leaves the lock behind");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await pool.end();
  await check("after pool.end(), a query fails instead of opening the folder again", async () => {
    const e = await db.execute(sql`select 1`).catch((err: unknown) => err);
    assert.match(String((e as Error).cause ?? e), /after calling end/);
  });
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

void main();
