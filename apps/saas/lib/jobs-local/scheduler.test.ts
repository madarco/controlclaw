/** The local cron timer picks the jobs due each minute, makes up late ticks, and never overlaps a job. No database. */
import assert from "node:assert/strict";
import type { CronJob } from "@/app/(cron)/lib/jobs";
import { CronScheduler } from "./scheduler.server";

const job = (schedule: string): CronJob => ({
  schedule,
  maxDuration: 60,
  title: schedule,
  run: async () => null,
});
const jobs = {
  every2: job("*/2 * * * *"),
  at5: job("5 * * * *"),
  nightly: job("15 3 * * *"),
};
const t = (iso: string) => Date.parse(iso);

async function main() {
  const calls: string[] = [];
  const holds = new Map<string, () => void>();
  const s = new CronScheduler(
    jobs,
    (name) => {
      calls.push(name);
      return new Promise<void>((r) => holds.set(name, r));
    },
    t("2026-12-02T03:03:30Z"),
  );

  assert.deepEqual(s.tick(t("2026-12-02T03:04:00.2Z")), ["every2"]);
  // The 03:04 run of every2 is still going at 03:06: skipped, not doubled.
  assert.deepEqual(s.tick(t("2026-12-02T03:05:00.2Z")), ["at5"]);
  assert.deepEqual(s.tick(t("2026-12-02T03:06:00.2Z")), []);
  await new Promise((r) => setTimeout(r, 0));
  holds.get("every2")!();
  await new Promise((r) => setTimeout(r, 0));
  // A late timer makes up the minutes it missed (03:07 to 03:16), but no more than five back.
  assert.deepEqual(s.tick(t("2026-12-02T03:16:00.2Z")), ["every2", "nightly"]);
  // The same minute twice runs nothing.
  await new Promise((r) => setTimeout(r, 0));
  holds.get("every2")!();
  holds.get("nightly")!();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(s.tick(t("2026-12-02T03:16:30Z")), []);
  await s.stop(10);

  // A sweep that hangs is let go after its time limit, logged, and the next tick runs it again.
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => void errors.push(String(args[0]));
  const hung: string[] = [];
  const h = new CronScheduler({ every2: job("*/2 * * * *") }, async (name) => {
    hung.push(name);
    await new Promise(() => {});
  }, t("2026-12-02T03:03:30Z"), { timeoutMs: () => 50 });
  assert.deepEqual(h.tick(t("2026-12-02T03:04:00.2Z")), ["every2"]);
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(errors.some((e) => /every2: still running after/.test(e)), "the hang is logged");
  assert.deepEqual(h.tick(t("2026-12-02T03:06:00.2Z")), ["every2"], "the next tick runs it again");
  await new Promise((r) => setTimeout(r, 120));
  // That one hangs too: with two late runs going, the job is not started a third time.
  assert.deepEqual(h.tick(t("2026-12-02T03:08:00.2Z")), []);
  assert.equal(hung.length, 2);
  await h.stop(10);

  // An invalid schedule is left out at start, with an error; the other jobs still run.
  errors.length = 0;
  const v = new CronScheduler({ broken: job("0 0 * * MON"), every2: job("*/2 * * * *") }, async () => null, t("2026-12-02T03:03:30Z"));
  console.error = realError;
  assert.ok(errors.some((e) => /broken: schedule "0 0 \* \* MON" is not valid/.test(e)));
  assert.deepEqual(v.tick(t("2026-12-02T03:04:00.2Z")), ["every2"]);
  await v.stop(10);
  console.log("cron scheduler: ok");
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
