/**
 * Which machine a size is tried as in a location, in what order, and what the availability hint means.
 *
 * The fixtures are the real shape of `/server_types` and `/datacenters` with the flags Hetzner
 * reported on 2026-09-28 — **and that day we also measured what it would actually build**, by creating
 * and immediately deleting one server of every type in every EU location:
 *
 * | Location | the flags said | `POST /servers` did |
 * | --- | --- | --- |
 * | `nbg1`, `fsn1` | `cx` line not `available` | built all three |
 * | `nbg1` | `cpx21/31/41` `supported` | 422 unsupported location |
 * | `hel1` | `cx` line not `available` | 412 `resource_unavailable` (correct) |
 *
 * So the tests below encode the rule that came out of it: **order by `supported`, never exclude on
 * `available`.**
 *
 * Run: npx tsx "app/(vm)/lib/capacity.test.ts"
 */
import assert from "node:assert/strict";
import { buildSnapshot as build, candidatesFor, resolveFrom, type ServerTypesResponse } from "./capacity.server";
import { boxSize, type BoxSizeId, type HetznerLocation } from "./box-sizes";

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

const TYPES: ServerTypesResponse = {
  server_types: [
    { id: 1, name: "cx23", cores: 2, memory: 4, disk: 40, architecture: "x86" },
    { id: 2, name: "cx33", cores: 4, memory: 8, disk: 80, architecture: "x86" },
    { id: 3, name: "cx43", cores: 8, memory: 16, disk: 160, architecture: "x86" },
    { id: 4, name: "cpx21", cores: 3, memory: 4, disk: 80, architecture: "x86" },
    { id: 5, name: "cpx31", cores: 4, memory: 8, disk: 160, architecture: "x86" },
    { id: 6, name: "cpx41", cores: 8, memory: 16, disk: 240, architecture: "x86" },
    { id: 7, name: "cpx22", cores: 2, memory: 4, disk: 80, architecture: "x86" },
    { id: 8, name: "cpx32", cores: 4, memory: 8, disk: 160, architecture: "x86" },
    { id: 9, name: "cpx42", cores: 8, memory: 16, disk: 320, architecture: "x86" },
    // Same RAM as `small`, cheaper, and never allowed: the base image is an x86 snapshot.
    { id: 10, name: "cax11", cores: 2, memory: 4, disk: 40, architecture: "arm" },
  ],
};

const dc = (name: string, location: string, supported: number[], available: number[]) => ({
  name,
  location: { name: location },
  server_types: { supported, available },
});

/** The old `/datacenters` shape these fixtures were measured in: which types a place lists, and which it says it has. */
type DatacentersResponse = { datacenters: Array<ReturnType<typeof dc>> };

/**
 * The same facts as Hetzner gives them now: on each type, the locations that list it, with
 * `available`. A location with two datacenters has the type if either does.
 */
function withLocations(types: ServerTypesResponse, dcs: DatacentersResponse): ServerTypesResponse {
  return {
    server_types: (types.server_types ?? []).map((t) => {
      const byName = new Map<string, boolean>();
      for (const d of dcs.datacenters) if (d.server_types.supported.includes(t.id)) byName.set(d.location.name, (byName.get(d.location.name) ?? false) || d.server_types.available.includes(t.id));
      return { ...t, locations: [...byName].map(([name, available]) => ({ name, available, recommended: false, deprecation: null })) };
    }),
  };
}
const buildSnapshot = (types: ServerTypesResponse, dcs: DatacentersResponse) => build(withLocations(types, dcs));

const DCS: DatacentersResponse = {
  datacenters: [
    // Nuremberg: the cx line is in stock; the older cpx half is not.
    dc("nbg1-dc3", "nbg1", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [1, 2, 3, 7, 8, 9, 10]),
    // Falkenstein and Helsinki: the cx line is supported but sold out.
    dc("fsn1-dc14", "fsn1", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [7, 8, 9, 10]),
    dc("hel1-dc2", "hel1", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [7, 8, 9, 10]),
    // Ashburn: no cx line at all, and the newer cpx half is not offered either.
    dc("ash-dc1", "ash", [4, 5, 6], [4, 5, 6]),
    dc("hil-dc1", "hil", [4, 5, 6], [4, 5, 6]),
    // Singapore: cpx only, newer half in stock.
    dc("sin-dc1", "sin", [4, 5, 6, 7, 8, 9], [7, 8, 9]),
  ],
};

const snap = buildSnapshot(TYPES, DCS);

/** The order the create loop will try, for one cell. */
const orderIn = (s: ReturnType<typeof buildSnapshot>, size: BoxSizeId, location: HetznerLocation) =>
  candidatesFor(s, size, location).order;

t("the arm line never reaches the snapshot", () => {
  assert.ok(!snap.specs.has("cax11" as never), "cax11 is in the specs map");
  for (const [, stock] of snap.byLocation) {
    assert.ok(!(stock as Map<string, boolean>).has("cax11"), "cax11 is offered in some location");
  }
});

// The finding that reshaped this module. `available` said the cx line was empty in nbg1 and fsn1;
// Hetzner built every one of them. Excluding on it would have moved every EU customer off a €6.49
// cx23 and onto a €22.99 cpx22 for the identical 4 GB size.
t("a candidate flagged out of stock is still preferred, and still tried first", () => {
  // In this fixture fsn1 has the whole cx line flagged unavailable. cx43 is still what the picker
  // shows and what the create loop asks for first — which is the point: Hetzner built it anyway.
  const combo = resolveFrom(snap, "large", "fsn1");
  assert.equal(combo.machine?.serverType, "cx43", "the cheap type is still what we show and try");
  assert.equal(orderIn(snap, "large", "fsn1")[0], "cx43");
  // And the cheap type stays ahead of the one that IS flagged available.
  assert.ok(orderIn(snap, "large", "fsn1").indexOf("cx43") < orderIn(snap, "large", "fsn1").indexOf("cpx42"));
});

t("in Nuremberg every size prefers its cheapest candidate", () => {
  assert.equal(resolveFrom(snap, "small", "nbg1").machine?.serverType, "cx23");
  assert.equal(resolveFrom(snap, "standard", "nbg1").machine?.serverType, "cx33");
  assert.equal(resolveFrom(snap, "large", "nbg1").machine?.serverType, "cx43");
});

// The other half of the finding: `supported` over-reports, so it is used for ORDER. Without that,
// Ashburn was shown Nuremberg's specs and every create there burned a guaranteed-422 first attempt.
t("in Ashburn, where the cx line does not exist, the cpx type is preferred and ordered first", () => {
  const combo = resolveFrom(snap, "small", "ash");
  assert.equal(combo.machine?.serverType, "cpx21", "not cx23, which ash does not sell");
  assert.equal(combo.machine?.vcpu, 3, "and the specs are Ashburn's, not Nuremberg's");
  assert.equal(orderIn(snap, "small", "ash")[0], "cpx21");
  assert.equal(resolveFrom(snap, "small", "nbg1").machine?.vcpu, 2, "which really do differ");
});

t("a type the location does not claim stays in the order, at the back", () => {
  // Never dropped: the one flag proved wrong in the other direction is `available`, and a wrongly
  // dropped candidate is the expensive mistake.
  const order = orderIn(snap, "small", "ash");
  assert.deepEqual(order, ["cpx21", "cx23", "cpx22"]);
});

t("every candidate of a tier is in its order exactly once", () => {
  for (const loc of ["nbg1", "fsn1", "hel1", "ash", "hil", "sin"] as const) {
    for (const size of ["small", "standard", "large"] as const) {
      const order = orderIn(snap, size, loc);
      assert.equal(new Set(order).size, order.length, `${size}/${loc} repeats a candidate`);
      assert.equal(order.length, 3, `${size}/${loc} lost a candidate`);
    }
  }
});

t("a location Hetzner never described still shows the tier's own machine, and no hint", () => {
  // `/datacenters` came back empty but `/server_types` did not, so the specs are known even though
  // nothing is known about that city. Showing them beats a blank row, and the create loop decides.
  const bare = buildSnapshot(TYPES, { datacenters: [] });
  const combo = resolveFrom(bare, "standard", "nbg1");
  assert.equal(combo.machine?.serverType, "cx33");
  assert.equal(combo.likelyShort, false, "nothing is known, so nothing is claimed");
  assert.deepEqual(orderIn(bare, "standard", "nbg1"), ["cx33", "cpx31", "cpx32"], "catalogue order");
});

t("a size Hetzner describes no types for at all has no specs", () => {
  const nothing = buildSnapshot({ server_types: [] }, { datacenters: [] });
  assert.equal(resolveFrom(nothing, "standard", "nbg1").machine, null);
});

t("likelyShort is set only when every type the location claims is flagged empty", () => {
  // hel1 in this fixture: cx line flagged empty, cpx2x available → not "short".
  assert.equal(resolveFrom(snap, "large", "hel1").likelyShort, false);
  const allEmpty = buildSnapshot(TYPES, { datacenters: [dc("nbg1-dc3", "nbg1", [1, 2, 3], [])] });
  assert.equal(resolveFrom(allEmpty, "large", "nbg1").likelyShort, true);
});

t("a type the location does not claim never makes a combo look short", () => {
  // ash claims only cpx21/31/41 and has them all. cx23 being absent says nothing about stock.
  assert.equal(resolveFrom(snap, "small", "ash").likelyShort, false);
});

t("a candidate with less RAM than its tier promises is never preferred", () => {
  const lying: ServerTypesResponse = {
    server_types: [
      { id: 2, name: "cx33", cores: 4, memory: 4, disk: 80, architecture: "x86" },
      { id: 8, name: "cpx32", cores: 4, memory: 8, disk: 160, architecture: "x86" },
    ],
  };
  const snapshot = buildSnapshot(lying, { datacenters: [dc("nbg1-dc3", "nbg1", [2, 8], [2, 8])] });
  const combo = resolveFrom(snapshot, "standard", "nbg1");
  assert.equal(combo.machine?.serverType, "cpx32", "the under-sized cx33 is skipped");
  assert.ok(!orderIn(snapshot, "standard", "nbg1").includes("cx33"), "and never tried");
});

t("a type in stock in one datacenter of a location counts as in stock there", () => {
  // Hetzner picks the datacenter itself when given a location, so any one of them is enough.
  const twoDcs = buildSnapshot(TYPES, {
    datacenters: [dc("nbg1-dc3", "nbg1", [3], []), dc("nbg1-dc4", "nbg1", [3], [3])],
  });
  assert.equal(resolveFrom(twoDcs, "large", "nbg1").likelyShort, false);
});

t("and one flagged empty in every datacenter of a location is hinted short", () => {
  const twoDcs = buildSnapshot(TYPES, {
    datacenters: [dc("nbg1-dc3", "nbg1", [3], []), dc("nbg1-dc4", "nbg1", [3], [])],
  });
  assert.equal(resolveFrom(twoDcs, "large", "nbg1").likelyShort, true);
});

// The invariant that makes a fallthrough safe to do without asking: whatever we land on is never
// worse than what the picker showed.
t("no later candidate of a tier is worse than the one shown", () => {
  for (const size of ["small", "standard", "large"] as const) {
    const specs = boxSize(size)!.candidates.map((c) => snap.specs.get(c)!).filter(Boolean);
    const first = specs[0]!;
    for (const spec of specs.slice(1)) {
      assert.equal(spec.ramGb, first.ramGb, `${spec.serverType} changes the RAM the size promises`);
      assert.ok(spec.vcpu >= first.vcpu, `${spec.serverType} has fewer vCPU than ${first.serverType}`);
      assert.ok(spec.diskGb >= first.diskGb, `${spec.serverType} has less disk than ${first.serverType}`);
    }
  }
});

// What Hetzner answers now (2026-10-12): a type withdrawn from a location is still listed there,
// with the date after which it cannot be ordered. That is the 422 the older cpx line gave in the EU.
t("a type withdrawn from a location is tried after the ones sold there, and is not the machine shown", () => {
  const loc = (name: string, available: boolean, gone?: string) => ({ name, available, recommended: false, deprecation: gone ? { announced: "2025-10-16T06:00:00Z", unavailable_after: gone } : null });
  const now = new Date("2026-10-12T12:00:00Z");
  const types: ServerTypesResponse = {
    server_types: [
      { id: 2, name: "cx33", cores: 4, memory: 8, disk: 80, architecture: "x86", locations: [loc("nbg1", false), loc("hel1", false)] },
      { id: 5, name: "cpx31", cores: 4, memory: 8, disk: 160, architecture: "x86", locations: [loc("nbg1", false, "2025-12-31T23:59:59Z"), loc("ash", true)] },
      { id: 8, name: "cpx32", cores: 4, memory: 8, disk: 160, architecture: "x86", locations: [loc("nbg1", true), loc("hel1", true, "2027-01-01T00:00:00Z")] },
    ],
  };
  const s = build(types, now);
  const order = orderIn(s, "standard", "nbg1");
  // Still in the list (nothing is excluded), behind both types Nuremberg sells.
  assert.ok(order.includes("cpx31"));
  assert.ok(order.indexOf("cpx31") > order.indexOf("cx33") && order.indexOf("cpx31") > order.indexOf("cpx32"), order.join(","));
  assert.equal(s.byLocation.get("nbg1")?.has("cpx31"), false);
  // In Ashburn it is the one type sold, so it is first and it is what the picker shows.
  assert.equal(orderIn(s, "standard", "ash")[0], "cpx31");
  assert.equal(resolveFrom(s, "standard", "ash").machine?.serverType, "cpx31");
  // A withdrawal that has not happened yet changes nothing.
  assert.equal(s.byLocation.get("hel1")?.has("cpx32"), true);
  assert.equal(build(types, new Date("2027-06-01T00:00:00Z")).byLocation.get("hel1")?.has("cpx32"), false);
  // Out of stock is a hint, never an exclusion: cx33 stays first in Nuremberg.
  assert.equal(order[0], "cx33");
  assert.equal(resolveFrom(s, "standard", "nbg1").likelyShort, false);
});

t("an answer with no list of locations gives no order and no hint, and every candidate is still tried", () => {
  const s = build({ server_types: [{ id: 2, name: "cx33", cores: 4, memory: 8, disk: 80, architecture: "x86" }] });
  assert.equal(s.byLocation.size, 0);
  assert.deepEqual(orderIn(s, "standard", "nbg1"), [...boxSize("standard")!.candidates]);
  assert.equal(resolveFrom(s, "standard", "nbg1").likelyShort, false);
});

console.log(fails === 0 ? "\ncapacity: all good" : `\ncapacity: ${fails} failing`);
process.exit(fails === 0 ? 0 : 1);
