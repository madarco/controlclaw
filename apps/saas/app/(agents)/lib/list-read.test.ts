/**
 * Unit tests for how a failed agents-list read is reported (no DB, no React).
 * Run: npx tsx "app/(agents)/lib/list-read.test.ts"
 */
import assert from "node:assert/strict";
import { foldListRead } from "./list-read";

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

t("the first failure is kept quiet — the firewall is being torn down", () => {
  assert.deepEqual(foldListRead(0, false), { failures: 1, announce: false });
});

t("a second failure in a row is worth saying out loud", () => {
  assert.deepEqual(foldListRead(1, false), { failures: 2, announce: true });
});

t("it keeps announcing while it keeps failing", () => {
  assert.equal(foldListRead(2, false).announce, true);
});

t("a read that works resets the count, so the next hiccup is quiet again", () => {
  assert.deepEqual(foldListRead(3, true), { failures: 0, announce: false });
  assert.equal(foldListRead(foldListRead(3, true).failures, false).announce, false);
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
