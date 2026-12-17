import assert from "node:assert/strict";
import { test } from "node:test";
import { changesSince, compareVersions, installedName, installedVersion, parseReleases, targetName } from "./releases";
import { planReleaseNotes, type UpdatePlanRow } from "./update-all.schema";
import { UNKNOWN_AVAILABLE } from "./update-available";

const FILE = [
  { version: "1.10.0", date: "2026-10-20", changes: ["Ten"] },
  { version: "1.2.0", date: "2026-10-10", changes: ["Two a", "Two b"] },
  { version: "1.1.0", date: "2026-10-05", changes: ["One"] },
  { version: "1.0.0", commit: "758058d7ab070378754479965aae4e0f39d9ec92", date: "2026-10-08", changes: ["First"] },
];
const releases = parseReleases(FILE)!;

test("versions compare as numbers, not as text", () => {
  assert.ok(compareVersions("1.10.0", "1.9.0") > 0);
  assert.ok(compareVersions("2.0.0", "1.99.99") > 0);
  assert.equal(compareVersions("1.4.0", "1.4.0"), 0);
});

test("parseReleases keeps good entries newest first and skips the rest", () => {
  const parsed = parseReleases([
    { version: "1.1.0", date: "2026-10-05", changes: ["One", "", 7] },
    { version: "v1.2.0", date: "2026-10-10", changes: [] },
    { version: "1.3.0", date: "yesterday", changes: [] },
    { version: "1.1.0", date: "2026-10-06", changes: ["duplicate"] },
    { version: "1.4.0", date: "2026-10-12" },
    "nonsense",
  ]);
  assert.deepEqual(parsed, [
    { version: "1.4.0", date: "2026-10-12", changes: [] },
    { version: "1.1.0", date: "2026-10-05", changes: ["One"] },
  ]);
  assert.equal(parseReleases({ releases: [] }), null);
  assert.deepEqual(releases.map((r) => r.version), ["1.10.0", "1.2.0", "1.1.0", "1.0.0"]);
});

test("an installed release is named by its version, then by its commit, then by its date", () => {
  assert.equal(installedVersion({ commit: "aaaaaaa1", commitDate: "2026-10-06T10:00:00Z", version: "1.1.0" }, releases), "1.1.0");
  assert.equal(installedVersion({ commit: "758058d7ab07", commitDate: "2026-10-08T10:00:00Z" }, releases), "1.0.0");
  assert.equal(installedVersion({ commit: "aaaaaaa1", commitDate: "2026-10-06T10:00:00Z" }, releases), null);
  // On the target commit: that file's newest version, so "Up to date" and the version agree.
  assert.equal(installedVersion({ commit: "b1d4e8f30022", commitDate: "2026-10-20T10:00:00Z" }, releases, "b1d4e8f30022aa"), "1.10.0");
  assert.equal(installedName({ commit: "aaaaaaa1", commitDate: "2026-10-01T10:00:00Z" }, releases), "1 Oct build");
  assert.equal(installedName({ commit: "aaaaaaa1", commitDate: "2026-10-01T10:00:00Z" }, releases, { beforeFirst: true }), "before 1.0.0");
  assert.equal(installedName({ commit: "aaaaaaa1", commitDate: "2026-10-01T10:00:00Z" }, null, { beforeFirst: true }), "1 Oct build");
});

test("the target is its file's newest version, with the build date when the box already has that version", () => {
  const target = { sha: "b1d4e8f30022", date: "2026-10-21T08:00:00Z" };
  assert.equal(targetName(target, releases, { commit: "aaaaaaa1", commitDate: "2026-10-06T10:00:00Z", version: "1.1.0" }), "1.10.0");
  assert.equal(targetName(target, releases, { commit: "aaaaaaa1", commitDate: "2026-10-20T10:00:00Z", version: "1.10.0" }), "1.10.0 (21 Oct build)");
  assert.equal(targetName(target, null, null), "21 Oct build");
});

test("changes run from after the installed version to the newest, capped with a count", () => {
  assert.deepEqual(changesSince({ commit: "x".repeat(8), commitDate: "2026-10-06T00:00:00Z", version: "1.1.0" }, releases), {
    lines: ["Ten", "Two a", "Two b"],
    more: 0,
  });
  // No version: everything dated after its commit.
  assert.deepEqual(changesSince({ commit: "x".repeat(8), commitDate: "2026-10-09T00:00:00Z" }, releases).lines, ["Ten", "Two a", "Two b"]);
  // Same day as a release: listed, since a box built that day may not have it.
  assert.deepEqual(changesSince({ commit: "x".repeat(8), commitDate: "2026-10-10T09:00:00Z" }, releases).lines, ["Ten", "Two a", "Two b"]);
  assert.deepEqual(changesSince({ commit: "x".repeat(8), commitDate: "2026-09-01T00:00:00Z", version: "0.9.0" }, releases, 2), {
    lines: ["Ten", "Two a"],
    more: 3,
  });
  assert.deepEqual(changesSince(null, null), { lines: [], more: 0 });
});

test("Update everything shows the widest changelog among the rows it would update", () => {
  const row = (vmId: string, installedVersion: string, lines: string[], over: Partial<UpdatePlanRow> = {}): UpdatePlanRow => ({
    vmId,
    role: "openclaw",
    name: vmId,
    installedCommit: null,
    installedDate: null,
    installedVersion,
    available: { ...UNKNOWN_AVAILABLE, state: "available", toVersion: "1.4.0", changes: { lines, more: 0 } },
    skip: null,
    skipText: null,
    ...over,
  });
  const notes = planReleaseNotes([
    row("fw", "1.3.0", ["a"]),
    row("a1", "1.1.0", ["a", "b", "c"]),
    row("a2", "1.0.0", ["a", "b", "c", "d"], { skip: "stopped" }),
  ]);
  assert.deepEqual(notes, { from: "1.1.0", to: "1.4.0", changes: { lines: ["a", "b", "c"], more: 0 } });
  assert.equal(planReleaseNotes([row("fw", "1.4.0", [], { available: { ...UNKNOWN_AVAILABLE, state: "current" } })]), null);
});
