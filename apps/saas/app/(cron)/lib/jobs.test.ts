/**
 * The job list, vercel.json, the route files and Inngest agree (docs/ops/cron.md). No database.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CRON_JOBS, CRON_JOB_NAMES, cronJobsMarkdown, vercelCrons } from "./jobs";
import { routeDirs, routeFile, routeSource } from "../../../scripts/cron";

const APP = join(__dirname, "../../..");

/** A five-field cron expression Vercel accepts: numbers, ranges, lists and steps; no names, no `L`/`W`/`?`. */
function validSchedule(expr: string): boolean {
  const fields = expr.split(" ");
  if (fields.length !== 5) return false;
  const bounds: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return fields.every((field, i) => {
    const [lo, hi] = bounds[i];
    return field.split(",").every((part) => {
      const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
      if (!m) return false;
      const nums = [m[2], m[3]].filter(Boolean).map(Number);
      if (nums.some((n) => n < lo || n > hi)) return false;
      if (m[4] !== undefined && Number(m[4]) < 1) return false;
      return true;
    });
  });
}
for (const bad of ["* * * *", "*/0 * * * *", "60 * * * *", "0 24 * * *", "0 0 * * MON", "@hourly"]) assert.equal(validSchedule(bad), false, bad);
for (const good of ["*/2 * * * *", "5,20,35,50 * * * *", "0 3 * * *", "0-30/10 1-5 1 1 0"]) assert.equal(validSchedule(good), true, good);

// Every job has a schedule, a duration a Pro project allows (Fluid compute: up to 800 s), a title,
// and a name that is a plain URL segment.
assert.ok(CRON_JOB_NAMES.length > 0);
for (const name of CRON_JOB_NAMES) {
  const job = CRON_JOBS[name];
  assert.match(name, /^[a-z][a-z0-9-]*$/, name);
  assert.ok(validSchedule(job.schedule), `${name}: schedule ${job.schedule}`);
  assert.ok(Number.isInteger(job.maxDuration) && job.maxDuration >= 10 && job.maxDuration <= 800, `${name}: maxDuration ${job.maxDuration}`);
  assert.ok(job.title.length > 0, `${name}: title`);
  assert.equal(typeof job.run, "function", `${name}: run`);
}
// Vercel allows 100 cron jobs per project.
assert.ok(CRON_JOB_NAMES.length <= 100);

// vercel.json lists exactly the registry's jobs: `pnpm cron sync` writes it.
// vercel.json is the cloud's deploy file. The open tree (edition.mjs openTree) has none, and is not
// compared; a tree without `app/(payments)` that still has it lists the cloud-only jobs, whose code is
// gone, so only the jobs this tree has are compared.
const openTree = !existsSync(join(APP, "app/(payments)"));
if (existsSync(join(APP, "vercel.json"))) {
  const vercelJson = JSON.parse(readFileSync(join(APP, "vercel.json"), "utf8"));
  const ours = new Set(vercelCrons().map((c) => c.path));
  const listed = openTree ? vercelJson.crons.filter((c: { path: string }) => ours.has(c.path)) : vercelJson.crons;
  assert.deepEqual(listed, vercelCrons(), "vercel.json crons differ from jobs.ts: run `pnpm cron sync`");
} else {
  console.log("no vercel.json (the open tree): its crons are not compared");
}

// Each job has its route, with the same maxDuration, and no route is left without a job.
for (const name of CRON_JOB_NAMES) {
  const file = routeFile(name);
  assert.ok(existsSync(file), `${file} is missing: run \`pnpm cron sync\``);
  assert.equal(readFileSync(file, "utf8"), routeSource(name), `${file} differs from jobs.ts: run \`pnpm cron sync\``);
}
assert.deepEqual(routeDirs().sort(), [...CRON_JOB_NAMES].sort(), "a route under api/cron has no job in jobs.ts");

// The ops doc lists the same jobs.
// The ops doc is the cloud's, and lists its jobs: not checked in the open tree, which leaves docs/ops out.
if (!openTree) {
  const opsDoc = readFileSync(join(APP, "../../docs/ops/cron.md"), "utf8");
  assert.ok(opsDoc.includes(cronJobsMarkdown()), "docs/ops/cron.md's job table differs from jobs.ts: paste `pnpm cron list --markdown`");
}

// No Inngest function keeps a cron trigger: scheduled sweeps belong here.
function inngestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!["node_modules", ".next"].includes(entry.name)) inngestFiles(join(dir, entry.name), out);
    } else if (dir.endsWith("inngest") && entry.name.endsWith(".ts")) out.push(join(dir, entry.name));
  }
  return out;
}
const files = [...inngestFiles(join(APP, "app")), ...inngestFiles(join(APP, "lib"))];
assert.ok(files.length > 5);
for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /\bcron\s*:/, `${file} has an Inngest cron trigger; make it a Vercel Cron job`);

console.log(`cron jobs: ok (${CRON_JOB_NAMES.length} jobs)`);
