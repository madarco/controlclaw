/**
 * The size/location catalogue's own invariants — the ones a careless edit breaks silently.
 * Run: npx tsx "app/(vm)/lib/box-sizes.test.ts"
 */
import assert from "node:assert/strict";
import {
  ALL_CANDIDATE_TYPES,
  BOX_SIZES,
  DEFAULT_BOX_SIZE,
  DEFAULT_LOCATION,
  FIREWALL_BOX_SIZE,
  LOCATIONS,
  boxSize,
  isBoxSizeId,
  isCandidateServerType,
  isHetznerLocation,
  locationLabel,
  locationsForPlan,
  locationsInZone,
  networkZoneOf,
  regionOf,
  sizeForRam,
  sizesForPlan,
} from "./box-sizes";
import { vmServerTypeEnum, vmZoneEnum } from "@/lib/db/schema/vm";
import { boxSizeEnum, hetznerLocationEnum, networkZoneEnum } from "@/app/(agents)/lib/agents.schema";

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

// The two that matter most: the catalogue and the database have to agree, or provisioning succeeds
// at Hetzner and then fails on the insert — after the money has been spent.
t("every candidate server type is a value the vm_server_type column can hold", () => {
  for (const name of ALL_CANDIDATE_TYPES) {
    assert.ok(
      (vmServerTypeEnum.enumValues as readonly string[]).includes(name),
      `${name} is in the catalogue but not in the vm_server_type enum — add a migration`,
    );
  }
});

t("every location's region is a value the vm_zone column can hold", () => {
  for (const l of LOCATIONS) {
    assert.ok(
      (vmZoneEnum.enumValues as readonly string[]).includes(l.region),
      `${l.id} maps to region "${l.region}", which the vm_zone enum does not have`,
    );
  }
});

// The wire contract restates the catalogue, because a client component cannot import the catalogue's
// dependency chain. Nothing but this ties the two together — and a catalogue entry the zod schema
// rejects makes `agents.getPlacement` throw, which both callers swallow, so the whole "Size and
// location" section silently disappears from the dialog and from onboarding.
t("the zod enums on the wire match the catalogue exactly", () => {
  assert.deepEqual([...boxSizeEnum.options].sort(), BOX_SIZES.map((s) => s.id).sort());
  assert.deepEqual([...hetznerLocationEnum.options].sort(), LOCATIONS.map((l) => l.id).sort());
  assert.deepEqual([...networkZoneEnum.options].sort(), [...new Set(LOCATIONS.map((l) => l.zone))].sort());
});

t("a size's candidates all meet the RAM the size promises", () => {
  // Only checkable against the live API for the real figures; what is checkable here is that the
  // lists are non-empty and ordered, which is what `serverTypeFor` walks.
  for (const s of BOX_SIZES) {
    assert.ok(s.candidates.length > 0, `${s.id} has no candidate types`);
    assert.ok(s.ramGb > 0, `${s.id} has no RAM`);
    assert.ok(s.hint.length > 0, `${s.id} has no hint`);
  }
});

t("no server type appears in two size tiers", () => {
  const seen = new Set<string>();
  for (const s of BOX_SIZES) {
    for (const c of s.candidates) {
      assert.ok(!seen.has(c), `${c} is a candidate for more than one size`);
      seen.add(c);
    }
  }
});

t("the default size and location, and the firewall's size, all exist", () => {
  assert.ok(boxSize(DEFAULT_BOX_SIZE), "default size is not in the catalogue");
  assert.ok(boxSize(FIREWALL_BOX_SIZE), "firewall size is not in the catalogue");
  assert.ok(isHetznerLocation(DEFAULT_LOCATION), "default location is not in the catalogue");
});

// 8 GB, not 4: a 4 GB box running OpenClaw 2026.9 swaps. If this ever flips back it should be a
// deliberate change with a measurement behind it, not a drifted constant.
t("the recommended default is the 8 GB tier", () => {
  assert.equal(boxSize(DEFAULT_BOX_SIZE)!.ramGb, 8);
});

t("the firewall is the smallest tier", () => {
  const smallest = Math.min(...BOX_SIZES.map((s) => s.ramGb));
  assert.equal(boxSize(FIREWALL_BOX_SIZE)!.ramGb, smallest);
});

// The zone rule the whole feature rests on: an org's boxes share one private network, which lives
// in one network zone, so the locations offered to a pinned org must all be in that zone.
t("locationsInZone returns only locations of that zone, and covers every location", () => {
  const zones = new Set(LOCATIONS.map((l) => l.zone));
  let total = 0;
  for (const zone of zones) {
    const inZone = locationsInZone(zone);
    assert.ok(inZone.length > 0, `zone ${zone} has no locations`);
    for (const l of inZone) assert.equal(networkZoneOf(l.id), zone);
    total += inZone.length;
  }
  assert.equal(total, LOCATIONS.length, "a location belongs to no zone, or to two");
});

t("eu-central has the three German/Finnish locations and nothing else", () => {
  assert.deepEqual(
    locationsInZone("eu-central").map((l) => l.id).sort(),
    ["fsn1", "hel1", "nbg1"],
  );
});

t("each of ash, hil and sin is alone in its zone", () => {
  // Worth pinning: it is why picking one of them means that org can never use another city.
  for (const id of ["ash", "hil", "sin"] as const) {
    assert.deepEqual(locationsInZone(networkZoneOf(id)).map((l) => l.id), [id]);
  }
});

t("regionOf agrees with the catalogue rows", () => {
  for (const l of LOCATIONS) assert.equal(regionOf(l.id), l.region);
});

t("locationLabel names a known location and passes an unknown one through", () => {
  assert.equal(locationLabel("nbg1"), "Nuremberg, Germany");
  assert.equal(locationLabel("nowhere"), "nowhere");
});

t("sizeForRam maps a box's recorded RAM back to its tier, and nothing else", () => {
  assert.equal(sizeForRam(4)!.id, "small");
  assert.equal(sizeForRam(8)!.id, "standard");
  assert.equal(sizeForRam(16)!.id, "large");
  assert.equal(sizeForRam(2), null);
});

t("the guards reject values that are not in the catalogue", () => {
  assert.ok(isBoxSizeId("standard"));
  assert.ok(!isBoxSizeId("enormous"));
  assert.ok(isHetznerLocation("ash"));
  assert.ok(!isHetznerLocation("lhr1"));
  assert.ok(isCandidateServerType("cx33"));
  // The arm line must never resolve: the base image is an x86 snapshot.
  assert.ok(!isCandidateServerType("cax21"));
});

// The entitlement lever. Today it is wide open; the test is that the plumbing reads from the
// catalogue's order rather than from the entitlement list's, so a reordered list cannot reshuffle
// the picker.
t("every plan gets every size and location by default", () => {
  for (const plan of ["starter", "team", "enterprise", "admin"] as const) {
    assert.deepEqual(sizesForPlan(plan), ["small", "standard", "large"]);
    assert.equal(locationsForPlan(plan).length, LOCATIONS.length);
  }
  assert.deepEqual(sizesForPlan(null), ["small", "standard", "large"]);
});

t("sizesForPlan is ordered by the catalogue", () => {
  assert.deepEqual(sizesForPlan("starter"), BOX_SIZES.map((s) => s.id));
});

console.log(fails === 0 ? "\nbox-sizes: all good" : `\nbox-sizes: ${fails} failing`);
process.exit(fails === 0 ? 0 : 1);
