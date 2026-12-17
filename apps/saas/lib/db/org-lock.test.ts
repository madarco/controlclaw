/**
 * `withOrgLock` on PGlite: the in-process lock per key (lib/db/org-lock.ts). No database is opened.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx -r ./scripts/server-only-shim.cjs lib/db/org-lock.test.ts
 */
import assert from "node:assert/strict";

process.env.DB_DRIVER = "pglite";
process.env.PGLITE_DIR = "memory://";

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
  const { withOrgLock } = await import("./org-lock");

  await check("two holders of one key run one after the other, in order", async () => {
    const order: string[] = [];
    const run = (name: string, ms: number) =>
      withOrgLock("billing-sync:org-a", async () => {
        order.push(`${name} in`);
        await sleep(ms);
        order.push(`${name} out`);
        return name;
      });
    const results = await Promise.all([run("a", 80), run("b", 10), run("c", 10)]);
    assert.deepEqual(results, ["a", "b", "c"]);
    assert.deepEqual(order, ["a in", "a out", "b in", "b out", "c in", "c out"]);
  });

  await check("different keys do not wait for each other", async () => {
    const order: string[] = [];
    await Promise.all([
      withOrgLock("billing-sync:org-a", async () => {
        await sleep(80);
        order.push("a");
      }),
      withOrgLock("billing-sync:org-b", async () => {
        order.push("b");
      }),
    ]);
    assert.deepEqual(order, ["b", "a"]);
  });

  await check("a holder that throws lets the next one in, and the error reaches its caller", async () => {
    const failed = withOrgLock("billing-expiry:org-a", async () => {
      throw new Error("stripe said no");
    });
    const next = withOrgLock("billing-expiry:org-a", async () => "ran");
    await assert.rejects(failed, /stripe said no/);
    assert.equal(await next, "ran");
  });

  await check("a key with nobody waiting is forgotten", async () => {
    await withOrgLock("billing-sync:org-c", async () => {});
    const map = (globalThis as { __controlclawOrgLocks?: Map<string, unknown> }).__controlclawOrgLocks;
    assert.equal(map?.has("billing-sync:org-c"), false);
  });

  await check("a hold longer than PGLITE_LOCK_WARN_MS is logged with the key", async () => {
    process.env.PGLITE_LOCK_WARN_MS = "50";
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => void warned.push(args.join(" "));
    try {
      await withOrgLock("billing-sync:org-slow", () => sleep(120));
      assert.match(warned.join("\n"), /lock billing-sync:org-slow held for over 50 ms/);
    } finally {
      console.warn = warn;
      delete process.env.PGLITE_LOCK_WARN_MS;
    }
  });

  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

void main();
