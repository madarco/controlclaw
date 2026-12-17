import assert from "node:assert/strict";
import { test } from "node:test";
import { countNewer, landedOnTarget, offerUpdateEverything } from "./update-all.schema";
import { UNKNOWN_AVAILABLE } from "./update-available";

/**
 * When the "Update everything" button is drawn (T-100, T-108). The plan's count is what decides;
 * which boxes land in that count is the DB-backed test's job (`update-all.e2e.test.ts`).
 */

test("any box behind: offered, one is enough since the button is in the header", () => {
  assert.equal(offerUpdateEverything({ supported: true, newer: 1 }, null), true);
  assert.equal(offerUpdateEverything({ supported: true, newer: 5 }, null), true);
});

test("nothing behind: not offered", () => {
  assert.equal(offerUpdateEverything({ supported: true, newer: 0 }, null), false);
});

test("a batch in flight keeps the button, whatever the count", () => {
  assert.equal(offerUpdateEverything({ supported: true, newer: 0 }, { id: "b" }), true);
});

test("only rows with newer software found count, not the ones the console could not check", () => {
  const view = (state: "available" | "current" | "unknown") => ({ ...UNKNOWN_AVAILABLE, state });
  assert.equal(
    countNewer([
      { skip: null, available: view("available") },
      { skip: null, available: view("unknown") },
      { skip: null, available: view("current") },
      { skip: "stopped", available: view("available") },
    ]),
    1,
  );
});

test("an unsupported plan, or none yet, is never offered", () => {
  assert.equal(offerUpdateEverything({ supported: false, newer: 3 }, null), false);
  assert.equal(offerUpdateEverything(null, null), false);
  assert.equal(offerUpdateEverything(undefined, { id: "b" }), false);
});

/**
 * `landedOnTarget`: whether a `done` the box reports belongs to this run, by the commit it now runs.
 * It is what lets the gate trust a run that finished between two polls without ever being seen
 * running (prod, 2026-09-30).
 */
const FROM = "8ae4a29";
const TO = "b1d4e8f";
const TO_FULL = "b1d4e8f30022aa77c1934e8f0b2d5a61c7e40099";

test("landedOnTarget: the box reports the target commit, which differs from where it started", () => {
  assert.equal(landedOnTarget(TO_FULL, { fromCommit: FROM, toCommit: TO }), true);
  assert.equal(landedOnTarget(TO, { fromCommit: FROM, toCommit: TO }), true);
});

test("landedOnTarget: still on the old commit is a leftover done, not this run's", () => {
  assert.equal(landedOnTarget("8ae4a29406707fc8510c7027356e374a3b19f1c1", { fromCommit: FROM, toCommit: TO }), false);
});

test("landedOnTarget: an unknown target or starting commit proves nothing", () => {
  assert.equal(landedOnTarget(TO_FULL, { fromCommit: FROM, toCommit: null }), false);
  assert.equal(landedOnTarget(TO_FULL, { fromCommit: null, toCommit: TO }), false);
  assert.equal(landedOnTarget(TO_FULL, { fromCommit: FROM, toCommit: "" }), false);
  assert.equal(landedOnTarget(null, { fromCommit: FROM, toCommit: TO }), false);
});

test("landedOnTarget: a target equal to the starting commit proves nothing", () => {
  assert.equal(landedOnTarget(TO_FULL, { fromCommit: TO, toCommit: TO }), false);
});
