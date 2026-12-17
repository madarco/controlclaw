/**
 * The prepaid arithmetic: what the included allowance covers, when credit is touched, and what is
 * left. No database.
 * Run: npx tsx "app/(mitm)/lib/exit-allowance.test.ts"
 */
import assert from "node:assert/strict";
import { applyUsage, BYTES_PER_GB, creditPriceUsd, formatBytes, monthStart, nextResetAt, remainingBytes, RESIDENTIAL_USD_PER_GB } from "./exit-allowance";

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (error) {
    fails++;
    console.log(`  ❌ ${name}: ${(error as Error).message}`);
  }
}

const GB = BYTES_PER_GB;

console.log("exit allowance");

check("the included allowance is spent before any credit", () => {
  const after = applyUsage({ includedBytes: GB, usedBytes: 0, purchasedBytes: 5 * GB }, 0.4 * GB);
  assert.equal(after.usedBytes, 0.4 * GB);
  assert.equal(after.purchasedBytes, 5 * GB, "credit untouched while the month still has some");
});

check("only what runs past the included allowance comes out of credit", () => {
  const after = applyUsage({ includedBytes: GB, usedBytes: 0.8 * GB, purchasedBytes: 5 * GB }, 0.5 * GB);
  assert.equal(after.usedBytes, 1.3 * GB, "used stays the period's true total");
  assert.equal(after.purchasedBytes, 4.7 * GB, "0.3 GB of overage");
});

check("once the month is spent, every byte is credit", () => {
  const after = applyUsage({ includedBytes: GB, usedBytes: 2 * GB, purchasedBytes: 3 * GB }, GB);
  assert.equal(after.purchasedBytes, 2 * GB);
});

check("credit cannot go negative", () => {
  const after = applyUsage({ includedBytes: 0, usedBytes: 0, purchasedBytes: 100 }, 1_000);
  assert.equal(after.purchasedBytes, 0);
  assert.equal(after.usedBytes, 1_000, "the over-run is still recorded, it is just not charged twice");
});

check("a run of small reports lands where one big one would", () => {
  let state = { includedBytes: GB, usedBytes: 0, purchasedBytes: 2 * GB };
  for (let i = 0; i < 30; i++) state = applyUsage(state, 0.1 * GB);
  assert.equal(state.usedBytes, 3 * GB);
  assert.equal(state.purchasedBytes, 0, "1 GB included, then 2 GB of credit");
  assert.equal(remainingBytes(state), 0);
});

check("a zero or negative report changes nothing", () => {
  const before = { includedBytes: GB, usedBytes: 10, purchasedBytes: 5 };
  assert.deepEqual(applyUsage(before, 0), before);
  assert.deepEqual(applyUsage(before, -100), before);
});

check("what is left is the month's remainder plus the credit", () => {
  assert.equal(remainingBytes({ includedBytes: GB, usedBytes: 0.25 * GB, purchasedBytes: 2 * GB }), 2.75 * GB);
  assert.equal(remainingBytes({ includedBytes: GB, usedBytes: 4 * GB, purchasedBytes: 0 }), 0, "never negative");
});

console.log("price and dates");

check("credit is sold at the pass-through rate", () => {
  assert.equal(creditPriceUsd(1), RESIDENTIAL_USD_PER_GB);
  assert.equal(creditPriceUsd(25), 25 * RESIDENTIAL_USD_PER_GB);
});

check("the month rolls on the 1st, UTC", () => {
  const now = new Date("2026-09-23T21:30:00Z");
  assert.equal(monthStart(now).toISOString(), "2026-09-01T00:00:00.000Z");
  assert.equal(nextResetAt(now).toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(nextResetAt(new Date("2026-12-31T23:59:59Z")).toISOString(), "2027-01-01T00:00:00.000Z");
});

check("bytes read the way a person says them", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1_500), "2 KB");
  assert.equal(formatBytes(4_200_000), "4 MB");
  assert.equal(formatBytes(1.5 * GB), "1.5 GB");
  assert.equal(formatBytes(2 * GB), "2 GB");
  assert.equal(formatBytes(42 * GB), "42 GB");
});

process.exit(fails ? 1 : 0);
