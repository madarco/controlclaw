/**
 * `pnpm cron <command>`: the Vercel Cron jobs (docs/ops/cron.md), from `app/(cron)/lib/jobs.ts`.
 *
 *   pnpm cron list [--markdown]   the jobs, their schedules and limits
 *   pnpm cron sync                write vercel.json's `crons` and each job's route file from the list
 *   pnpm cron run <job> [--url <base>]
 *                                 call a job's route with CRON_SECRET from .env, as Vercel does,
 *                                 and print the JSON it returns. The base defaults to
 *                                 NEXT_PUBLIC_APP_URL, then https://controlclaw.localhost.
 *   pnpm cron exec <job>          run a job in this process, with no server: the same lease and
 *                                 the same JSON, against the database in .env
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "dotenv";
import { CRON_JOBS, CRON_JOB_NAMES, cronJobsMarkdown, cronPath, cronRoutesDir, DEFAULT_ROUTES_DIR, vercelCrons, type CronJobName } from "../app/(cron)/lib/jobs";

config({ quiet: true });

const APP = join(__dirname, "..");
export const ROUTES_DIR = join(APP, DEFAULT_ROUTES_DIR);

/** A job's route file. Most are under `ROUTES_DIR`; a cloud-only job's is in its private folder. */
export function routeFile(name: CronJobName): string {
  return join(APP, cronRoutesDir(name), name, "route.ts");
}

export function routeSource(name: CronJobName): string {
  return `import { cronRoute } from "@/app/(cron)/lib/run.server";

// Written by \`pnpm cron sync\` from app/(cron)/lib/jobs.ts: change the job there, not here.
export const maxDuration = ${CRON_JOBS[name].maxDuration};
export const GET = cronRoute("${name}");
`;
}

/**
 * The job folders under every routes folder the jobs use (`app/(cron)/api/cron` and the private ones
 * on disk), ignoring stray files such as `.DS_Store`.
 */
export function routeDirs(): string[] {
  const roots = new Set([DEFAULT_ROUTES_DIR, ...CRON_JOB_NAMES.map(cronRoutesDir)]);
  return [...roots]
    .map((root) => join(APP, root))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) =>
      readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    );
}

function jobArg(value: string | undefined): CronJobName {
  if (!value || !Object.hasOwn(CRON_JOBS, value)) {
    console.error(`Unknown job ${value ?? "(none)"}. Jobs: ${CRON_JOB_NAMES.join(", ")}`);
    process.exit(2);
  }
  return value as CronJobName;
}

function list(markdown: boolean) {
  if (markdown) {
    console.log(cronJobsMarkdown());
    return;
  }
  for (const name of CRON_JOB_NAMES) {
    const j = CRON_JOBS[name];
    console.log(`${name.padEnd(28)} ${j.schedule.padEnd(20)} ${String(j.maxDuration).padStart(4)}s  ${j.title}`);
  }
}

function sync() {
  const vercelJson = join(APP, "vercel.json");
  const current = JSON.parse(readFileSync(vercelJson, "utf8"));
  writeFileSync(vercelJson, JSON.stringify({ ...current, crons: vercelCrons() }, null, 2) + "\n");
  for (const name of CRON_JOB_NAMES) {
    const file = routeFile(name);
    mkdirSync(join(file, ".."), { recursive: true });
    const source = routeSource(name);
    if (!existsSync(file) || readFileSync(file, "utf8") !== source) writeFileSync(file, source);
  }
  const extra = routeDirs().filter((d) => !Object.hasOwn(CRON_JOBS, d));
  if (extra.length) console.warn(`Routes with no job (delete them): ${extra.join(", ")}`);
  console.log(`vercel.json and ${CRON_JOB_NAMES.length} routes are in step with jobs.ts.`);
}

async function run(name: CronJobName, base: string) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("CRON_SECRET is not set in .env. Generate one with `openssl rand -hex 32`.");
    process.exit(2);
  }
  const url = new URL(cronPath(name), base);
  const res = await fetch(url, { headers: { authorization: `Bearer ${secret}` } });
  const text = await res.text();
  console.log(`GET ${url} -> ${res.status}`);
  try {
    console.log(JSON.stringify(JSON.parse(text), null, 2));
  } catch {
    console.log(text);
  }
  if (!res.ok) process.exit(1);
}

async function exec(name: CronJobName) {
  const { runCronJob } = await import("../app/(cron)/lib/run.server");
  const { status, body } = await runCronJob(name);
  console.log(`${name} -> ${status}`);
  console.log(JSON.stringify(body, null, 2));
  process.exit(status === 200 ? 0 : 1);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  switch (command) {
    case "list":
      return list(args.includes("--markdown"));
    case "sync":
      return sync();
    case "run":
      return run(jobArg(args[0]), flag("--url") ?? process.env.NEXT_PUBLIC_APP_URL ?? "https://controlclaw.localhost");
    case "exec":
      return exec(jobArg(args[0]));
    default:
      console.error("usage: pnpm cron list [--markdown] | sync | run <job> [--url <base>] | exec <job>");
      process.exit(2);
  }
}

if (require.main === module) void main();
