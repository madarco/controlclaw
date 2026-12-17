/**
 * `withOrgLock` against the database the suite runs on (Postgres, or PGlite with `--pglite`): a
 * second holder of a key waits for the first, even when it starts while the first is idle inside
 * `fn` (the moment its connection could be handed to someone else). Other keys do not wait.
 *
 * Production runs the same driver (node-postgres); lib/db/pool.test.ts checks how the pool is built there.
 *
 * Run: node scripts/run-tests.mjs db lib/db/org-lock.e2e.test.ts
 */
import assert from "node:assert/strict";
import { pool } from "./index";
import { withOrgLock } from "./org-lock";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  console.log("org lock");
  const key = `org-lock-test:${Date.now()}`;

  await check("a second holder that starts while the first is inside fn waits for it", async () => {
    const log: string[] = [];
    const hold = (name: string) =>
      withOrgLock(key, async () => {
        log.push(`${name} in`);
        await sleep(300);
        log.push(`${name} out`);
      });
    const a = hold("A");
    await sleep(100);
    const b = hold("B");
    await Promise.all([a, b]);
    assert.deepEqual(log, ["A in", "A out", "B in", "B out"]);
  });

  await check("another key does not wait", async () => {
    const log: string[] = [];
    const a = withOrgLock(`${key}:a`, async () => {
      await sleep(300);
      log.push("a out");
    });
    await sleep(50);
    await withOrgLock(`${key}:b`, async () => void log.push("b ran"));
    await a;
    assert.deepEqual(log, ["b ran", "a out"]);
  });

  await check("a holder that throws lets the next one in", async () => {
    await assert.rejects(withOrgLock(key, async () => Promise.reject(new Error("boom"))), /boom/);
    assert.equal(await withOrgLock(key, async () => "ran"), "ran");
  });

  await (pool as { end(): Promise<void> }).end();
  if (fails > 0) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
}

void main();
