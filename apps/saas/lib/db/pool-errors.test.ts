/**
 * An idle connection that the server drops must not crash the process. Production, 2026-11-13:
 * Neon closed connections server-side and two Vercel instances logged an uncaught
 * "Connection terminated unexpectedly", because the pool had no `error` listener.
 *
 * No database is needed: neither pool connects until the first query.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx -r ./scripts/server-only-shim.cjs lib/db/pool-errors.test.ts
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Pool } from "pg";
import { logPoolErrors, pool } from "./index";

let fails = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fails++;
    console.log(`  ❌ ${name}: ${(err as Error).message}`);
  }
}

/** Emits an error on the pool and returns what was logged; throws if nothing listened. */
function emitAndCapture(target: { emit(event: string, ...args: unknown[]): boolean }, message: string) {
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    target.emit("error", new Error(message));
  } finally {
    console.warn = warn;
  }
  return logged.join("\n");
}

const SECRET_URL = "postgres://user:hunter2@localhost:5432/db";

async function main() {
  console.log("postgres pool errors");

  await check("the app's pool has an error listener", () => {
    assert.ok(pool.listenerCount("error") > 0);
  });

  await check("a dropped connection on a pg pool is logged, not thrown", async () => {
    const p = new Pool({ connectionString: SECRET_URL });
    logPoolErrors(p);
    const logged = emitAndCapture(p, "Connection terminated unexpectedly");
    assert.match(logged, /Connection terminated unexpectedly/);
    assert.doesNotMatch(logged, /hunter2/);
    await p.end();
  });

  await check("a client checked out of the pool has a listener too, and logs no secret", async () => {
    const p = new Pool({ connectionString: SECRET_URL });
    logPoolErrors(p);
    const client = new EventEmitter();
    p.emit("connect", client);
    const logged = emitAndCapture(client, "Connection terminated unexpectedly");
    assert.match(logged, /a connection in use failed: Connection terminated unexpectedly/);
    assert.doesNotMatch(logged, /hunter2/);
    await p.end();
  });

  await (pool as Pool).end();

  if (fails > 0) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
}

void main();
