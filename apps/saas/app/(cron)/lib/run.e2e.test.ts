/**
 * DB-backed test for the Vercel Cron runner (docs/ops/cron.md): the lease lets one run of a job in at
 * a time, a run Vercel killed frees the job when its lease runs out, failures answer 500 and still
 * let the lease go, and the route refuses every call without the right `CRON_SECRET`.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(cron)/lib/run.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { eq, like } from "drizzle-orm";
import { db } from "@/lib/db";
import { cronLease } from "@/lib/db/schema/cron";
import { acquireCronLease, releaseCronLease } from "./lease.server";
import { runCronJob, cronRoute } from "./run.server";
import type { CronJob } from "./jobs";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).stack}`);
  }
}

const PREFIX = `test-cron-${Date.now()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await check("two runs arriving together: one takes the lease", async () => {
    const job = `${PREFIX}-race`;
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => acquireCronLease(job, `owner-${i}`, 60_000)));
    assert.equal(results.filter(Boolean).length, 1);
  });

  await check("an expired lease is taken over; a live one is not; release only by its owner", async () => {
    const job = `${PREFIX}-expiry`;
    const t0 = new Date();
    assert.equal(await acquireCronLease(job, "a", 1_000, t0), true);
    assert.equal(await acquireCronLease(job, "b", 1_000, new Date(t0.getTime() + 500)), false);
    assert.equal(await acquireCronLease(job, "b", 1_000, new Date(t0.getTime() + 1_000)), true);
    await releaseCronLease(job, "a");
    assert.equal((await db.select().from(cronLease).where(eq(cronLease.job, job)))[0]?.owner, "b");
    await releaseCronLease(job, "b");
    assert.equal((await db.select().from(cronLease).where(eq(cronLease.job, job))).length, 0);
  });

  await check("a second call while the first runs is skipped, and the next one runs", async () => {
    const job = `${PREFIX}-overlap`;
    let runs = 0;
    const jobs: Record<string, CronJob> = {
      [job]: { schedule: "* * * * *", maxDuration: 60, title: "slow", run: async () => { runs++; await sleep(300); return { runs }; } },
    };
    const first = runCronJob(job, jobs);
    await sleep(50);
    const second = await runCronJob(job, jobs);
    assert.equal(second.status, 200);
    assert.equal(second.body.skipped, "Another run of this job is in progress.");
    const done = await first;
    assert.equal(done.status, 200);
    assert.deepEqual(done.body.result, { runs: 1 });
    assert.equal(runs, 1);
    // Released at the end, so the next tick runs.
    assert.equal((await runCronJob(job, jobs)).status, 200);
    assert.equal(runs, 2);
  });

  await check("a failing job answers 500 without its error, and lets the lease go", async () => {
    const job = `${PREFIX}-fail`;
    const jobs: Record<string, CronJob> = {
      [job]: { schedule: "* * * * *", maxDuration: 60, title: "fails", run: async () => { throw new Error("secret detail postgres://user:pw@host"); } },
    };
    const res = await runCronJob(job, jobs);
    assert.equal(res.status, 500);
    assert.doesNotMatch(JSON.stringify(res.body), /secret detail|postgres:/);
    assert.equal((await db.select().from(cronLease).where(eq(cronLease.job, job))).length, 0);
  });

  await check("steps: one that fails is named, the others still run, the run is a 500", async () => {
    const job = `${PREFIX}-steps`;
    const ran: string[] = [];
    const jobs: Record<string, CronJob> = {
      [job]: {
        schedule: "* * * * *",
        maxDuration: 60,
        title: "steps",
        run: ({ steps }) =>
          steps([
            ["a", async () => { ran.push("a"); return 1; }],
            ["b", async () => { ran.push("b"); throw new Error("boom"); }],
            ["c", async () => { ran.push("c"); return 3; }],
          ]),
      },
    };
    const res = await runCronJob(job, jobs);
    assert.equal(res.status, 500);
    assert.deepEqual(res.body.failedSteps, ["b"]);
    assert.deepEqual(res.body.result, { a: 1, b: { failed: true }, c: 3 });
    assert.deepEqual(ran, ["a", "b", "c"]);

    ran.length = 0;
    const stopping: Record<string, CronJob> = {
      [job]: { ...jobs[job], run: ({ steps }) => steps([["a", async () => { ran.push("a"); throw new Error("x"); }], ["b", async () => { ran.push("b"); }]], { stopOnError: true }) },
    };
    assert.equal((await runCronJob(job, stopping)).status, 500);
    assert.deepEqual(ran, ["a"]);
  });

  await check("steps not reached before the time runs out are named, not silently lost", async () => {
    const job = `${PREFIX}-budget`;
    const ran: string[] = [];
    // maxDuration 1 s: steps stop being started after half of it.
    const jobs: Record<string, CronJob> = {
      [job]: {
        schedule: "* * * * *",
        maxDuration: 1,
        title: "budget",
        run: ({ steps }) =>
          steps([
            ["slow", async () => { ran.push("slow"); await sleep(700); return 1; }],
            ["late-a", async () => { ran.push("late-a"); }],
            ["late-b", async () => { ran.push("late-b"); }],
          ]),
      },
    };
    const res = await runCronJob(job, jobs);
    assert.equal(res.status, 500);
    assert.deepEqual(ran, ["slow"]);
    assert.deepEqual(res.body.failedSteps, ["late-a", "late-b"]);
    assert.deepEqual(res.body.result, { slow: 1, "late-a": { skipped: "out of time" }, "late-b": { skipped: "out of time" } });
  });

  await check("an unknown or inherited job name is refused", async () => {
    assert.equal((await runCronJob("toString")).status, 500);
    assert.equal((await runCronJob("toString")).body.error, "Unknown job");
  });

  await check("the route: no secret set, wrong secret, right secret", async () => {
    const GET = cronRoute("prune-oauth-clients");
    const call = (authorization?: string) =>
      GET(new Request("http://localhost/api/cron/prune-oauth-clients", { headers: authorization ? { authorization } : {} }));
    const saved = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      assert.equal((await call("Bearer ")).status, 401);
      assert.equal((await call("Bearer undefined")).status, 401);
      process.env.CRON_SECRET = "right-secret-0123456789abcdef";
      assert.equal((await call()).status, 401);
      assert.equal((await call("Bearer wrong-secret-0123456789abcdef")).status, 401);
      const ok = await call("Bearer right-secret-0123456789abcdef");
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.job, "prune-oauth-clients");
      assert.equal(body.ok, true);
      assert.equal(typeof body.result.deleted, "number");
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = saved;
    }
  });

  await db.delete(cronLease).where(like(cronLease.job, `${PREFIX}%`));
  console.log(fails ? `\n${fails} check(s) failed` : "\nall cron runner checks passed");
  process.exit(fails ? 1 : 0);
}

main();
