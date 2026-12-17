#!/usr/bin/env node
/**
 * Builds the console the way the open source export will: a copy of the app with the private paths
 * deleted (`EXCLUDED` in `scripts/edition.mjs`, docs/plans/oss-fleet-seam.md). Fails when the copy
 * does not typecheck, its unit tests fail, or `next build` fails, so the seam cannot rot.
 *
 *   node scripts/check-public-build.mjs            # typecheck, unit tests and next build
 *   node scripts/check-public-build.mjs --no-build # typecheck and unit tests
 *   node scripts/check-public-build.mjs --no-tests # skip the unit tests
 *   node scripts/check-public-build.mjs --keep     # leave the copy (to start it, or look at it)
 *
 * The copy is `apps/.saas-public` (git-ignored), next to the app, so `../../packages` and
 * `next.config.ts`'s Turbopack root (two folders up) are the real ones. Its `node_modules` is a link
 * to the app's: nothing is installed, and the link stays inside Turbopack's root, which it requires.
 * The app itself is never changed.
 */
import { spawnSync } from "node:child_process";
import { cpSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXCLUDED, NOT_PUBLISHED, openTree } from "./edition.mjs";

const APP = fileURLToPath(new URL("..", import.meta.url));
const args = new Set(process.argv.slice(2));
const build = !args.has("--no-build");
const keep = args.has("--keep");

/** Not copied: installs and build output. */
const SKIP = new Set(["node_modules", ".next", ".turbo", "test-results", "playwright-report", "dist-box", "out"]);

const copy = join(APP, "../.saas-public");

function step(title, cmd, argv, env = {}) {
  console.log(`\n== ${title}`);
  const r = spawnSync(cmd, argv, { cwd: copy, stdio: "inherit", env: { ...process.env, ...env } });
  if (r.status !== 0) {
    console.error(`\n${title} failed (exit ${r.status ?? r.signal}). The copy is at ${copy}`);
    process.exit(1);
  }
}

let passed = false;
try {
  rmSync(copy, { recursive: true, force: true });
  console.log(`Copying the app to ${copy}`);
  cpSync(APP, copy, { recursive: true, verbatimSymlinks: true, filter: (src) => !SKIP.has(src.split("/").pop()) });
  symlinkSync(join(APP, "node_modules"), join(copy, "node_modules"));

  // The open tree, as the public export and the console image have it (edition.mjs openTree).
  console.log(`Deleting ${EXCLUDED.length} private paths and ${NOT_PUBLISHED.length} unpublished ones`);
  const { slots, pictures } = openTree(copy, { forExport: true });
  console.log(`lib/edition: ${slots.length} slots now point at the open implementations; ${pictures} website pictures left out`);

  const bin = (name) => join(copy, "node_modules/.bin", name);
  step("fumadocs-mdx", bin("fumadocs-mdx"), []);
  step("typecheck", bin("tsc"), ["--noEmit", "-p", "."]);
  // The unit tests that ship in the export must pass there too (no database, a few minutes).
  if (!args.has("--no-tests")) step("unit tests", process.execPath, ["scripts/run-tests.mjs", "unit"]);
  if (build) step("next build", bin("next"), ["build"], { NEXT_TELEMETRY_DISABLED: "1" });
  passed = true;
  console.log("\nThe public build passed.");
} finally {
  if (keep || !passed) console.log(`Kept ${copy}`);
  else rmSync(copy, { recursive: true, force: true });
}
