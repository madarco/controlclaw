import test from "node:test";
import assert from "node:assert/strict";
import { changeLabel, changePct, dayWindows, lastHours } from "./stats";

test("no change badge when yesterday had nothing", () => {
  assert.equal(changePct(12, 0), null);
  assert.equal(changePct(0, 0), null);
  assert.equal(changeLabel(changePct(5, 0)), null);
});

test("the change is today against yesterday, rounded, with a real minus sign", () => {
  assert.equal(changePct(150, 100), 50);
  assert.equal(changePct(92, 100), -8);
  assert.equal(changePct(1, 3), -67);
  assert.equal(changeLabel(50), "+50%");
  assert.equal(changeLabel(-8), "−8%");
  assert.equal(changeLabel(0), "0%");
});

test("today starts at midnight UTC, and yesterday stops at the same time of day", () => {
  const now = new Date("2026-10-23T14:37:10Z");
  const w = dayWindows(now);
  assert.equal(w.todayStart.toISOString(), "2026-10-23T00:00:00.000Z");
  assert.equal(w.yesterdayStart.toISOString(), "2026-10-22T00:00:00.000Z");
  assert.equal(w.yesterdayEnd.toISOString(), "2026-10-22T14:37:10.000Z");
});

test("midnight follows the time zone, half-hour offsets included", () => {
  const now = new Date("2026-10-23T01:30:00Z");
  // 03:30 in Rome (summer time, +2): today began at 22:00 UTC the day before.
  assert.equal(dayWindows(now, "Europe/Rome").todayStart.toISOString(), "2026-10-22T22:00:00.000Z");
  // 07:00 in Kolkata (+5:30): today began at 18:30 UTC the day before.
  assert.equal(dayWindows(now, "Asia/Kolkata").todayStart.toISOString(), "2026-10-22T18:30:00.000Z");
  // 18:30 the evening before in Los Angeles (-7): its day began at 07:00 UTC.
  assert.equal(dayWindows(now, "America/Los_Angeles").todayStart.toISOString(), "2026-10-22T07:00:00.000Z");
});

test("the sparkline's 24 hours end with the current hour", () => {
  const hours = lastHours(new Date("2026-10-23T14:37:10Z"));
  assert.equal(hours.length, 24);
  assert.equal(hours[23]!.toISOString(), "2026-10-23T14:00:00.000Z");
  assert.equal(hours[0]!.toISOString(), "2026-10-22T15:00:00.000Z");
});

test("on the morning after the clocks go back, today still starts at local midnight", () => {
  // Rome, Sunday 25 October 2026: 03:00 summer time became 02:00. At 10:00 (+1) midnight was at +2.
  const w = dayWindows(new Date("2026-10-25T09:00:00Z"), "Europe/Rome");
  assert.equal(w.todayStart.toISOString(), "2026-10-24T22:00:00.000Z");
  // And spring forward, 29 March 2026: midnight was at +1, 10:00 is at +2.
  assert.equal(dayWindows(new Date("2026-03-29T08:00:00Z"), "Europe/Rome").todayStart.toISOString(), "2026-03-28T23:00:00.000Z");
});

test("a time zone the runtime does not know counts as UTC", () => {
  assert.equal(dayWindows(new Date("2026-10-23T14:37:10Z"), "Mars/Olympus").todayStart.toISOString(), "2026-10-23T00:00:00.000Z");
});

test("in a half-hour zone the sparkline's hours start at :30 UTC", () => {
  const hours = lastHours(new Date("2026-10-23T14:37:10Z"), 24, 5.5 * 3_600_000);
  assert.equal(hours[23]!.toISOString(), "2026-10-23T14:30:00.000Z");
});
