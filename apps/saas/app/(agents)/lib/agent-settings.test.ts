/**
 * Unit tests for the pure agent-settings header formatting (no DB calls).
 * Run: npx tsx "app/(agents)/lib/agent-settings.test.ts"
 */
import assert from "node:assert/strict";
import { boxLocationLabel, createdLabel, machineSizeLabel, zoneLabel } from "./agent-settings.schema";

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

t("zones read as people say them", () => {
  assert.equal(zoneLabel("eu"), "EU");
  assert.equal(zoneLabel("usa"), "US");
  assert.equal(zoneLabel("apac"), "APAC");
});

t("the size line is the size's name, then what is known of the machine", () => {
  // The tier first because it is what was picked; the machine's numbers after because they are what was built.
  assert.equal(machineSizeLabel({ cpus: 4, memoryGb: 8, diskGb: 80, limits: false }), "Standard · 4 CPUs · 8 GB memory · 80 GB disk");
  // A disk nobody has measured is left out, not shown as a dash.
  assert.equal(machineSizeLabel({ cpus: 3, memoryGb: 4, diskGb: null, limits: false }), "Small · 3 CPUs · 4 GB memory");
  // Memory that matches no tier (an old hand-made box) has no tier name.
  assert.equal(machineSizeLabel({ cpus: 2, memoryGb: 2, diskGb: 40, limits: false }), "2 CPUs · 2 GB memory · 40 GB disk");
  // A box in Docker: its container's limits, never a tier.
  assert.equal(machineSizeLabel({ cpus: 1, memoryGb: 2, diskGb: null, limits: true }), "1 CPU · 2 GB memory (container limits)");
  // Nothing known: no line.
  assert.equal(machineSizeLabel({ cpus: null, memoryGb: null, diskGb: null, limits: false }), null);
});

t("the location line names the city, falling back to the region for an older box", () => {
  assert.equal(boxLocationLabel("nbg1", "eu"), "Nuremberg, Germany");
  assert.equal(boxLocationLabel("ash", "usa"), "Ashburn, United States");
  // Created before `internal_zone` was recorded, or holding something we do not recognise.
  assert.equal(boxLocationLabel(null, "eu"), "EU");
  assert.equal(boxLocationLabel("lhr1", "usa"), "US");
});

t("the created date is UTC, so the server and the client agree", () => {
  // 00:30 UTC on the 2nd is still the 1st in a UTC-2 browser; pinning the zone keeps the
  // server-rendered string identical to the hydrated one.
  assert.equal(createdLabel("2026-09-02T00:30:00.000Z"), "2 Sep 2026");
  assert.equal(createdLabel("2026-12-31T23:59:59.000Z"), "31 Dec 2026");
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
