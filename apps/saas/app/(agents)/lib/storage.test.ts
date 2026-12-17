/**
 * Unit tests for the rules of "Add storage" (no DB, no agent).
 * Run: npx tsx "app/(agents)/lib/storage.test.ts"
 */
import assert from "node:assert/strict";
import { deriveRow } from "@/app/(activity)/lib/derive";
import { diskLabel, gbLabel, growChoices, grownMessage, noRoomText, parseStorageInfo } from "./storage";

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

// What a real cx33 answered (pair sg-b, 2026-10-12).
const REAL = { present: true, mounted: true, sizeGb: 45, maxGb: 53, reserveGb: 10, diskBytes: 80279486464, systemUsedBytes: 11976843264, imageBytes: 950726656, fsBytes: 47357829120, usedBytes: 119775232, freeBytes: 45000000000, pending: false };

t("parseStorageInfo keeps the fields the console uses", () => {
  assert.deepEqual(parseStorageInfo(REAL), { present: true, mounted: true, sizeGb: 45, maxGb: 53, diskBytes: 80279486464, usedBytes: 119775232, pending: false });
});

t("parseStorageInfo: no container, a locked one, an interrupted grow", () => {
  assert.equal(parseStorageInfo({ present: false })?.present, false);
  assert.equal(parseStorageInfo({ ...REAL, mounted: false, usedBytes: undefined })?.mounted, false);
  assert.equal(parseStorageInfo({ ...REAL, pending: true })?.pending, true);
});

t("parseStorageInfo refuses what is not that answer", () => {
  for (const bad of [null, "x", [], {}, { present: true }, { ...REAL, sizeGb: "45" }, { ...REAL, sizeGb: 45.5 }, { ...REAL, sizeGb: 0 }, { ...REAL, maxGb: 20 }, { ...REAL, sizeGb: -1 }, { ...REAL, diskBytes: 9e20 }, { ...REAL, maxGb: 1e9 }, { ok: true }]) {
    assert.equal(parseStorageInfo(bad), null, JSON.stringify(bad));
  }
  // A number that is not a size is dropped, not shown.
  assert.equal(parseStorageInfo({ ...REAL, usedBytes: "<b>1</b>" })?.usedBytes, null);
});

t("growChoices: 10 more, twice, and the most the box allows", () => {
  assert.deepEqual(growChoices(20, 53), [30, 40, 53]);
  assert.deepEqual(growChoices(40, 125), [50, 80, 125]);
  assert.deepEqual(growChoices(45, 53), [53]);
  assert.deepEqual(growChoices(20, 30), [30]);
  assert.deepEqual(growChoices(20, 25), [25]);
  assert.deepEqual(growChoices(10, 20), [20]);
});

t("growChoices: nothing when there is no room", () => {
  assert.deepEqual(growChoices(20, 20), []);
  assert.deepEqual(growChoices(70, 53), []);
});

t("sizes are shown in decimal GB, as the meters and the plans name them", () => {
  assert.equal(gbLabel(20), "21 GB");
  assert.equal(gbLabel(40), "43 GB");
  assert.equal(gbLabel(53), "57 GB");
  assert.equal(diskLabel(80279486464), "80 GB");
  assert.equal(diskLabel(40_000_000_000 * 0.98), "40 GB");
  assert.equal(diskLabel(160_000_000_000 * 0.985), "160 GB");
  // What real servers report: a cx23, a cx33 and a cpx32.
  assert.equal(diskLabel(39956590592), "40 GB");
  assert.equal(diskLabel(160921083904), "160 GB");
  assert.equal(diskLabel(123e9), "123 GB");
});

t("the no-room sentence names the server's disk and the two ways out", () => {
  assert.equal(
    noRoomText(40_000_000_000 * 0.98),
    "This server’s disk is 40 GB and the agent’s storage already uses all the space it can. Free some space, or contact support for a server with a larger disk. Changing size adds memory and CPU, not disk.",
  );
});

t("the Activity line says who, what and both sizes", () => {
  assert.equal(grownMessage("marcobot", 20, 40), "Grew the storage of marcobot from 21 GB to 43 GB");
  const row = deriveRow({ id: "e1", type: "storage.grown", createdAt: new Date(0), vmName: "marcobot", payload: { vmId: "v", name: "marcobot", fromGb: 20, toGb: 40 } });
  assert.equal(row.message, "Grew the storage of marcobot from 21 GB to 43 GB");
  assert.equal(row.source, "user");
  // A payload without sizes still reads as a sentence.
  assert.equal(deriveRow({ id: "e2", type: "storage.grown", createdAt: new Date(0), vmName: null, payload: { name: "marcobot", fromGb: "x" } }).message, "Grew the storage of marcobot");
  // An interrupted grow that was finished has no size to grow from.
  assert.equal(deriveRow({ id: "e3", type: "storage.grown", createdAt: new Date(0), vmName: null, payload: { name: "marcobot", toGb: 30, finished: true } }).message, "Finished growing the storage of marcobot to 32 GB");
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nall passed");
