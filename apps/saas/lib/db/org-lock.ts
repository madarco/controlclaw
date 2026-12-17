import { sql } from "drizzle-orm";
import { db } from "./index";
import { envMs } from "./env-ms";

/**
 * Runs `fn` holding a lock named `key`, one holder at a time across the console.
 *
 * On Postgres: a transaction that takes `pg_advisory_xact_lock(hashtext(key))` and stays open while
 * `fn` runs, as the billing helpers did before. `fn` queries through `db` (another pooled
 * connection), not through the transaction, so its work is not rolled back with the lock.
 *
 * On PGlite (`DB_DRIVER=pglite`): an in-process lock per key. There is one process and one
 * connection there, and that pattern deadlocks it: the transaction holds the only connection, and
 * `fn`'s first `db` query waits for a commit that never comes. One process also means an
 * in-process lock excludes everyone an advisory lock would. Findings:
 * docs/plans/oss-fleet-pglite-findings.md, cause A.
 *
 * Not reentrant, on either: `fn` must not take the same key again (on Postgres that would wait on
 * its own advisory lock). A holder that never finishes (a call that hangs) keeps every later caller
 * of that key waiting; on PGlite a hold over `PGLITE_LOCK_WARN_MS` (default 60 s) is logged with
 * where the lock was taken.
 */
export async function withOrgLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (process.env.DB_DRIVER === "pglite") return withProcessLock(key, fn);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    return fn();
  });
}

/** The tail of each key's queue. On `globalThis` so `next dev`'s module reloads share one map. */
const globalForLocks = globalThis as typeof globalThis & { __controlclawOrgLocks?: Map<string, Promise<void>> };
const tails = (globalForLocks.__controlclawOrgLocks ??= new Map());

async function withProcessLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  // Where it was taken, while the caller is still on the stack (before the first await).
  const from = new Error().stack?.split("\n").slice(2, 5).join("\n");
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => mine);
  tails.set(key, tail);
  await previous;
  const limit = envMs("PGLITE_LOCK_WARN_MS", 60_000);
  const warn = limit > 0 ? setTimeout(() => console.warn(`[pglite] lock ${key} held for over ${limit} ms; later callers of this key wait\n${from ?? ""}`), limit).unref() : undefined;
  try {
    return await fn();
  } finally {
    clearTimeout(warn);
    release();
    // The last holder clears its key, so the map does not grow with every organization.
    if (tails.get(key) === tail) tails.delete(key);
  }
}
