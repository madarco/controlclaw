import assert from "node:assert/strict";
import { test } from "node:test";
import {
  autoUpdateDue,
  inUpdateWindow,
  updateWindowEndsAt,
  canStartAutoItem,
} from "./update-window";
const utc = { windowStartHour: 23, windowHours: 3, timezone: "UTC" };
test("crossing midnight includes the start and excludes the end", () => {
  assert.equal(inUpdateWindow(utc, new Date("2026-10-04T23:00:00Z")), true);
  assert.equal(inUpdateWindow(utc, new Date("2026-10-05T01:59:59Z")), true);
  assert.equal(inUpdateWindow(utc, new Date("2026-10-05T02:00:00Z")), false);
  assert.equal(
    updateWindowEndsAt(utc, new Date("2026-10-04T23:11:00Z"))?.toISOString(),
    "2026-10-05T02:00:00.000Z",
  );
});
test("spring DST shortens the actual interval; a skipped start hour does not run", () => {
  const w = { windowStartHour: 1, windowHours: 3, timezone: "Europe/Rome" };
  assert.equal(
    updateWindowEndsAt(w, new Date("2026-03-29T00:11:00Z"))?.toISOString(),
    "2026-03-29T02:00:00.000Z",
  );
  assert.equal(
    autoUpdateDue(
      { ...w, windowStartHour: 2, lastAutoRunAt: null },
      new Date("2026-03-29T01:11:00Z"),
    ),
    false,
  );
});
test("fall DST extends the interval and does not run twice in the repeated hour", () => {
  const w = {
    windowStartHour: 2,
    windowHours: 2,
    timezone: "Europe/Rome",
    lastAutoRunAt: null,
  };
  const first = new Date("2026-10-25T00:11:00Z");
  assert.equal(autoUpdateDue(w, first), true);
  assert.equal(
    updateWindowEndsAt(w, first)?.toISOString(),
    "2026-10-25T03:00:00.000Z",
  );
  assert.equal(
    autoUpdateDue(
      { ...w, lastAutoRunAt: first },
      new Date("2026-10-25T01:11:00Z"),
    ),
    false,
  );
});
test("non-whole-hour offsets use local wall time", () => {
  const w = {
    windowStartHour: 3,
    windowHours: 3,
    timezone: "Asia/Kathmandu",
    lastAutoRunAt: null,
  };
  assert.equal(autoUpdateDue(w, new Date("2026-10-04T22:11:00Z")), true);
  assert.equal(
    updateWindowEndsAt(w, new Date("2026-10-04T22:11:00Z"))?.toISOString(),
    "2026-10-05T00:15:00.000Z",
  );
});
test("a new wave cannot start at the cutoff or after disabling", () => {
  const end = new Date("2026-10-04T06:00:00Z");
  assert.equal(canStartAutoItem(true, end, new Date(end.getTime() - 1)), true);
  assert.equal(canStartAutoItem(true, end, end), false);
  assert.equal(
    canStartAutoItem(false, end, new Date(end.getTime() - 1)),
    false,
  );
  assert.equal(canStartAutoItem(true, null, new Date()), false);
});
