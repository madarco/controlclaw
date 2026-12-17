/**
 * The local job runner against the real database (docs/features/background-jobs.md): retries, a
 * sleep that outlives the process, a run left by a process that died, concurrency per key, the
 * failure handler, a singleton, an event sent twice, and shutdown.
 *
 * Every job here has an id starting with this run's prefix, and each runner only takes its own jobs,
 * so the app's rows (and a dev server running the local runner) are never touched.
 */
import assert from "node:assert/strict";
import { like, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { job } from "@/lib/db/schema/jobs";
import type { JobDefinition, JobHandler, JobOptions } from "@/lib/jobs";
import { enqueueLocalJobs } from "./queue.server";
import { LocalJobRunner } from "./runner.server";

const PREFIX = `t${cuid().slice(0, 8)}-`;
const defs = new Map<string, JobDefinition>();
function define(name: string, options: Omit<JobOptions, "id">, handler: JobHandler<any>): string {
  const id = PREFIX + name;
  defs.set(id, { id, event: `test/${id}`, options: { id, ...options }, handler: handler as JobDefinition["handler"] });
  return id;
}
const send = (id: string, data: Record<string, unknown> = {}, eventId?: string) => enqueueLocalJobs([{ name: `test/${id}`, data, id: eventId }], { definitions: defs });
const runner = (opts: { heartbeatMs?: number; retryDelayMs?: number; leaseMs?: number } = {}) =>
  new LocalJobRunner({
    owner: `${PREFIX}${cuid().slice(0, 6)}`,
    definitions: async () => defs,
    pollMs: 50,
    leaseMs: opts.leaseMs ?? 2_000,
    heartbeatMs: opts.heartbeatMs ?? 300,
    retryDelayMs: () => opts.retryDelayMs ?? 50,
  });
const rowsOf = (id: string) => db.select().from(job).where(eq(job.functionId, id));
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, check: () => Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(25);
  }
}
const settled = (id: string, n = 1) =>
  until(`${id} to settle`, async () => {
    const rows = await rowsOf(id);
    return rows.length >= n && rows.every((r) => ["completed", "failed", "cancelled", "skipped"].includes(r.state)) ? rows : null;
  });

// --- the jobs -----------------------------------------------------------------------------------
const count: Record<string, number> = {};
const bump = (k: string) => (count[k] = (count[k] ?? 0) + 1);

const RETRY = define("retry", { retries: 2 }, async ({ step }) => {
  await step.run("a", async () => bump("retry.a"));
  return step.run("b", async () => {
    if (bump("retry.b") < 3) throw new Error("not yet");
    return { ok: true, at: new Date(0) };
  });
});

const failures: Array<{ runId: string; message: string; eventName: string }> = [];
const FAIL = define(
  "fail",
  { retries: 1, onFailure: async ({ event, error }) => void failures.push({ runId: event.data.run_id, message: error.message, eventName: event.data.event.name }) },
  async ({ step }) => step.run("always", async () => {
    bump("fail.always");
    throw new Error("broken");
  }),
);

const CAUGHT = define("caught", { retries: 0 }, async ({ step }) => {
  try {
    await step.run("bad", async () => {
      throw new Error("bad step");
    });
  } catch (error) {
    return step.run("recover", async () => `recovered from ${(error as Error).message}`);
  }
});

const SLEEPY = define("sleepy", { retries: 0 }, async ({ step }) => {
  await step.run("before", async () => bump("sleepy.before"));
  await step.sleep("nap", "1500ms");
  return step.run("after", async () => Date.now());
});

const CANCELME = define("cancelme", { retries: 0 }, async ({ step }) => {
  await step.sleep("nap", "600ms");
  return step.run("after", async () => bump("cancelme.after"));
});

// The shape of `update-org-boxes` waiting for its agents: branches side by side, each a step, a
// sleep and a step. No retries, so a branch taken for a half-done step would fail the run.
const PARALLEL = define("parallel", { retries: 0 }, async ({ step }) =>
  Promise.all(
    [300, 600, 900].map(async (ms, i) => {
      await step.run(`before-${i}`, async () => bump(`parallel.before.${i}`));
      await step.sleep(`nap-${i}`, ms);
      return step.run(`after-${i}`, async () => bump(`parallel.after.${i}`));
    }),
  ),
);

// A handler that catches everything around its sleep and its steps, as `runFinishBrainDelete` does.
// A stop or a retry must never reach that catch.
const CATCHER = define("catcher", { retries: 0 }, async ({ step }) => {
  try {
    await step.run("before", async () => bump("catcher.before"));
    await step.sleep("nap", "800ms");
  } catch {
    bump("catcher.caught");
    await step.run("put-back", async () => bump("catcher.put-back"));
  }
  return step.run("after", async () => bump("catcher.after"));
});
let flakyFailed = false;
const RETRY_CATCH = define("retrycatch", { retries: 1 }, async ({ step }) => {
  try {
    return await step.run("flaky", async () => {
      if (!flakyFailed) {
        flakyFailed = true;
        throw new Error("once");
      }
      return "fine";
    });
  } catch {
    bump("retrycatch.caught");
    return "caught";
  }
});

// A sleeping branch beside a step in progress, as `update-org-boxes` has them at a shutdown.
const BRANCHES = define("branches", { retries: 0 }, async ({ event, step }) => {
  await Promise.all([
    step.sleep("short", "200ms"),
    step.run("slow", async () => {
      bump(`branches.slow.${event.data.n}`);
      await delay(600);
    }),
  ]);
  return step.run("end", async () => bump(`branches.end.${event.data.n}`));
});

// A step long enough for the test to take the row away from under it.
const PAUSE = define("pause", { retries: 1 }, async ({ step }) => {
  await step.run("long", async () => {
    bump("pause.long");
    await delay(800);
  });
  return step.run("after", async () => bump("pause.after"));
});

// Limit 1 per key, and a first try that fails: the newer run of the key waits for the retry.
const order: string[] = [];
let firstTry = true;
const KEEP_PLACE = define("keepplace", { retries: 1, concurrency: { key: "event.data.org", limit: 1 } }, async ({ event, step }) =>
  step.run("work", async () => {
    order.push(`start ${event.data.n}`);
    if (event.data.n === "old" && firstTry) {
      firstTry = false;
      throw new Error("first try");
    }
    await delay(100);
    order.push(`end ${event.data.n}`);
  }),
);

// One branch fails with a retry left while the other is in a step longer than the lease: the run
// keeps its lease until that step ends and is saved, and is not taken as interrupted meanwhile.
let siblingFailed = false;
const SIBLING = define("sibling", { retries: 1 }, async ({ step }) =>
  Promise.all([
    step.run("fails-once", async () => {
      if (!siblingFailed) {
        siblingFailed = true;
        throw new Error("once");
      }
      return "ok";
    }),
    step.run("longer-than-lease", async () => {
      bump("sibling.long");
      await delay(1_500);
      return "done";
    }),
  ]),
);

// Two runs of one key sent together (one insert, one created_at): whichever starts first keeps its
// place through its retry.
let tieFirstTry = true;
const tieOrder: string[] = [];
const TIE = define("tie", { retries: 1, concurrency: { key: "event.data.org", limit: 1 } }, async ({ event, step }) =>
  step.run("work", async () => {
    tieOrder.push(`start ${event.data.n}`);
    if (tieFirstTry) {
      tieFirstTry = false;
      throw new Error("first try");
    }
    await delay(100);
    tieOrder.push(`end ${event.data.n}`);
  }),
);

// `timeouts.finish` ends the run on time, though its step goes on in the background.
const LONGRUN = define("longrun", { retries: 0, timeouts: { finish: "300ms" } }, async ({ step }) => {
  await step.run("slow", async () => {
    bump("longrun.slow");
    await delay(1_200);
  });
  return step.run("after", async () => bump("longrun.after"));
});

// The handler returns while a step it did not wait for is still going; a shutdown then must not
// turn the finished run into a hand-back.
const RETURNS_EARLY = define("returnsearly", { retries: 0 }, async ({ step }) => {
  void step.run("background", async () => {
    bump("returnsearly.background");
    await delay(500);
  });
  return "returned";
});

const RESUME = define("resume", { retries: 1 }, async ({ step }) => {
  const first = await step.run("first", async () => bump("resume.first"));
  const second = await step.run("second", async () => bump("resume.second"));
  return { first, second };
});

const failedMidStep: string[] = [];
const NORETRY = define("noretry", { retries: 0, onFailure: async ({ event }) => void failedMidStep.push(event.data.run_id) }, async ({ step }) =>
  step.run("half-done", async () => bump("noretry.step")),
);

const live: Record<string, number> = {};
const peak: Record<string, number> = {};
let peakAll = 0;
const QUEUE = define("queue", { retries: 0, concurrency: { key: "event.data.org", limit: 1 } }, async ({ event, step }) =>
  step.run("work", async () => {
    const org = event.data.org as string;
    live[org] = (live[org] ?? 0) + 1;
    peak[org] = Math.max(peak[org] ?? 0, live[org]);
    peakAll = Math.max(peakAll, Object.values(live).reduce((a, b) => a + b, 0));
    await delay(200);
    live[org] -= 1;
  }),
);

let releaseSingleton: () => void = () => {};
const SINGLE = define("single", { retries: 0, singleton: { key: "event.data.org", mode: "skip" } }, async ({ step }) =>
  step.run("hold", async () => {
    bump("single.hold");
    await new Promise<void>((r) => (releaseSingleton = r));
  }),
);

const RACE = define("race", { retries: 0, singleton: { key: "event.data.org", mode: "skip" } }, async ({ step }) =>
  step.run("work", async () => {
    bump("race.work");
    await delay(100);
  }),
);

const ONCE = define("once", { retries: 0 }, async ({ step }) => step.run("x", async () => bump("once.x")));

const SLOWSTEP = define("slowstep", { retries: 0 }, async ({ step }) => {
  await step.run("slow", async () => {
    bump("slowstep.slow");
    await delay(400);
  });
  return step.run("next", async () => bump("slowstep.next"));
});

const CHILD = define("child", { retries: 0 }, async ({ event, step }) => step.run("got", async () => event.data.from));
const PARENT = define("parent", { retries: 0 }, async ({ step }) => step.sendEvent("tell-child", { name: `test/${CHILD}`, data: { from: "parent" } }));

// --- the cases ----------------------------------------------------------------------------------
async function main() {
  const r1 = runner();
  await r1.start();
  try {
    // Retries: the failing step runs again, the one before it does not; the saved result went through JSON.
    await send(RETRY);
    const [retried] = await settled(RETRY);
    assert.equal(retried.state, "completed");
    assert.deepEqual(retried.result, { ok: true, at: "1970-01-01T00:00:00.000Z" });
    assert.equal(count["retry.a"], 1);
    assert.equal(count["retry.b"], 3);
    assert.equal(retried.starts, 3);
    assert.equal(retried.attempts, 0);

    // Out of retries: failed, `onFailure` once with the run's id, two tries in all.
    await send(FAIL);
    const [failed] = await settled(FAIL);
    assert.equal(failed.state, "failed");
    assert.match(failed.error ?? "", /broken/);
    assert.equal(count["fail.always"], 2);
    await until("onFailure", async () => failures.length === 1);
    assert.deepEqual(failures[0], { runId: failed.id, message: "broken", eventName: `test/${FAIL}` });

    // A step error the handler catches does not fail the run.
    await send(CAUGHT);
    const [caught] = await settled(CAUGHT);
    assert.equal(caught.state, "completed");
    assert.equal(caught.result, "recovered from bad step");

    // Concurrency: one at a time per key, different keys side by side.
    await enqueueLocalJobs(
      ["a", "a", "a", "b"].map((org) => ({ name: `test/${QUEUE}`, data: { org } })),
      { definitions: defs },
    );
    await settled(QUEUE, 4);
    assert.equal(peak.a, 1, "two runs of one key overlapped");
    assert.equal(peak.b, 1);
    assert.ok(peakAll >= 2, "different keys did not run side by side");

    // The same event id twice: one row, one run, the same id back.
    const first = await send(ONCE, {}, "same-event");
    const second = await send(ONCE, {}, "same-event");
    assert.deepEqual(first.ids, ["same-event"]);
    assert.deepEqual(second.ids, ["same-event"]);
    await settled(ONCE);
    await delay(200);
    assert.equal((await rowsOf(ONCE)).length, 1);
    assert.equal(count["once.x"], 1);

    // Singleton: a second run with the same key while the first holds it is skipped.
    await send(SINGLE, { org: "s" });
    await until("the singleton to start", async () => count["single.hold"] === 1);
    await send(SINGLE, { org: "s" });
    await until("the second singleton to be skipped", async () => (await rowsOf(SINGLE)).some((r) => r.state === "skipped"));
    releaseSingleton();
    const singles = await settled(SINGLE, 2);
    assert.deepEqual(singles.map((r) => r.state).sort(), ["completed", "skipped"]);
    assert.equal(count["single.hold"], 1);

    // A sleeping run set to `cancelled` by hand stays cancelled and runs nothing more.
    await send(CANCELME);
    const sleeping = await until("the run to sleep", async () => (await rowsOf(CANCELME)).find((r) => r.state === "sleeping"));
    await db.update(job).set({ state: "cancelled" }).where(eq(job.id, sleeping.id));
    await delay(900);
    const [cancelled] = await rowsOf(CANCELME);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.owner, null);
    assert.equal(count["cancelme.after"], undefined);

    // Two runs with one singleton key taken back to back: one runs, one is skipped, never both skipped.
    await enqueueLocalJobs([{ name: `test/${RACE}`, data: { org: "r" } }, { name: `test/${RACE}`, data: { org: "r" } }], { definitions: defs });
    const raced = await settled(RACE, 2);
    assert.deepEqual(raced.map((r) => r.state).sort(), ["completed", "skipped"]);
    assert.equal(count["race.work"], 1);

    // Steps and sleeps side by side in one run: the row is `sleeping` only while every branch sleeps,
    // and the run completes with each step once.
    await send(PARALLEL);
    const [together] = await settled(PARALLEL);
    assert.equal(together.state, "completed", together.error ?? "");
    assert.deepEqual(together.result, [1, 1, 1]);
    assert.equal(together.starts, 1);
    for (const i of [0, 1, 2]) assert.equal(count[`parallel.before.${i}`], 1);

    // A step that sends an event starts the job it names.
    await send(PARENT);
    await settled(PARENT);
    const [child] = await settled(CHILD);
    assert.equal(child.result, "parent");
  } finally {
    await r1.stop(1_000);
  }

  // A sleep outlives the process: stopped mid-sleep, the row waits for its wake-up time, and the next
  // process finishes it without running the step before the sleep again.
  {
    const a = runner();
    await a.start();
    const sentAt = Date.now();
    await send(SLEEPY);
    const asleep = await until("the run to sleep", async () => (await rowsOf(SLEEPY)).find((r) => r.state === "sleeping"));
    const wake = asleep.runAfter.getTime();
    assert.ok(wake >= sentAt + 1_400, "the wake-up time is saved");
    await a.stop(1_000);
    const [handedBack] = await rowsOf(SLEEPY);
    assert.equal(handedBack.state, "queued");
    assert.equal(handedBack.owner, null);
    assert.equal(handedBack.runAfter.getTime(), wake, "the wake-up time is kept");

    const b = runner();
    await b.start();
    try {
      const [done] = await settled(SLEEPY);
      assert.equal(done.state, "completed");
      assert.ok((done.result as number) >= wake, "woke no earlier than planned");
      assert.equal(count["sleepy.before"], 1, "the step before the sleep ran once");
    } finally {
      await b.stop(1_000);
    }
  }

  // Stopped while its branches sleep side by side, the run is handed back with the earliest wake-up
  // and finished by the next process, each step once.
  {
    for (const k of Object.keys(count)) if (k.startsWith("parallel.")) delete count[k];
    const a = runner();
    await a.start();
    await send(PARALLEL, {}, "parallel-restart");
    await until("all three branches asleep", async () => (await rowsOf(PARALLEL)).find((r) => r.eventId === "parallel-restart" && r.state === "sleeping" && Object.keys(r.steps).filter((k) => k.startsWith("nap-")).length === 3));
    await a.stop(1_000);
    const handed = (await rowsOf(PARALLEL)).find((r) => r.eventId === "parallel-restart")!;
    assert.equal(handed.state, "queued");
    const b = runner();
    await b.start();
    try {
      const done = await until("the parallel run to finish", async () => (await rowsOf(PARALLEL)).find((r) => r.eventId === "parallel-restart" && r.state === "completed"));
      assert.equal(done.starts, 2);
      for (const i of [0, 1, 2]) {
        assert.equal(count[`parallel.before.${i}`], 1, `before-${i} ran once`);
        assert.equal(count[`parallel.after.${i}`], 1, `after-${i} ran once`);
      }
    } finally {
      await b.stop(1_000);
    }
  }

  // A: a stop is not an error the handler can catch. Stopped in its sleep, the run is handed back
  // with its catch never run, and the next process finishes it.
  {
    const a = runner();
    await a.start();
    await send(CATCHER);
    await until("the catcher to sleep", async () => (await rowsOf(CATCHER)).find((r) => r.state === "sleeping"));
    await a.stop(1_000);
    assert.equal((await rowsOf(CATCHER))[0].state, "queued");
    const b = runner();
    await b.start();
    try {
      const [done] = await settled(CATCHER);
      assert.equal(done.state, "completed");
      assert.equal(count["catcher.caught"], undefined, "the handler's catch never saw the stop");
      assert.equal(count["catcher.put-back"], undefined);
      assert.equal(count["catcher.before"], 1);
      assert.equal(count["catcher.after"], 1);
      // A failure with retries left is retried; the handler's catch does not see it either.
      await send(RETRY_CATCH);
      const [retried] = await settled(RETRY_CATCH);
      assert.equal(retried.result, "fine");
      assert.equal(count["retrycatch.caught"], undefined);
    } finally {
      await b.stop(1_000);
    }
  }

  // B: at a shutdown the step in progress in one branch finishes and is saved before the row is handed
  // back, though the other branch was asleep; the next process does not run it again. Cut off by the
  // grace time, the run is interrupted instead, and with no retries it fails.
  {
    const a = runner();
    await a.start();
    await send(BRANCHES, { n: 1 }, "branches-1");
    await until("the slow step to start", async () => count["branches.slow.1"] === 1);
    await a.stop(3_000);
    const [handed] = (await rowsOf(BRANCHES)).filter((r) => r.eventId === "branches-1");
    assert.equal(handed.state, "queued");
    assert.ok("slow" in handed.steps, "the step in progress was saved");
    const b = runner();
    await b.start();
    try {
      await until("branches-1 to finish", async () => (await rowsOf(BRANCHES)).find((r) => r.eventId === "branches-1" && r.state === "completed"));
      assert.equal(count["branches.slow.1"], 1, "the saved step did not run again");
      assert.equal(count["branches.end.1"], 1);
    } finally {
      await b.stop(1_000);
    }

    const c = runner();
    await c.start();
    await send(BRANCHES, { n: 2 }, "branches-2");
    await until("the second slow step to start", async () => count["branches.slow.2"] === 1);
    await c.stop(100);
    const [cut] = (await rowsOf(BRANCHES)).filter((r) => r.eventId === "branches-2");
    assert.equal(cut.state, "running", "cut off in a step: left to be taken as interrupted");
    assert.equal(cut.owner, null);
    await delay(700); // the cut-off step ends in the background; its save is refused
    const d = runner();
    await d.start();
    try {
      const failedRun = await until("branches-2 to fail", async () => (await rowsOf(BRANCHES)).find((r) => r.eventId === "branches-2" && r.state === "failed"));
      assert.match(failedRun.error ?? "", /stopped in the middle/);
      assert.equal(count["branches.end.2"], undefined);
    } finally {
      await d.stop(1_000);
    }
  }

  // C: a process that paused past its lease and took its own row again runs it once: the stale
  // execution's save is refused and it stops.
  {
    const a = runner({ heartbeatMs: 60_000 });
    await a.start();
    await send(PAUSE);
    await until("the long step to start", async () => count["pause.long"] === 1);
    await db.update(job).set({ lockedUntil: new Date(Date.now() - 1_000) }).where(eq(job.functionId, PAUSE));
    try {
      const [done] = await settled(PAUSE);
      assert.equal(done.state, "completed");
      assert.equal(done.starts, 2);
      await delay(900); // the stale execution's step has ended by now
      assert.equal(count["pause.long"], 2, "taken again as interrupted, the step ran a second time");
      assert.equal(count["pause.after"], 1, "the rest of the run ran once");
      assert.equal((await rowsOf(PAUSE))[0].state, "completed");
    } finally {
      await a.stop(1_000);
    }
  }

  // D: a run waiting for its retry keeps its place: the newer run of its key starts after it.
  {
    const a = runner({ retryDelayMs: 400 });
    await a.start();
    try {
      await send(KEEP_PLACE, { org: "k", n: "old" });
      await until("the first try to fail", async () => (await rowsOf(KEEP_PLACE)).some((r) => r.attempts === 1));
      await send(KEEP_PLACE, { org: "k", n: "new" });
      await settled(KEEP_PLACE, 2);
      assert.deepEqual(order, ["start old", "start old", "end old", "start new", "end new"]);
    } finally {
      await a.stop(1_000);
    }
  }

  // Review fixes on the same runner settings.
  {
    const a = runner({ leaseMs: 600, heartbeatMs: 150, retryDelayMs: 300 });
    await a.start();
    try {
      // A stopped run with a step still going keeps its lease.
      await send(SIBLING);
      const [sib] = await settled(SIBLING);
      assert.equal(sib.state, "completed", sib.error ?? "");
      assert.equal(sib.starts, 2, "taken twice: the first try and the retry, never as interrupted");
      assert.equal(count["sibling.long"], 1, "the long step was saved before the retry and not run again");

      // Sent together, same created_at: the one that started keeps its place.
      await enqueueLocalJobs([{ name: `test/${TIE}`, data: { org: "t", n: "x" } }, { name: `test/${TIE}`, data: { org: "t", n: "y" } }], { definitions: defs });
      await settled(TIE, 2);
      const first = tieOrder[0].split(" ")[1];
      const second = first === "x" ? "y" : "x";
      assert.deepEqual(tieOrder, [`start ${first}`, `start ${first}`, `end ${first}`, `start ${second}`, `end ${second}`]);

      // A queue is not held by an older half-done run of a job nobody defines.
      await db.insert(job).values({
        id: cuid(),
        functionId: `${PREFIX}ghost`,
        eventName: "test/ghost",
        eventId: cuid(),
        data: {},
        state: "queued",
        starts: 1,
        concurrencyKey: "fn:ghostly",
        concurrencyLimit: 1,
        createdAt: new Date(Date.now() - 60_000),
      });
      const ghostKeyed = define("ghostkeyed", { retries: 0 }, async ({ step }) => step.run("x", async () => "ran"));
      await a.stop(500);
      const b = runner();
      await b.start();
      try {
        const [row] = await db
          .insert(job)
          .values({ id: cuid(), functionId: ghostKeyed, eventName: `test/${ghostKeyed}`, eventId: cuid(), data: {}, concurrencyKey: "fn:ghostly", concurrencyLimit: 1 })
          .returning();
        b.poke();
        const done = await until("the keyed run to finish", async () => (await rowsOf(ghostKeyed)).find((r) => r.id === row.id && r.state === "completed"));
        assert.equal(done.result, "ran");

        // `timeouts.finish`: cancelled on time, and the step that outlived it is not saved.
        const t0 = Date.now();
        await send(LONGRUN);
        const [cancelled] = await settled(LONGRUN);
        assert.equal(cancelled.state, "cancelled");
        assert.ok(Date.now() - t0 < 1_100, "ended before its step did");
        await delay(1_300);
        const [after] = await rowsOf(LONGRUN);
        assert.equal(after.state, "cancelled");
        assert.ok(!("slow" in after.steps), "the late step's result was refused");
        assert.equal(count["longrun.after"], undefined);
      } finally {
        await b.stop(1_000);
      }
    } finally {
      await a.stop(500);
    }
  }

  // A handler that settled first keeps its outcome through a shutdown.
  {
    const a = runner();
    await a.start();
    await send(RETURNS_EARLY);
    await until("the background step to start", async () => count["returnsearly.background"] === 1);
    await a.stop(2_000);
    const [early] = await rowsOf(RETURNS_EARLY);
    assert.equal(early.state, "completed");
    assert.equal(early.result, "returned");
  }

  // A run left by a process that died (its lease ran out) is taken again as a new attempt; its
  // finished step is not rerun. A job with no retries fails instead of running a half-done step again.
  {
    const deadRun = (functionId: string, steps: Record<string, unknown>) => ({
      id: cuid(),
      functionId,
      eventName: `test/${functionId}`,
      eventId: cuid(),
      data: {},
      state: "running" as const,
      owner: "a-dead-process",
      lockedUntil: new Date(Date.now() - 1_000),
      starts: 1,
      steps,
    });
    await db.insert(job).values(deadRun(NORETRY, {}));
    await db.insert(job).values({
      id: cuid(),
      functionId: RESUME,
      eventName: `test/${RESUME}`,
      eventId: cuid(),
      data: {},
      state: "running",
      owner: "a-dead-process",
      lockedUntil: new Date(Date.now() - 1_000),
      starts: 1,
      steps: { first: { data: 41 } },
    });
    const c = runner();
    await c.start();
    try {
      const [resumed] = await settled(RESUME);
      assert.equal(resumed.state, "completed");
      assert.deepEqual(resumed.result, { first: 41, second: 1 });
      assert.equal(count["resume.first"], undefined, "the finished step did not run again");
      assert.equal(resumed.starts, 2);
      const [gaveUp] = await settled(NORETRY);
      assert.equal(gaveUp.state, "failed");
      assert.match(gaveUp.error ?? "", /stopped in the middle/);
      assert.equal(count["noretry.step"], undefined, "a half-done step of a job with no retries is not run again");
      assert.deepEqual(failedMidStep, [gaveUp.id]);
    } finally {
      await c.stop(1_000);
    }
  }

  // Shutdown: the step in progress finishes and is saved, no new step starts, and the next process
  // carries on from the step after it.
  {
    const d = runner();
    await d.start();
    await send(SLOWSTEP);
    await until("the slow step to start", async () => count["slowstep.slow"] === 1);
    await d.stop(2_000);
    const [handedBack] = await rowsOf(SLOWSTEP);
    assert.equal(handedBack.state, "queued");
    assert.ok("slow" in handedBack.steps, "the running step was saved");
    assert.equal(count["slowstep.next"], undefined, "no step started after the signal");
    const e = runner();
    await e.start();
    try {
      const [done] = await settled(SLOWSTEP);
      assert.equal(done.state, "completed");
      assert.equal(count["slowstep.slow"], 1);
      assert.equal(count["slowstep.next"], 1);
    } finally {
      await e.stop(1_000);
    }
  }
}

main()
  .then(() => console.log("local job runner: ok"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.delete(job).where(like(job.functionId, `${PREFIX}%`));
    process.exit();
  });
