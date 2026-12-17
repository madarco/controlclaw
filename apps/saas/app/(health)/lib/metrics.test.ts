import test from "node:test";
import assert from "node:assert/strict";
import { sparkBars, sparkPoints } from "@/app/(dashboard)/components/charts";
import { batchSkewMs, downsample, memGb, metricRecordSchema, minuteBucket } from "./metrics";

const NOW = Date.parse("2026-10-23T14:32:20Z");

test("a sample lands in its minute, at most 5 minutes ahead of ours, and an old one is left out", () => {
  assert.equal(minuteBucket(Date.parse("2026-10-23T14:30:59.900Z"), NOW)?.toISOString(), "2026-10-23T14:30:00.000Z");
  // A clock a little ahead keeps its own minute.
  assert.equal(minuteBucket(NOW + 2 * 60_000, NOW)?.toISOString(), "2026-10-23T14:34:00.000Z");
  assert.equal(minuteBucket(NOW + 10 * 60_000, NOW)?.toISOString(), "2026-10-23T14:37:00.000Z");
  // With the batch's skew taken off, a far-ahead sample is back in our time.
  assert.equal(minuteBucket(NOW + 10 * 60_000, NOW, 10 * 60_000)?.toISOString(), "2026-10-23T14:32:00.000Z");
  // A day old (a full queue) still lands; past 47 hours its hour may be rolled up already.
  assert.ok(minuteBucket(NOW - 24 * 3_600_000, NOW));
  assert.equal(minuteBucket(NOW - 47.5 * 3_600_000, NOW), null);
});

test("a batch is moved back only when its newest sample is more than 5 minutes ahead", () => {
  assert.equal(batchSkewMs([NOW - 60_000, NOW], NOW), 0);
  assert.equal(batchSkewMs([NOW + 4 * 60_000], NOW), 0);
  assert.equal(batchSkewMs([NOW + 8 * 60_000, NOW + 9 * 60_000, NOW + 10 * 60_000], NOW), 10 * 60_000);
  // Three queued minutes from a clock 10 minutes fast keep three minutes, ending at ours.
  const skew = batchSkewMs([NOW + 8 * 60_000, NOW + 9 * 60_000, NOW + 10 * 60_000], NOW);
  const minutes = [8, 9, 10].map((m) => minuteBucket(NOW + m * 60_000, NOW, skew)?.toISOString());
  assert.deepEqual(minutes, ["2026-10-23T14:30:00.000Z", "2026-10-23T14:31:00.000Z", "2026-10-23T14:32:00.000Z"]);
});

test("the record keeps numbers only, and a bad field is null, not a refused sample", () => {
  const r = metricRecordSchema.parse({ source: "metric", ts: NOW, cpu_pct: 140, mem_pct: "40", disk_pct: 12.3, disk_volume: "/dev/sda", load1: 0.5, host: "x" });
  assert.deepEqual(r, { source: "metric", ts: NOW, cpu_pct: null, mem_pct: null, disk_pct: 12.3, disk_volume: null, load1: 0.5 });
  assert.equal(metricRecordSchema.safeParse({ source: "metric" }).success, false);
});

test("downsampling: 96 fifteen-minute slots ending in the one now is in, averaged, gaps null", () => {
  const at = (iso: string) => Date.parse(iso);
  const s = downsample(
    [
      { at: at("2026-10-23T14:30:00Z"), cpuPct: 10, memPct: 50 },
      { at: at("2026-10-23T14:31:00Z"), cpuPct: 20, memPct: null },
      { at: at("2026-10-23T14:32:00Z"), cpuPct: 31, memPct: 52 },
      { at: at("2026-10-23T14:00:00Z"), cpuPct: 5, memPct: 40 },
      // Outside the 24 hours.
      { at: at("2026-10-22T14:00:00Z"), cpuPct: 99, memPct: 99 },
    ],
    NOW,
  );
  assert.equal(s.slots.length, 96);
  assert.equal(s.slots[95], "2026-10-23T14:30:00.000Z");
  assert.equal(s.slots[0], "2026-10-22T14:45:00.000Z");
  assert.equal(s.cpu[95], 20.3);
  assert.equal(s.mem[95], 51);
  assert.equal(s.cpu[93], 5);
  assert.equal(s.cpu[94], null);
  assert.equal(s.cpu.filter((v) => v !== null).length, 2);
  assert.deepEqual(s.latest, { at: "2026-10-23T14:32:00.000Z", cpuPct: 31, memPct: 52, fresh: true });
  assert.equal(downsample([{ at: NOW - 4 * 60_000, cpuPct: 1, memPct: 1 }], NOW).latest?.fresh, false);
  assert.equal(downsample([], NOW).latest, null);
});

test("memory in GB from the share and the agent's total, decimal like the meters", () => {
  assert.equal(memGb(50, 8e9), 4);
  assert.equal(memGb(38.6, 4e9).toFixed(1), "1.5");
});

test("the sparkline has no point where a value is missing", () => {
  const p = sparkPoints([1, null, 3], 100, 20);
  assert.equal(p[1], null);
  assert.ok(p[0] && p[2]);
  assert.ok(sparkPoints([null, null], 100, 20).every((x) => x === null));
});

test("two points do not stretch into a stroke the height of the card", () => {
  const H = 56;
  const pad = 4;
  const [a, b] = sparkPoints([29.7, 1], 100, H, 0, pad).filter((p) => p !== null) as [number, number][];
  // The higher one at 80% of the drawable height, not at the top; the lower one near the floor.
  assert.ok(a[1] > pad + 5, `top ${a[1]}`);
  assert.ok(b[1] > H - pad - 3, `bottom ${b[1]}`);
  // Two equal points: a flat line below the top, not pinned to it.
  const [c, d] = sparkPoints([12, null, 12], 100, H, 0, pad).filter((p) => p !== null) as [number, number][];
  assert.equal(c[1], d[1]);
  assert.ok(c[1] > pad + 5);
  // Three or more keep the lifted floor: the lowest is not on the floor.
  const many = sparkPoints([10, 20, 30], 100, H, 0, pad);
  assert.ok(many[0]![1] < H - pad);
});

test("spark bars: zero is a tick, a few 1s stay short, a small count next to a big one still shows", () => {
  assert.deepEqual(sparkBars([0, null, 0]), [0, null, 0]);
  // Scaled to at least 4: a 1 is a quarter of the height, a 2 half.
  assert.deepEqual(sparkBars([0, 1, 2]), [0, 0.25, 0.5]);
  // Above that, the largest is full height and a 1 keeps its minimum.
  assert.deepEqual(sparkBars([1, 200]), [0.1, 1]);
});
