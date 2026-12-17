/**
 * One more try on a deadlock or a serialization failure, and nothing else (Sentry 7858671138).
 *
 * No database is needed: the errors are built the way Drizzle and pg build them.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx -r ./scripts/server-only-shim.cjs lib/db/retry.test.ts
 */
import assert from "node:assert/strict";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { retryOnTransientPgError, transientPgError } from "./retry";

let fails = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fails++;
    console.log(`  ❌ ${name}: ${(err as Error).message}`);
  }
}

const DETAIL = "Process 101 waits for ShareLock on transaction 9; blocked by process 202.\nProcess 202 waits for ShareLock on transaction 8; blocked by process 101.";
function pgError(code: string) {
  return Object.assign(new Error(code === "40P01" ? "deadlock detected" : "some error"), { code, detail: DETAIL });
}
function drizzle(code: string) {
  return new DrizzleQueryError('update "vm" set "disk_state" = $1', ["secret-param"], pgError(code));
}

/** Runs `fn` with console.warn captured; returns what was logged. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T | Error; logged: string }> {
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  try {
    return { result: await fn(), logged: logged.join("\n") };
  } catch (err) {
    return { result: err as Error, logged: logged.join("\n") };
  } finally {
    console.warn = warn;
  }
}

const noWait = { sleep: async () => {} };

async function main() {
  console.log("db retry — deadlocks and serialization failures");

  await check("finds 40P01 under Drizzle's wrapper, with the detail", () => {
    assert.deepEqual(transientPgError(drizzle("40P01")), { code: "40P01", detail: DETAIL });
  });

  await check("finds it under a second wrapper too", () => {
    const wrapped = new Error("Failed to record", { cause: drizzle("40001") });
    assert.equal(transientPgError(wrapped)?.code, "40001");
  });

  await check("anything else is not transient", () => {
    assert.equal(transientPgError(drizzle("23505")), null);
    assert.equal(transientPgError(new Error("boom")), null);
    assert.equal(transientPgError("40P01"), null);
    assert.equal(transientPgError(null), null);
  });

  await check("a deadlock is retried once, and the second try's result is returned", async () => {
    let calls = 0;
    const waits: number[] = [];
    const { result, logged } = await quietly(() =>
      retryOnTransientPgError("disk", async () => {
        calls++;
        if (calls === 1) throw drizzle("40P01");
        return "ok";
      }, { sleep: async (ms) => void waits.push(ms) }),
    );
    assert.equal(result, "ok");
    assert.equal(calls, 2);
    assert.equal(waits.length, 1);
    assert.ok(waits[0]! >= 50 && waits[0]! <= 250, `waited ${waits[0]}ms`);
    assert.ok(logged.includes("40P01") && logged.includes("blocked by process 202"), "the code and detail are logged");
    assert.ok(!logged.includes("secret-param"), "the parameters are not logged");
  });

  await check("a second deadlock is thrown to the caller", async () => {
    let calls = 0;
    const { result } = await quietly(() =>
      retryOnTransientPgError("disk", async () => {
        calls++;
        throw drizzle("40P01");
      }, noWait),
    );
    assert.equal(calls, 2);
    assert.ok(result instanceof DrizzleQueryError);
    assert.equal(transientPgError(result)?.code, "40P01");
  });

  await check("any other error is thrown at once, without a retry", async () => {
    let calls = 0;
    const { result } = await quietly(() =>
      retryOnTransientPgError("disk", async () => {
        calls++;
        throw drizzle("23505");
      }, noWait),
    );
    assert.equal(calls, 1);
    assert.ok(result instanceof DrizzleQueryError);
  });

  await check("no error, one call", async () => {
    let calls = 0;
    assert.equal(await retryOnTransientPgError("disk", async () => ++calls, noWait), 1);
  });

  if (fails > 0) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
}

main();
