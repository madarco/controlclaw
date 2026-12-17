/**
 * The open source build is this tree minus the private paths in `EXCLUDED` (docs/plans/oss-fleet-seam.md).
 * This keeps that true without building anything:
 *
 * 1. No file outside those paths imports one of them (static, dynamic, `require`, relative or `@/`).
 *    Shared code goes through a slot in `lib/edition/` instead. The same for `NOT_PUBLISHED`, the
 *    paths that are not part of the seam but not published either: nothing published imports one.
 * 2. Every entry of both lists names something in the cloud tree, so a rename cannot drop a path
 *    out of a list without a word.
 * 3. The slots in `lib/edition/` are what `scripts/edition.mjs` writes for this tree.
 *
 * `scripts/check-public-build.mjs` is the slow check: it deletes the paths and builds.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { EXCLUDED, NOT_PUBLISHED, entryMatches, writeSlots } from "../../scripts/edition.mjs";

const APP = resolve(import.meta.dirname, "../..");
const SKIP = new Set(["node_modules", ".next", ".source", "public", "test-results", "playwright-report", "dist-box", "e2e"]);
const excluded: string[] = EXCLUDED;

function isExcluded(rel: string): boolean {
  return excluded.some((p) => rel === p || rel.startsWith(`${p}/`));
}

// The paths NOT_PUBLISHED names in this tree (its globs resolved), and whether a path is one of them.
const unpublished: string[] = (NOT_PUBLISHED as string[]).flatMap((e) => entryMatches(APP, e) as string[]);
function isUnpublished(rel: string): boolean {
  return unpublished.some((p) => rel === p || rel.startsWith(`${p}/`) || stripExt(rel) === stripExt(p));
}
function stripExt(p: string): string {
  return p.replace(/\.(ts|tsx|mts|mjs|cjs|js|jsx)$/, "");
}

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name) && !entry.name.startsWith(".")) sources(full, out);
    } else if (/\.(ts|tsx|mts|mjs|js|jsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

/** Every module specifier in a file: `from "x"`, `import("x")`, `require("x")`, `import "x"`. */
function specifiers(text: string): string[] {
  const out: string[] = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1]);
  return out;
}

/** The path, relative to `apps/saas`, a specifier points at; null for a package. */
function target(file: string, spec: string): string | null {
  if (spec.startsWith("@/")) return spec.slice(2);
  if (spec.startsWith(".")) return relative(APP, resolve(dirname(file), spec)).split("\\").join("/");
  return null;
}

test("no shared file imports a path the public export leaves out", () => {
  const found: string[] = [];
  for (const file of sources(APP)) {
    const rel = relative(APP, file).split("\\").join("/");
    if (isExcluded(rel)) continue;
    // The slots name the cloud implementation on purpose: the generator rewrites them.
    if (rel.startsWith("lib/edition/") && !rel.startsWith("lib/edition/open/") && !rel.endsWith(".test.ts")) continue;
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      const to = target(file, spec);
      if (to && isExcluded(to)) found.push(`${rel} imports ${spec}`);
    }
  }
  assert.deepEqual(found, [], `Import the seam (lib/billing, lib/admin, lib/edition) instead:\n${found.join("\n")}`);
});

test("no published file imports a path NOT_PUBLISHED leaves out", () => {
  const found: string[] = [];
  for (const file of sources(APP)) {
    const rel = relative(APP, file).split("\\").join("/");
    if (isExcluded(rel) || isUnpublished(rel)) continue;
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      const to = target(file, spec);
      if (to && isUnpublished(to)) found.push(`${rel} imports ${spec}`);
    }
  }
  assert.deepEqual(found, [], `A published file needs these: publish them (take them off NOT_PUBLISHED) or stop importing them:\n${found.join("\n")}`);
});

// In the cloud tree every listed path is there, so a typo or a rename shows. In the open tree (the
// export, the public build check) they are gone on purpose, and the test has nothing to check.
const cloudTree = existsSync(join(APP, "app/(payments)"));

test("every excluded path is on disk in the cloud tree", { skip: !cloudTree && "the open tree has none of them" }, () => {
  for (const p of excluded) assert.ok(statSync(join(APP, p), { throwIfNoEntry: false }), `${p} is listed in EXCLUDED but missing`);
});

test("every NOT_PUBLISHED entry names something in the cloud tree", { skip: !cloudTree && "the open tree has none of them" }, () => {
  const none = (NOT_PUBLISHED as string[]).filter((e) => (entryMatches(APP, e) as string[]).length === 0);
  assert.deepEqual(none, [], `These NOT_PUBLISHED entries match nothing (renamed or removed?): fix or drop them`);
});

test("lib/edition is what scripts/edition.mjs writes for this tree", () => {
  const stale: string[] = writeSlots({ appDir: APP, check: true });
  assert.deepEqual(stale, [], "Run node scripts/edition.mjs");
});
