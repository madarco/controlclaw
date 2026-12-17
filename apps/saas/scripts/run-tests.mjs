#!/usr/bin/env node
/**
 * Runs the app's tsx test files, one process per file, and prints a summary.
 *
 *   node scripts/run-tests.mjs unit   # every *.test.ts except *.e2e.test.ts — no database, no network
 *   node scripts/run-tests.mjs db     # every *.e2e.test.ts — needs Postgres (POSTGRES_URL) migrated
 *   node scripts/run-tests.mjs db app/(llm)   # only the files under a path
 *   node scripts/run-tests.mjs db --pglite    # the db suite on a fresh PGlite folder, not POSTGRES_URL
 *   node scripts/run-tests.mjs public [--no-build]  # the open source build: private folders deleted, typecheck, unit tests, next build
 *
 * Files are found on disk, so a new test is picked up without editing package.json. Each one runs
 * as its own process (`tsx -r scripts/server-only-shim.cjs <file>`): most are plain scripts that
 * exit non-zero on failure, a few use node:test, and both work that way.
 *
 * `.env` is loaded if present; variables already set in the environment win. The db suites run one
 * at a time because several of them assume they are the only writer to a table while they run.
 *
 * `--pglite` (db only) makes a new PGlite folder (always a new temporary one, never `PGLITE_DIR` from
 * `.env`, which may be a real console's data; `PGLITE_TEST_DIR` keeps it somewhere else), migrates and
 * seeds it as CI does with Postgres, and runs every file with `DB_DRIVER=pglite` (lib/db/pglite.ts).
 * POSTGRES_URL is pointed at a closed port, so code that bypasses the driver fails instead of
 * quietly using the Postgres in `.env`. One process opens the folder at a time, which the serial
 * db run already gives.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("..", import.meta.url));
const [mode, ...args] = process.argv.slice(2);

// The open source build (docs/plans/oss-fleet-seam.md): the app with its private folders deleted
// must typecheck, pass its unit tests and build. Its own target: a build, minutes, not a test file.
if (mode === "public") {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./check-public-build.mjs", import.meta.url)), ...args], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}

const pglite = args.includes("--pglite");
const filters = args.filter((a) => a !== "--pglite");
if ((mode !== "unit" && mode !== "db") || (pglite && mode !== "db")) {
  console.error("usage: run-tests.mjs unit|db [--pglite] [path-prefix...] | public [--no-build] [--no-tests]");
  process.exit(2);
}

const SKIP_DIRS = new Set(["node_modules", ".next", ".source", "e2e", "public", "test-results", "playwright-report"]);

function find(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) find(join(dir, entry.name), out);
    } else if (entry.name.endsWith(".test.ts")) {
      const isDb = entry.name.endsWith(".e2e.test.ts");
      if (isDb === (mode === "db")) out.push(relative(APP, join(dir, entry.name)));
    }
  }
  return out;
}

// The shared UI package's tests too: its helpers moved out of the app (packages/console-ui). And the
// page shell's, whose twin test keeps it byte for byte with the Rust shell (packages/cc-shell).
const files = [...find(APP), ...find(join(APP, "../../packages/console-ui/src")), ...find(join(APP, "../../packages/cc-shell/src"))]
  .filter((f) => filters.length === 0 || filters.some((p) => f.startsWith(p)))
  .sort();

if (existsSync(join(APP, ".env"))) process.loadEnvFile(join(APP, ".env"));

const tsx = join(APP, "node_modules/.bin/tsx");

/** Kills a detached test and the node tsx started for it. Gone already is fine. */
function killGroup(child) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // ESRCH: it exited between the timer and here.
  }
}

// Detached tests do not get the terminal's Ctrl-C. Pass it on, so none is left with the folder open.
const running = new Set();
if (pglite) {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      for (const child of running) killGroup(child);
      process.exit(130);
    });
  }
}

const PGLITE_FILE_TIMEOUT_S = Number(process.env.PGLITE_FILE_TIMEOUT_S || 180);

if (pglite) {
  process.env.DB_DRIVER = "pglite";
  // A folder of its own every run: the suite inserts and deletes rows, and a PGLITE_DIR from .env
  // may be a real console's data. Removed at the end unless PGLITE_TEST_DIR named it.
  const own = process.env.PGLITE_TEST_DIR ? null : mkdtempSync(join(tmpdir(), "cc-pglite-"));
  process.env.PGLITE_DIR = process.env.PGLITE_TEST_DIR || join(own, "data");
  if (own) process.on("exit", () => rmSync(own, { recursive: true, force: true }));
  process.env.POSTGRES_URL = "postgresql://pglite-run:none@127.0.0.1:1/none";
  // A test that never calls pool.end() exits once PGlite is closed (lib/db/pglite.ts).
  process.env.PGLITE_IDLE_CLOSE_MS ||= "1000";
  console.log(`PGlite folder: ${process.env.PGLITE_DIR}`);
  for (const script of ["scripts/migrate.ts", "lib/db/seed.ts"]) {
    const r = await run(script);
    if (r.code !== 0) {
      console.log(r.output);
      console.error(`${script} failed on PGlite`);
      process.exit(1);
    }
    console.log(`ok   ${script} (${(r.ms / 1000).toFixed(1)}s)`);
  }
}

function run(file) {
  return new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    const child = spawn(tsx, ["-r", "./scripts/server-only-shim.cjs", file], {
      cwd: APP,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so a timeout kills tsx's child node too (it holds the pipes open).
      detached: pglite,
    });
    // On PGlite a file can hang for good (a `db` call inside `db.transaction` waits on the one
    // connection the transaction holds), and the db run is serial, so a hang would stop the run.
    const timer = pglite
      ? setTimeout(() => {
          chunks.push(Buffer.from(`\n[run-tests] killed after ${PGLITE_FILE_TIMEOUT_S}s: hung\n`));
          killGroup(child);
        }, PGLITE_FILE_TIMEOUT_S * 1000)
      : undefined;
    running.add(child);
    child.stdout.on("data", (c) => chunks.push(c));
    child.stderr.on("data", (c) => chunks.push(c));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      running.delete(child);
      resolve({ file, code: code ?? 1, signal, ms: Date.now() - started, output: Buffer.concat(chunks).toString() });
    });
  });
}

const concurrency = mode === "unit" ? 4 : 1;
const results = [];
const queue = [...files];
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const r = await run(file);
      results.push(r);
      const mark = r.code === 0 ? "ok  " : "FAIL";
      console.log(`${mark} ${r.file} (${(r.ms / 1000).toFixed(1)}s)`);
      if (r.code !== 0) console.log(r.output.replace(/^/gm, "     | "));
    }
  }),
);

const failed = results.filter((r) => r.code !== 0);
console.log(`\n${results.length - failed.length}/${results.length} ${mode} test files passed`);
for (const r of failed) console.log(`  failed: ${r.file}`);
process.exit(failed.length ? 1 : 0);
