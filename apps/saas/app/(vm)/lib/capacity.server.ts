import "server-only";
import { hcloudFetch } from "./hetzner";
import {
  BOX_SIZES,
  type BoxSizeId,
  type HetznerLocation,
  type ServerTypeName,
  LOCATIONS,
  boxSize,
  isCandidateServerType,
  locationsInZone,
  networkZoneOf,
} from "./box-sizes";

/**
 * What Hetzner can actually build right now.
 *
 * Two things this answers that the static catalogue cannot:
 *
 * - **Which server type provides a size in a given location.** The `cx` line is eu-central only;
 *   the US and Singapore have `cpx`. See `box-sizes.ts`.
 * - **A hint about stock.** A hint, and nothing more — see below.
 *
 * **Where it comes from.** `GET /server_types` alone: each type lists the locations it is sold in,
 * and for each one whether Hetzner says it has stock (`available`) and whether the type is being
 * withdrawn there (`deprecation.unavailable_after`). Until 2026-06 this was read from
 * `GET /datacenters` (`server_types.supported` / `.available`), which Hetzner has removed: it now
 * answers 410 `deprecated_api_endpoint`, and that failed this whole lookup on every create.
 *
 * **Hetzner's placement metadata is advisory, and it is wrong in both directions.** Measured by
 * creating and immediately deleting a server of every candidate type in every EU location
 * (2026-09-28):
 *
 * | Location | `/datacenters` said | What `POST /servers` did |
 * | --- | --- | --- |
 * | `nbg1`, `fsn1` | the whole `cx` line is **not** `available` | built every one of them |
 * | `nbg1` | `cpx21`/`cpx31`/`cpx41` are `supported` | **422** `invalid_input`, "unsupported location for server type" |
 * | `hel1` | the `cx` line is not `available` | **412** `resource_unavailable` — correct |
 *
 * (The second row is explained by the new answer: those types are withdrawn from the EU locations,
 * with a date, and a location whose date has passed is no longer counted as selling the type.)
 *
 * So `available` under-reports and `supported` over-reports. Believing `available` would have been
 * expensive, not merely wrong: it would have pushed every EU customer off a €6.49 `cx23` and onto a
 * €22.99 `cpx22` for the identical 4 GB size.
 *
 * Therefore **nothing here excludes a candidate.** `serverTypeCandidatesFor` returns the tier's
 * whole list in catalogue order, and `provisioning.ts` tries them in that order until one builds —
 * the create call is the only authority. This snapshot exists to show specs in the picker and to
 * flag a combination as *likely* short, never to gate one.
 *
 * Cached for a minute in module scope: the create-agent dialog asks on every open, and a Vercel
 * lambda's memory is the right lifetime for it. A failed lookup is never cached, and never fatal.
 */

/** The Hetzner payload the snapshot is built from. Exported so the tests can build it. */
export type ServerTypesResponse = {
  server_types?: Array<{
    id: number;
    name: string;
    cores: number;
    memory: number;
    disk: number;
    architecture?: string;
    deprecated?: string | boolean | null;
    /**
     * Where the type is sold. `available`: Hetzner says it has stock there now. `deprecation`: it
     * is being withdrawn from that location, and cannot be ordered after `unavailable_after`.
     */
    locations?: Array<{
      name: string;
      available?: boolean;
      recommended?: boolean;
      deprecation?: { announced?: string; unavailable_after?: string } | null;
    }>;
  }>;
};

/** One machine a size resolves to in one location. */
export type ResolvedMachine = {
  serverType: ServerTypeName;
  vcpu: number;
  ramGb: number;
  diskGb: number;
};

export type PlacementCombo = {
  size: BoxSizeId;
  location: HetznerLocation;
  /**
   * The machine we will TRY FIRST — the tier's preferred candidate. Null only when Hetzner never
   * mentioned this location at all. A fallthrough can land on a later candidate, which by the
   * catalogue's ordering rule is never worse (same RAM, at least as much vCPU and disk).
   */
  machine: ResolvedMachine | null;
  /**
   * Advisory only: every candidate this location knows about is flagged out of stock. NOT a gate —
   * the flag under-reports badly (see the header), so the picker warns and still lets it be chosen.
   */
  likelyShort: boolean;
};

export type CapacityView = {
  combos: PlacementCombo[];
  /** The Hetzner lookup failed, so there are no specs to show and no hint to give. */
  capacityUnknown: boolean;
};

const TTL_MS = 60_000;

export type Snapshot = {
  /** location → { typeName → inStock } for every CATALOGUE type that location supports. */
  byLocation: Map<string, Map<ServerTypeName, boolean>>;
  specs: Map<ServerTypeName, ResolvedMachine>;
};

let cache: { at: number; snapshot: Snapshot } | null = null;
let inFlight: Promise<Snapshot> | null = null;

/**
 * Fold Hetzner's two answers into the lookup the resolver walks. Pure, and exported for the tests:
 * it is where the two facts that make this feature non-trivial live — that a type exists in some
 * locations and not others, and that existing is not the same as being in stock.
 */
export function buildSnapshot(types: ServerTypesResponse, now: Date = new Date()): Snapshot {
  const specs = new Map<ServerTypeName, ResolvedMachine>();
  const byLocation = new Map<string, Map<ServerTypeName, boolean>>();
  for (const t of types.server_types ?? []) {
    // Only the catalogue's own types. That keeps the arm `cax` line out (the base image is an x86
    // snapshot, so an arm box would silently boot the Ubuntu fallback) and everything else that we
    // have not vetted, and it is what makes the name a `ServerTypeName` rather than any string.
    if (!isCandidateServerType(t.name)) continue;
    if (t.architecture && t.architecture !== "x86") continue;
    specs.set(t.name, { serverType: t.name, vcpu: t.cores, ramGb: t.memory, diskGb: t.disk });
    for (const l of t.locations ?? []) {
      if (!l?.name) continue;
      // Withdrawn from this location: Hetzner answers 422 "unsupported location for server type".
      // Not counted as sold here, so it is tried after the types that are, and never shown as the
      // machine of this cell. A date that cannot be read is not a withdrawal.
      const gone = l.deprecation?.unavailable_after ? Date.parse(l.deprecation.unavailable_after) : NaN;
      if (Number.isFinite(gone) && gone <= now.getTime()) continue;
      const stock = byLocation.get(l.name) ?? new Map<ServerTypeName, boolean>();
      stock.set(t.name, l.available === true);
      byLocation.set(l.name, stock);
    }
  }
  return { byLocation, specs };
}

async function loadSnapshot(): Promise<Snapshot> {
  return buildSnapshot(await hcloudFetch<ServerTypesResponse>("/server_types?per_page=100"));
}

async function snapshot(): Promise<Snapshot> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.snapshot;
  // Collapse concurrent misses onto one request: every open of the dialog would otherwise be its
  // own pair of Hetzner calls while the first is still in flight.
  inFlight ??= loadSnapshot()
    .then((s) => {
      cache = { at: Date.now(), snapshot: s };
      return s;
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Only for tests: drop the memoised snapshot. */
export function resetCapacityCache(): void {
  cache = null;
  inFlight = null;
}

/**
 * The candidates for a size in one location, in the order to try them, plus the specs of the one we
 * will try first and whether Hetzner has flagged them all as short.
 *
 * Two uses of the metadata, and the difference matters:
 *
 * - **Ordering and display: the list of locations is trusted.** A type is "claimed" by a location
 *   that lists it and has not withdrawn it. Putting those first is what stops Ashburn from being
 *   shown Nuremberg's specs, and what keeps a type withdrawn from a location (a guaranteed 422)
 *   from being the first attempt there.
 * - **Exclusion: nothing is excluded.** A type the location does not claim stays at the back of the
 *   list rather than being dropped, because the only claim proved wrong in the *other* direction is
 *   `available`, and a wrongly-dropped `cx23` costs 3.5× for the same size.
 */
export function candidatesFor(snap: Snapshot, size: BoxSizeId, location: HetznerLocation): {
  order: ServerTypeName[];
  preferred: ResolvedMachine | null;
  likelyShort: boolean;
} {
  const def = boxSize(size);
  if (!def) return { order: [], preferred: null, likelyShort: false };
  const stock = snap.byLocation.get(location);

  // Guard the promise the label makes: a candidate list edited to something smaller than its tier
  // would otherwise quietly hand out a box with less RAM than the size says.
  const bigEnough = def.candidates.filter((c) => {
    const spec = snap.specs.get(c);
    return spec === undefined || spec.ramGb >= def.ramGb;
  });

  const claimed = bigEnough.filter((c) => stock?.has(c));
  const rest = bigEnough.filter((c) => !stock?.has(c));
  const order = [...claimed, ...rest];

  const first = order[0];
  const preferred = first ? (snap.specs.get(first) ?? null) : null;
  // "All of them" only counts the ones this location claims: a type it does not sell says nothing
  // about its stock.
  const likelyShort = claimed.length > 0 && claimed.every((c) => stock?.get(c) === false);

  return { order, preferred, likelyShort };
}

/** The picker's view of one size × location cell. Pure and exported for the tests. */
export function resolveFrom(snap: Snapshot, size: BoxSizeId, location: HetznerLocation): PlacementCombo {
  const { preferred, likelyShort } = candidatesFor(snap, size, location);
  return { size, location, machine: preferred, likelyShort };
}

/**
 * The full size × location grid. `sizes`/`locations` narrow it to what the caller may offer, so the
 * plan entitlement is applied once, by the caller, and not re-derived here.
 */
export async function getCapacity(opts: {
  sizes: readonly BoxSizeId[];
  locations: readonly HetznerLocation[];
}): Promise<CapacityView> {
  let snap: Snapshot;
  try {
    snap = await snapshot();
  } catch (error) {
    // Deliberately not fatal. Creating agents must not depend on this read succeeding.
    console.warn("[capacity] Hetzner lookup failed — offering every combination", error);
    return {
      capacityUnknown: true,
      combos: opts.locations.flatMap((location) =>
        opts.sizes.map((size) => {
          const def = boxSize(size);
          return {
            size,
            location,
            machine: def ? { serverType: def.candidates[0], vcpu: 0, ramGb: def.ramGb, diskGb: 0 } : null,
            likelyShort: false,
          };
        }),
      ),
    };
  }

  return {
    capacityUnknown: false,
    combos: opts.locations.flatMap((location) => opts.sizes.map((size) => resolveFrom(snap, size, location))),
  };
}

/**
 * The server types to TRY, in order, for one size in one location.
 *
 * The caller walks this list and stops at the first Hetzner actually builds — see
 * `createServerForSize` in `provisioning.ts`. The create call is the only authority; this is just a
 * well-ordered list of things to ask for, cheapest-and-most-likely first.
 */
export async function serverTypeCandidatesFor(size: BoxSizeId, location: HetznerLocation): Promise<ServerTypeName[]> {
  const def = boxSize(size);
  if (!def) throw new Error(`Unknown box size: ${size}`);
  try {
    const { order } = candidatesFor(await snapshot(), size, location);
    return order.length ? order : [...def.candidates];
  } catch (error) {
    // Lookup failed: try the whole list in catalogue order. The create call sorts it out, as it does
    // anyway — this read is a convenience, never a dependency.
    console.warn(`[capacity] could not order candidates for ${size} in ${location}; trying all`, error);
    return [...def.candidates];
  }
}

/**
 * What to tell someone every candidate for their combination has just been refused for: the same
 * size somewhere else in the same zone first, then a different size in the same place.
 *
 * Only ever *suggestions*, and only ever a best guess — they rest on the same advisory flag that the
 * header shows to be unreliable, so a suggestion can be wrong in either direction. That is
 * acceptable for a sentence of advice after a refusal; it would not be acceptable as a gate.
 *
 * Nothing in this file changes what the user picked.
 */
export async function placementAlternatives(opts: {
  size: BoxSizeId;
  location: HetznerLocation;
  sizes: readonly BoxSizeId[];
  /** Confine suggestions to the organisation's zone when it already has a firewall. */
  zoneLocked: boolean;
}): Promise<{ sameSizeElsewhere: HetznerLocation[]; otherSizesHere: BoxSizeId[] }> {
  const zone = networkZoneOf(opts.location);
  const candidateLocations = (opts.zoneLocked ? locationsInZone(zone) : [...LOCATIONS])
    .map((l) => l.id)
    .filter((l) => l !== opts.location);

  // One list, used for both the lookup and the filter: widening the lookup but not the filter made
  // the empty-`sizes` case silently return no size suggestions at all.
  const sizes = opts.sizes.length ? opts.sizes : BOX_SIZES.map((s) => s.id);
  const { combos, capacityUnknown } = await getCapacity({
    sizes,
    locations: [...candidateLocations, opts.location],
  });
  if (capacityUnknown) return { sameSizeElsewhere: [], otherSizesHere: [] };

  // "Not flagged short" rather than "available": the flag we have is a negative hint, so the best we
  // can say is that Hetzner has not told us this one is empty.
  const ok = (size: BoxSizeId, location: HetznerLocation) =>
    combos.some((c) => c.size === size && c.location === location && c.machine !== null && !c.likelyShort);

  return {
    sameSizeElsewhere: candidateLocations.filter((l) => ok(opts.size, l)),
    otherSizesHere: BOX_SIZES.map((s) => s.id).filter((s) => s !== opts.size && sizes.includes(s) && ok(s, opts.location)),
  };
}

/**
 * The same per-location candidate resolution `serverTypeCandidatesFor` does, for every size at
 * once and **with each candidate's disk** — which is what a resize has to filter on
 * (`app/(vm)/lib/resize.ts`: Hetzner only migrates onto a type whose disk is at least the box's).
 *
 * One snapshot for the whole grid rather than a call per size, because the resize dialog renders
 * all three rows together. A failed lookup is not fatal here either: every candidate comes back
 * with `diskGb: null`, which the disk rule treats as "cannot say, let the API decide" — the same
 * stance the create path takes on stock.
 */
export async function resizeCandidatesFor(
  location: HetznerLocation,
  sizes: readonly BoxSizeId[],
): Promise<{
  bySize: Partial<Record<BoxSizeId, Array<{ serverType: ServerTypeName; diskGb: number | null }>>>;
  specs: Partial<Record<ServerTypeName, { vcpu: number; diskGb: number }>>;
  likelyShortBySize: Partial<Record<BoxSizeId, boolean>>;
  capacityUnknown: boolean;
}> {
  const bySize: Partial<Record<BoxSizeId, Array<{ serverType: ServerTypeName; diskGb: number | null }>>> = {};
  const specs: Partial<Record<ServerTypeName, { vcpu: number; diskGb: number }>> = {};
  const likelyShortBySize: Partial<Record<BoxSizeId, boolean>> = {};

  let snap: Snapshot;
  try {
    snap = await snapshot();
  } catch (error) {
    console.warn("[capacity] Hetzner lookup failed — offering every candidate for the resize", error);
    for (const size of sizes) {
      const def = boxSize(size);
      if (def) bySize[size] = def.candidates.map((serverType) => ({ serverType, diskGb: null }));
    }
    return { bySize, specs, likelyShortBySize, capacityUnknown: true };
  }

  for (const size of sizes) {
    const { order, likelyShort } = candidatesFor(snap, size, location);
    bySize[size] = order.map((serverType) => ({ serverType, diskGb: snap.specs.get(serverType)?.diskGb ?? null }));
    likelyShortBySize[size] = likelyShort;
    for (const serverType of order) {
      const spec = snap.specs.get(serverType);
      if (spec) specs[serverType] = { vcpu: spec.vcpu, diskGb: spec.diskGb };
    }
  }
  return { bySize, specs, likelyShortBySize, capacityUnknown: false };
}
