/**
 * Unit tests for the log viewer's filter and chart logic (no DB, no box).
 * Run: npx tsx "app/(agents)/lib/agent-logs.test.ts"
 */
import assert from "node:assert/strict";
import { BUCKET_MS, filterLines, lineLevel, logHistogram, newestFirst, passesLevel, subsystemSlot, unitLevel, type VmLogLine } from "./agent-logs";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const NOW = Date.parse("2026-11-24T15:00:00.000Z");
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const ln = (level: string, minAgo: number, message = "m", subsystem = "gateway"): VmLogLine => ({ time: at(minAgo), level, subsystem, message });

const started = ln("unit", 30, "Started openclaw.service - OpenClaw AI Gateway.", "systemd");
const crashed = ln("unit", 31, "openclaw.service: Main process exited, code=exited, status=1/FAILURE", "systemd");
const restart = ln("unit", 31, "openclaw.service: Scheduled restart job, restart counter is at 3.", "systemd");

t("systemd lines read a level from their message", () => {
  assert.equal(unitLevel("Started openclaw.service - OpenClaw AI Gateway."), "info");
  assert.equal(unitLevel("Stopped openclaw.service."), "info");
  assert.equal(unitLevel("openclaw.service: Main process exited, code=exited, status=0/SUCCESS"), "info");
  assert.equal(unitLevel("openclaw.service: Main process exited, code=exited, status=1/FAILURE"), "error");
  assert.equal(unitLevel("openclaw.service: Main process exited, code=killed, status=9/KILL"), "error");
  assert.equal(unitLevel("openclaw.service: Failed with result 'exit-code'."), "error");
  assert.equal(unitLevel("openclaw.service: A process of this unit has been killed by the OOM killer."), "error");
  assert.equal(unitLevel("openclaw.service: Scheduled restart job, restart counter is at 3."), "warn");
  assert.equal(unitLevel("openclaw.service: Consumed 1min 2.345s CPU time."), "info");
});

t("unknown and upper-case levels map to the four shown", () => {
  assert.equal(lineLevel(ln("WARNING", 1)), "warn");
  assert.equal(lineLevel(ln("fatal", 1)), "error");
  assert.equal(lineLevel(ln("trace", 1)), "debug");
  assert.equal(lineLevel(ln("verbose", 1)), "info");
});

t("systemd lines respect the level filter (the old viewer let every one through)", () => {
  assert.equal(passesLevel(started, "all"), true);
  assert.equal(passesLevel(started, "warn"), false);
  assert.equal(passesLevel(started, "error"), false);
  assert.equal(passesLevel(restart, "warn"), true);
  assert.equal(passesLevel(restart, "error"), false);
  assert.equal(passesLevel(crashed, "error"), true);
});

t("Warnings and errors keeps both, Errors only errors", () => {
  const lines = [ln("info", 3), ln("warn", 2), ln("error", 1), ln("debug", 1)];
  assert.deepEqual(filterLines(lines, { level: "warn", q: "", sinceTs: null }).map((l) => l.level), ["warn", "error"]);
  assert.deepEqual(filterLines(lines, { level: "error", q: "", sinceTs: null }).map((l) => l.level), ["error"]);
  assert.equal(filterLines(lines, { level: "all", q: "", sinceTs: null }).length, 4);
});

t("search matches message and subsystem", () => {
  const lines = [ln("info", 2, "webchat connected", "gateway/ws"), ln("info", 1, "other", "browser/service")];
  assert.equal(filterLines(lines, { level: "all", q: "webchat", sinceTs: null }).length, 1);
  assert.equal(filterLines(lines, { level: "all", q: "browser/", sinceTs: null }).length, 1);
});

t("since restart hides older lines but keeps systemd's, which still obey the level", () => {
  const lines = [ln("info", 40), crashed, started, ln("info", 10)];
  const since = NOW - 30 * 60_000;
  assert.deepEqual(filterLines(lines, { level: "all", q: "", sinceTs: since }), [crashed, started, lines[3]]);
  assert.deepEqual(filterLines(lines, { level: "error", q: "", sinceTs: since }), [crashed]);
});

t("the chart counts an hour in five-minute buckets, by level", () => {
  const lines = [ln("info", 70), ln("info", 58), ln("warn", 58), ln("error", 2), ln("info", 1), crashed, started];
  const h = logHistogram(lines, NOW);
  assert.equal(h.end, NOW);
  assert.equal(h.buckets.length, 12);
  assert.equal(h.buckets[0].start, NOW - 12 * BUCKET_MS);
  assert.deepEqual(h.buckets[0], { start: NOW - 60 * 60_000, info: 1, warn: 1, error: 0, covered: true });
  assert.deepEqual([h.buckets[11].info, h.buckets[11].error], [1, 1]);
  assert.equal(h.errors, 2, "the error line and systemd's crash");
  assert.equal(h.warnings, 1);
  assert.equal(h.partialFrom, null, "lines go back further than the hour");
});

t("buckets before the oldest held line are not covered", () => {
  const h = logHistogram([ln("info", 12), ln("info", 1)], NOW);
  assert.equal(h.partialFrom, NOW - 12 * 60_000);
  assert.deepEqual(h.buckets.map((b) => b.covered), [false, false, false, false, false, false, false, false, false, true, true, true]);
});

t("an agent silent for over an hour gets the hour before its newest line", () => {
  const h = logHistogram([ln("error", 200), ln("info", 190)], NOW);
  assert.equal(h.end, NOW - 190 * 60_000 + 1);
  assert.equal(h.errors, 1);
  assert.equal(h.buckets[11].info, 1);
});

t("no lines: an empty hour ending now", () => {
  const h = logHistogram([], NOW);
  assert.equal(h.end, NOW);
  assert.equal(h.errors + h.warnings, 0);
  assert.ok(h.buckets.every((b) => !b.covered));
});

t("a subsystem keeps its colour slot", () => {
  assert.equal(subsystemSlot("gateway/ws", 6), subsystemSlot("gateway/ws", 6));
  const slots = new Set(["gateway", "gateway/ws", "agents/agent-command", "browser/service", "plugins", "channels/telegram"].map((s) => subsystemSlot(s, 6)));
  assert.ok(slots.size >= 3, "common subsystems spread over the palette");
});

t("newest first: by time, not by arrival", () => {
  const tail = [ln("info", 3, "a"), ln("info", 2, "b"), ln("info", 1, "c")];
  // A refetched snapshot brings an older journal line after the tail.
  const late = ln("unit", 2.5, "Started openclaw.service - OpenClaw AI Gateway.", "systemd");
  assert.deepEqual(newestFirst([...tail, late]).map((l) => l.message), ["c", "b", "Started openclaw.service - OpenClaw AI Gateway.", "a"]);
});

t("newest first: lines with the same time, the later one first", () => {
  const same = [ln("error", 1, "Error: listen EADDRINUSE"), ln("error", 1, "    at Server.setupListenHandle")];
  assert.deepEqual(newestFirst(same).map((l) => l.message), ["    at Server.setupListenHandle", "Error: listen EADDRINUSE"]);
});

t("newest first: a line without a time stays next to the one before it", () => {
  const odd: VmLogLine = { time: "not a time", level: "info", subsystem: "", message: "continued" };
  const out = newestFirst([ln("info", 5, "old"), ln("info", 3, "head"), odd, ln("info", 1, "new")]).map((l) => l.message);
  assert.deepEqual(out, ["new", "continued", "head", "old"]);
});

t("newest first leaves the input alone", () => {
  const input = [ln("info", 2, "a"), ln("info", 1, "b")];
  newestFirst(input);
  assert.deepEqual(input.map((l) => l.message), ["a", "b"]);
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nall passed");
