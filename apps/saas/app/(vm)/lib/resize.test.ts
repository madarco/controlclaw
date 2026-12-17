/**
 * Resizing an agent: the disk rule, and everything that follows from it.
 *
 * The rule is Hetzner's, quoted from the `change_type` endpoint's own documentation (and checked
 * against `packages/hetzner-cloud/types.ts`, which is generated from their OpenAPI spec):
 *
 * > You can only migrate to Server types with the same `storage_type` and **equal or bigger disks**.
 * > Shrinking disks is not possible as it might destroy data.
 * >
 * > If the disk gets upgraded, the Server type can not be downgraded any more. If you plan to
 * > downgrade the Server type, set `upgrade_disk` to `false`.
 *
 * We always send `upgrade_disk: false`, so the comparison is against the box's REAL disk rather
 * than the nominal disk of whatever type it currently is. That is what makes Standard → Large →
 * Standard work, and it is also why a box CREATED at a big type can never be made smaller. Both are
 * asserted below with the real Hetzner numbers from 2026-09-28.
 *
 * Run: npx tsx "app/(vm)/lib/resize.test.ts"
 */
import assert from "node:assert/strict";
import {
  billingDeltaLabel,
  currentSizeOf,
  fitsDiskRule,
  monthlyDeltaUsd,
  resizeTargets,
  sizeLabelOf,
  targetTypesFor,
  type ResizeCandidate,
} from "./resize";
import type { BoxSizeId, ServerTypeName } from "./box-sizes";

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

/** The disks Hetzner advertises, as measured on 2026-09-28. */
const DISK: Record<ServerTypeName, number> = {
  cx23: 40,
  cx33: 80,
  cx43: 160,
  cpx21: 80,
  cpx22: 80,
  cpx31: 160,
  cpx32: 160,
  cpx41: 240,
  cpx42: 320,
};

const VCPU: Record<ServerTypeName, number> = {
  cx23: 2,
  cx33: 4,
  cx43: 8,
  cpx21: 3,
  cpx22: 2,
  cpx31: 4,
  cpx32: 4,
  cpx41: 8,
  cpx42: 8,
};

const cand = (...types: ServerTypeName[]): ResizeCandidate[] => types.map((serverType) => ({ serverType, diskGb: DISK[serverType] }));

const SPECS = Object.fromEntries(
  (Object.keys(DISK) as ServerTypeName[]).map((n) => [n, { vcpu: VCPU[n], diskGb: DISK[n] }]),
) as Partial<Record<ServerTypeName, { vcpu: number; diskGb: number }>>;

const ALL: BoxSizeId[] = ["small", "standard", "large"];

/** Nuremberg: the whole `cx` line, ordered first because the location claims it. */
const NBG = {
  small: cand("cx23", "cpx21", "cpx22"),
  standard: cand("cx33", "cpx31", "cpx32"),
  large: cand("cx43", "cpx41", "cpx42"),
};

/** Falkenstein with the `cx` line sold out: each size falls through to the newer `cpx` half. */
const FSN = {
  small: cand("cpx22", "cx23"),
  standard: cand("cpx32", "cx33"),
  large: cand("cpx42", "cx43"),
};

console.log("\nThe disk rule");

t("equal passes — that is what makes a resize reversible", () => {
  assert.equal(fitsDiskRule(80, 80), true);
});

t("bigger passes, smaller does not", () => {
  assert.equal(fitsDiskRule(160, 80), true);
  assert.equal(fitsDiskRule(40, 80), false);
});

t("an unknown candidate disk passes — a failed stock read must not narrow what is allowed", () => {
  assert.equal(fitsDiskRule(null, 80), true);
});

t("an unknown current disk passes, and the change_type call decides", () => {
  assert.equal(fitsDiskRule(40, 0), true);
});

console.log("\nPicking the type to migrate onto");

t("a cx33 box (80 GB) can go to Large: every Large candidate is at least 80", () => {
  const { usable, tooSmall } = targetTypesFor({ candidates: NBG.large, currentDiskGb: 80 });
  assert.deepEqual(usable, ["cx43", "cpx41", "cpx42"]);
  assert.deepEqual(tooSmall, []);
});

t("and it can come back, because upgrade_disk:false left the disk at 80", () => {
  const { usable } = targetTypesFor({ candidates: NBG.standard, currentDiskGb: 80 });
  assert.deepEqual(usable, ["cx33", "cpx31", "cpx32"]);
});

t("catalogue order is kept — the cheapest candidate is still tried first", () => {
  const { usable } = targetTypesFor({ candidates: FSN.large, currentDiskGb: 80 });
  assert.deepEqual(usable, ["cpx42", "cx43"]);
});

t("a 160 GB box cannot become Small: cx23 is 40 and both cpx smalls are 80", () => {
  const { usable, tooSmall } = targetTypesFor({ candidates: NBG.small, currentDiskGb: 160 });
  assert.deepEqual(usable, []);
  assert.deepEqual(tooSmall.map((c) => c.serverType), ["cx23", "cpx21", "cpx22"]);
});

t("a Large created in Falkenstein (cpx42, 320 GB) can never be Standard again", () => {
  const { usable } = targetTypesFor({ candidates: FSN.standard, currentDiskGb: 320 });
  assert.deepEqual(usable, [], "no Standard machine has a 320 GB disk");
});

t("a partly-usable list keeps only the candidates that fit, in order", () => {
  // A 160 GB box asking for Standard: cx33 (80) is out, both cpx (160) are in.
  const { usable, tooSmall } = targetTypesFor({ candidates: NBG.standard, currentDiskGb: 160 });
  assert.deepEqual(usable, ["cpx31", "cpx32"]);
  assert.deepEqual(tooSmall.map((c) => c.serverType), ["cx33"]);
});

console.log("\nThe rows the dialog renders");

const rows = (over: Partial<Parameters<typeof resizeTargets>[0]> = {}) =>
  resizeTargets({
    currentSize: "standard",
    currentDiskGb: 80,
    allowedSizes: ALL,
    candidatesBySize: NBG,
    specs: SPECS,
    ...over,
  });

t("the current size is marked and not selectable", () => {
  const row = rows().find((r) => r.size === "standard")!;
  assert.equal(row.current, true);
  assert.equal(row.blocked, "current");
});

t("every row shows the BOX's disk, never the machine's — a resize does not grow one", () => {
  for (const row of rows()) {
    if (row.machine) assert.equal(row.machine.diskGb, 80, `${row.size} advertised ${row.machine?.diskGb}`);
  }
});

t("a size the plan does not include is blocked and says so", () => {
  const row = rows({ allowedSizes: ["small", "standard"] }).find((r) => r.size === "large")!;
  assert.equal(row.blocked, "plan");
  assert.match(row.note ?? "", /plan/i);
});

t("a size the disk rules out is blocked, and the note names the disk", () => {
  const row = rows({ currentSize: "large", currentDiskGb: 320, candidatesBySize: FSN }).find((r) => r.size === "standard")!;
  assert.equal(row.blocked, "disk");
  assert.match(row.note ?? "", /320 GB/);
  assert.match(row.note ?? "", /cannot shrink a disk/i);
});

t("short stock is a warning on a usable row, never a block", () => {
  const row = rows({ likelyShortBySize: { large: true } }).find((r) => r.size === "large")!;
  assert.equal(row.blocked, null);
  assert.equal(row.likelyShort, true);
});

t("a blocked row is never also flagged short — one reason at a time", () => {
  const row = rows({ allowedSizes: ["standard"], likelyShortBySize: { large: true } }).find((r) => r.size === "large")!;
  assert.equal(row.blocked, "plan");
  assert.equal(row.likelyShort, false);
});

t("the first usable candidate supplies the specs, not the first candidate", () => {
  // A 160 GB box: cx33 is too small, so Standard's numbers must come from cpx31.
  const row = rows({ currentDiskGb: 160 }).find((r) => r.size === "standard")!;
  assert.equal(row.machine?.serverType, "cpx31");
  assert.equal(row.machine?.vcpu, 4);
});

console.log("\nWhat it costs");

t("without the organization's bill, the change is the two EU servers' difference", () => {
  assert.equal(monthlyDeltaUsd("standard", "large"), 11.05);
  assert.equal(monthlyDeltaUsd("large", "standard"), -11.05);
  assert.equal(monthlyDeltaUsd("small", "standard"), 4.55);
});

t("the label says which way the bill moves, to the cent", () => {
  assert.match(billingDeltaLabel("standard", "large"), /\$11\.05 more/);
  assert.match(billingDeltaLabel("large", "standard"), /\$11\.05 less/);
  assert.match(billingDeltaLabel("small", "standard", 5), /\$5 more/);
  assert.match(billingDeltaLabel("small", "standard", 0), /No change/);
});

console.log("\nNaming a box's size");

t("memory decides the tier, the same way billing counts Large agents", () => {
  assert.equal(currentSizeOf(4), "small");
  assert.equal(currentSizeOf(8), "standard");
  assert.equal(currentSizeOf(16), "large");
});

t("a box whose memory matches no tier has no size, and is named by its memory", () => {
  assert.equal(currentSizeOf(2), null);
  assert.equal(sizeLabelOf(2), "2 GB");
});

if (fails) {
  console.error(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nAll good.");
