import "dotenv/config";
import { drizzle } from "drizzle-orm/node-postgres";
import { attachDatabasePool } from "@vercel/functions/db-connections";
import { Pool } from "pg";
import * as schema from "./schema";
import { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { createId, init } from "@paralleldrive/cuid2";

type Db = PostgresJsDatabase<typeof schema>;

/**
 * The pool and the drizzle client, made once per process rather than once per module evaluation.
 *
 * `next dev` evaluates a server module again for every runtime it compiles for and again after
 * each edit that invalidates it, and a plain module-scope `new Pool()` hands back a fresh pool
 * every time. The old ones are unreachable but not closed: each keeps its sockets, its buffers
 * and — through `schema` — a copy of the drizzle client alive, so a long dev session accumulates
 * pools nobody can use. `globalThis` survives module re-evaluation, so the first one wins and the
 * rest of the session reuses it. Production evaluates each module once and is unaffected either
 * way; this exists for `next dev`.
 */
const globalForDb = globalThis as typeof globalThis & {
  __controlclawDb?: { db: Db; pool: Pool };
};

/**
 * Logs an error from an idle client instead of letting it crash the process.
 *
 * When the server drops a connection (Neon does this now and then), the idle client in the pool
 * raises `error` and the pool emits it again. An `error` event with no listener is an uncaught
 * exception in Node, which can take down the function instance and every request in flight on it.
 * The pool has already dropped the broken client and opens a new one on the next query, so
 * logging is all that is left to do. Only the message is logged, never the connection string.
 */
export function logPoolErrors(pool: Pool): void {
  pool.on("error", (error: Error) => {
    console.warn(`Postgres pool: an idle connection failed and was dropped: ${error.message}`);
  });
  // The same for a client checked out of the pool (a transaction, held across a lock): the pool
  // takes its own listener off while the client is out, so a drop then would be uncaught. The query
  // in flight still fails, so the transaction fails, and the release afterwards drops the client.
  pool.on("connect", (client: { on(event: "error", listener: (error: Error) => void): unknown }) => {
    client.on("error", (error: Error) => {
      console.warn(`Postgres pool: a connection in use failed: ${error.message}`);
    });
  });
}

type Checkout = { query: (...args: never[]) => Promise<unknown>; release: (error?: Error) => void };

/**
 * Releases a checked-out client whose first query fails, with the error, so the pool drops it.
 *
 * drizzle 0.45 (node-postgres) checks out a client for `db.transaction` and
 * sends `begin` outside its try/finally, so a `begin` that fails (a socket that went stale while a
 * Fluid instance was suspended) never releases the client: its slot is lost, and once all of them
 * are, every checkout waits `connectionTimeoutMillis` and fails. A failure later in the transaction
 * is released by drizzle. Only the promise form of `connect` is wrapped: drizzle's transaction is
 * its only caller in the app; `pool.query` uses the callback form and releases its own client.
 */
export function releaseOnFailedBegin(pool: Pool): void {
  const p = pool as unknown as { connect: (callback?: unknown) => unknown };
  const connect = p.connect.bind(pool);
  p.connect = (callback?: unknown) => {
    if (callback) return connect(callback);
    return (connect() as Promise<Checkout>).then((client) => {
      const { query, release } = client;
      // Undone at the first query or at the release, whichever comes first, so a client given back
      // without a query does not carry the guard into a later `pool.query` (which releases itself).
      const unguard = () => {
        client.query = query;
        client.release = release;
      };
      client.query = ((...args: never[]) => {
        unguard();
        return query.apply(client, args).catch((error: Error) => {
          release.call(client, error);
          throw error;
        });
      }) as Checkout["query"];
      client.release = (error?: Error) => {
        unguard();
        release.call(client, error);
      };
      return client;
    });
  };
}

function create(): { db: Db; pool: Pool } {
  if (process.env.DB_DRIVER === "pglite") {
    // Loaded only here, so Vercel and POSTGRES_URL never load the WebAssembly build.
    console.debug("Using PGlite");
    const { createPglite } = require("./pglite") as typeof import("./pglite");
    const { db, pool } = createPglite(process.env.PGLITE_DIR);
    // The rest of the app types `pool` as pg's; the stand-in has the parts it calls.
    return { db: db as unknown as Db, pool: pool as unknown as Pool };
  }
  // One driver everywhere: node-postgres over TCP, in production (Vercel Fluid, Neon's pooled URL),
  // in dev and in the tests. Production used `@vercel/postgres`'s `sql` until 2026-12, a Proxy that
  // drizzle did not recognise as a pool, so `db.transaction` ran `begin`, each statement and `commit`
  // on whatever connection was free: transactions were not atomic, and two holders of one advisory
  // lock (lib/db/org-lock.ts) could run at once.
  //
  // - max 20, connectionTimeoutMillis 30 s: a lock holder keeps its connection for the whole of
  //   `fn`, and `fn` needs another, so a full pool would wait forever; past the timeout a checkout
  //   fails instead. Neon's pooler takes up to 10,000 client connections.
  // - idleTimeoutMillis 5 s: Vercel's guide for Fluid. Idle timers do not run while an instance is
  //   suspended; `attachDatabasePool` keeps the instance up until they have closed the idle
  //   connections, so a resumed instance is not handed a socket the server has dropped.
  // - min 0 (pg's default), although the guide keeps 1: pg-pool never closes its last `min` idle
  //   clients, so that one would stay open through a suspension, and any process with VERCEL set
  //   that should exit (a build step, a script, a test) would not.
  console.debug("Using Postgres (node-postgres)");
  const pool = new Pool({ connectionString: process.env.POSTGRES_URL, max: 20, connectionTimeoutMillis: 30_000, idleTimeoutMillis: 5_000 });
  logPoolErrors(pool);
  releaseOnFailedBegin(pool);
  if (process.env.VERCEL) attachDatabasePool(pool);
  return { db: drizzle(pool, { schema, casing: "snake_case" }), pool };
}

const client = (globalForDb.__controlclawDb ??= create());

export const db = client.db;
export const pool = client.pool;

export async function testDb() {
  return await pool.query(`SELECT 1`);
}

export const cuidShort = init({ length: 10 });
export const cuid = createId;
