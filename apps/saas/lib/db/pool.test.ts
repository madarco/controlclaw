/**
 * The app's Postgres pool as production builds it (VERCEL=1): node-postgres, the settings chosen
 * in lib/db/index.ts, `attachDatabasePool`, and a transaction that runs `begin`, its statements and
 * `commit` (or `rollback`) on the one client it checked out.
 *
 * Until 2026-12 production used `@vercel/postgres`'s `sql`, a Proxy that drizzle did not take for a
 * pool, so each statement of a transaction was its own pool query, possibly on another connection:
 * transactions were not atomic, and two holders of one `pg_advisory_xact_lock` (lib/db/org-lock.ts)
 * could run at once.
 *
 * No database is needed: the pool's `connect` and `query` are replaced before the first query.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx -r ./scripts/server-only-shim.cjs lib/db/pool.test.ts
 */
import assert from "node:assert/strict";

process.env.VERCEL = "1";
process.env.POSTGRES_URL = "postgres://user:pw@localhost:1/none";
// Empty, not deleted: `dotenv/config` (loaded by ./index) fills in only variables that are not set,
// and a .env with DB_DRIVER=pglite would otherwise pick the PGlite driver.
process.env.DB_DRIVER = "";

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
  const { db, pool, releaseOnFailedBegin } = await import("./index");
  const { sql } = await import("drizzle-orm");
  const { Pool } = await import("pg");
  console.log("postgres pool");

  await check("on Vercel it is a node-postgres pool with the chosen settings, attached for Fluid", async () => {
    assert.ok(pool instanceof Pool);
    const o = (pool as unknown as { options: Record<string, unknown> }).options;
    assert.deepEqual(
      { max: o.max, min: o.min, connectionTimeoutMillis: o.connectionTimeoutMillis, idleTimeoutMillis: o.idleTimeoutMillis },
      { max: 20, min: 0, connectionTimeoutMillis: 30_000, idleTimeoutMillis: 5_000 },
    );
    assert.ok(pool.listenerCount("release") > 0, "attachDatabasePool listens for releases");
    assert.ok(pool.listenerCount("connect") > 0, "every new client gets an error listener");
  });

  await check("a transaction's statements all go to the one client it checked out", async () => {
    const onClient: string[] = [];
    const onPool: string[] = [];
    const text = (q: unknown) => (typeof q === "string" ? q : (q as { text: string }).text);
    let released = 0;
    const client = {
      query: async (q: unknown) => (onClient.push(text(q)), { rows: [], fields: [], rowCount: 0 }),
      release: () => void released++,
    };
    const p = pool as unknown as Record<string, unknown>;
    p.connect = async () => client;
    p.query = async (q: unknown) => (onPool.push(text(q)), { rows: [], fields: [], rowCount: 0 });
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"billing-expiry:org"}))`);
      await tx.execute(sql`select 1`);
    });
    assert.deepEqual(onPool, [], "nothing of the transaction went to the pool");
    assert.deepEqual(onClient, ["begin", "select pg_advisory_xact_lock(hashtext($1))", "select 1", "commit"]);
    assert.equal(released, 1);
  });

  await check("a transaction that throws rolls back on the same client and releases it", async () => {
    const onClient: string[] = [];
    const onPool: string[] = [];
    const text = (q: unknown) => (typeof q === "string" ? q : (q as { text: string }).text);
    let released = 0;
    const p = pool as unknown as Record<string, unknown>;
    p.connect = async () => ({ query: async (q: unknown) => (onClient.push(text(q)), { rows: [], fields: [], rowCount: 0 }), release: () => void released++ });
    p.query = async (q: unknown) => (onPool.push(text(q)), { rows: [], fields: [], rowCount: 0 });
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute(sql`select 1`);
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.deepEqual(onPool, []);
    assert.deepEqual(onClient, ["begin", "select 1", "rollback"]);
    assert.equal(released, 1);
  });

  await check("a checked-out client whose first query fails is released with the error; later failures are not", async () => {
    const released: (Error | undefined)[] = [];
    let fail = true;
    const client = {
      query: async () => {
        if (fail) throw new Error("Connection terminated unexpectedly");
        return { rows: [] };
      },
      release: (error?: Error) => void released.push(error),
    };
    const fake = { connect: async (callback?: unknown) => (callback ? "callback form" : client) };
    releaseOnFailedBegin(fake as never);
    const c = (await (fake.connect as () => Promise<typeof client>)()) as typeof client;
    await assert.rejects(c.query(), /terminated/);
    assert.equal(released.length, 1);
    assert.match(String(released[0]?.message), /terminated/);
    const c2 = (await (fake.connect as () => Promise<typeof client>)()) as typeof client;
    fail = false;
    await c2.query();
    fail = true;
    await assert.rejects(c2.query(), /terminated/);
    assert.equal(released.length, 1, "only the first query is guarded; drizzle releases after that");
    assert.equal(await (fake.connect as (cb: unknown) => Promise<unknown>)(() => {}), "callback form");
  });

  await check("a client given back without a query loses the guard, so a later pool.query releases only once", async () => {
    const released: (Error | undefined)[] = [];
    const original = async () => {
      throw new Error("division by zero");
    };
    const client = { query: original, release: (error?: Error) => void released.push(error) };
    const originalRelease = client.release;
    const fake = { connect: async () => client };
    releaseOnFailedBegin(fake as never);
    const c = (await (fake.connect as () => Promise<typeof client>)()) as typeof client;
    assert.notEqual(c.query, original, "guarded while checked out");
    c.release();
    assert.equal(c.query, original, "query is the client's own again");
    assert.equal(c.release, originalRelease, "release is the client's own again");
    assert.equal(released.length, 1);
    await assert.rejects(c.query(), /division by zero/);
    assert.equal(released.length, 1, "the failure did not release it again");
  });

  if (fails > 0) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

void main();
