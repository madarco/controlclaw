/**
 * The browser section of a firewall heartbeat, as the control plane reads it. No database.
 * Run: npx tsx "app/(mitm)/lib/access-beat.test.ts"
 */
import assert from "node:assert/strict";
import { accessBeatSchema } from "./firewall.schema";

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

const device = (via: string) => ({
  deviceId: `dev_${via}`,
  userId: "u1",
  email: null,
  label: "Chrome on Mac",
  via,
  createdAt: "2026-09-30T10:00:00.000Z",
  lastUsedAt: "2026-09-30T10:00:00.000Z",
  listed: false,
});

console.log("access beat");

check("a browser a PR 5 firewall enrolled in its migration window is read as enrolled without a code", () => {
  const beat = accessBeatSchema.parse({ origin: null, freeWindow: false, pending: null, devices: [device("code"), device("migration")], deviceCount: 2 });
  assert.deepEqual(
    beat.devices.map((d) => d.via),
    ["code", "tofu"],
  );
});

check("an unknown value is still refused", () => {
  assert.equal(accessBeatSchema.safeParse({ origin: null, freeWindow: false, pending: null, devices: [device("magic")], deviceCount: 1 }).success, false);
});

process.exit(fails ? 1 : 0);
