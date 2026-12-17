import type { PlanSlug } from "@/lib/billing/types";
import { HETZNER_GROUPS, hetznerPriceUsd } from "@/app/(vm)/lib/server-prices";

/**
 * The sizes and locations an agent box can be created in — one catalogue, shared by the server
 * (provisioning, the oRPC handlers) and the browser (the create-agent dialog, onboarding). No
 * `server-only` import, and no Hetzner call: what is *in stock* is a live question answered by
 * `capacity.server.ts`, and everything here is the fixed part.
 *
 * Two facts about Hetzner shape the whole file:
 *
 * 1. **A size is not one server type.** The cheap shared-x86 line (`cx23`/`cx33`/`cx43`) only
 *    exists in eu-central. Ashburn, Hillsboro and Singapore have the `cpx` line instead, and the
 *    two halves of *that* line (`cpx21`/`cpx31`/`cpx41` vs `cpx22`/`cpx32`/`cpx42`) are stocked in
 *    opposite places. So a size is a RAM tier with an ordered list of candidate types, and the
 *    real type is resolved per location from live availability.
 * 2. **A private network lives in exactly one network zone.** An organisation's agents and its
 *    firewall share one network (`cc-<orgId>`, `10.0.0.0/16`), so they must share a zone. The
 *    first box an organisation creates picks the zone; every later box is confined to it.
 *
 * x86 only, deliberately: the base image is an x86 snapshot, so the (cheaper) `cax` arm line is
 * not offered — an arm box would silently fall back to a stock Ubuntu image and a 10-minute boot.
 */

/** Hetzner network zones. A private network belongs to one of these and cannot span two. */
export type NetworkZone = "eu-central" | "us-east" | "us-west" | "ap-southeast";

export type HetznerLocation = "nbg1" | "fsn1" | "hel1" | "ash" | "hil" | "sin";

export type LocationInfo = {
  id: HetznerLocation;
  /** What the console calls it. The Hetzner code is shown next to it, never instead of it. */
  city: string;
  country: string;
  zone: NetworkZone;
  /** The coarse region stored on `vm.zone`, which predates locations and still drives some copy. */
  region: "eu" | "usa" | "apac";
};

export const LOCATIONS: readonly LocationInfo[] = [
  { id: "nbg1", city: "Nuremberg", country: "Germany", zone: "eu-central", region: "eu" },
  { id: "fsn1", city: "Falkenstein", country: "Germany", zone: "eu-central", region: "eu" },
  { id: "hel1", city: "Helsinki", country: "Finland", zone: "eu-central", region: "eu" },
  { id: "ash", city: "Ashburn", country: "United States", zone: "us-east", region: "usa" },
  { id: "hil", city: "Hillsboro", country: "United States", zone: "us-west", region: "usa" },
  { id: "sin", city: "Singapore", country: "Singapore", zone: "ap-southeast", region: "apac" },
] as const;

const BY_ID = new Map(LOCATIONS.map((l) => [l.id, l]));

export function locationInfo(id: string): LocationInfo | null {
  return BY_ID.get(id as HetznerLocation) ?? null;
}

export function isHetznerLocation(id: string): id is HetznerLocation {
  return BY_ID.has(id as HetznerLocation);
}

/** "Nuremberg, Germany" — how a location is named wherever there is room for it. */
export function locationLabel(id: string): string {
  const info = locationInfo(id);
  return info ? `${info.city}, ${info.country}` : id;
}

export function networkZoneOf(id: HetznerLocation): NetworkZone {
  return BY_ID.get(id)!.zone;
}

/** The value written to `vm.zone`, which is a coarser thing than a location and older than one. */
export function regionOf(id: HetznerLocation): "eu" | "usa" | "apac" {
  return BY_ID.get(id)!.region;
}

export function locationsInZone(zone: NetworkZone): LocationInfo[] {
  return LOCATIONS.filter((l) => l.zone === zone);
}

export type BoxSizeId = "small" | "standard" | "large";

/**
 * Every Hetzner server type the catalogue can ask for — and exactly the `vm_server_type` enum's
 * contents, so a resolved type is always a value the column can hold.
 */
export type ServerTypeName = "cx23" | "cx33" | "cx43" | "cpx21" | "cpx22" | "cpx31" | "cpx32" | "cpx41" | "cpx42";

export type BoxSize = {
  id: BoxSizeId;
  label: string;
  ramGb: number;
  /** One line on what this size is for. Shown under the label in the picker. */
  hint: string;
  /**
   * Hetzner server types that provide this tier, best first. The first one that is both supported
   * and in stock in the chosen location wins, so the order is "cheapest and most disk first".
   * Every entry must be x86 and have at least `ramGb` of memory.
   */
  candidates: readonly [ServerTypeName, ...ServerTypeName[]];
};

/**
 * Three sizes. The RAM tier is the promise; vCPU and disk come from whichever candidate type the
 * location can actually supply, and the picker shows the resolved numbers rather than these.
 *
 * Why **Standard (8 GB) is the default and the recommendation**: a 4 GB box running OpenClaw
 * 2026.9 swaps. The AI gateway alone sits at ~1.5 GB resident, the live browser (Chrome + Xvfb)
 * adds ~600 MB once a page is open, and a `codex`/CLI call on top of that pushes the box into
 * swap, where it stays. 8 GB leaves headroom for all three at once. Measured on a real box — the
 * numbers are in the PR.
 */
export const BOX_SIZES: readonly BoxSize[] = [
  {
    id: "small",
    label: "Small",
    ramGb: 4,
    hint: "Chat and light automation. Tight once the browser is open.",
    candidates: ["cx23", "cpx21", "cpx22"],
  },
  {
    id: "standard",
    label: "Standard",
    ramGb: 8,
    hint: "Room for the browser, coding tools and the gateway at once.",
    candidates: ["cx33", "cpx31", "cpx32"],
  },
  {
    id: "large",
    label: "Large",
    ramGb: 16,
    hint: "Heavy or long-running work, big files, many tabs.",
    candidates: ["cx43", "cpx41", "cpx42"],
  },
] as const;

export const DEFAULT_BOX_SIZE: BoxSizeId = "standard";
export const DEFAULT_LOCATION: HetznerLocation = "nbg1";

/**
 * The firewall box is a proxy, not a workload: it terminates TLS, runs the rule engine and holds
 * the CA. It does not scale with the agent's size, so it is always the smallest tier — but it
 * still goes through the same per-location resolution, because `cx23` does not exist in Ashburn.
 */
export const FIREWALL_BOX_SIZE: BoxSizeId = "small";

const SIZE_BY_ID = new Map(BOX_SIZES.map((s) => [s.id, s]));

export function boxSize(id: string): BoxSize | null {
  return SIZE_BY_ID.get(id as BoxSizeId) ?? null;
}

export function isBoxSizeId(id: string): id is BoxSizeId {
  return SIZE_BY_ID.has(id as BoxSizeId);
}

/**
 * The tier a box belongs to, worked out from the RAM recorded on its row. Existing rows predate
 * sizes and carry only `ram_gb`, so this is how a box created before this feature still gets named
 * "Small" on its settings page. Null for a RAM figure no tier claims.
 */
export function sizeForRam(ramGb: number): BoxSize | null {
  return BOX_SIZES.find((s) => s.ramGb === ramGb) ?? null;
}

/** Every server type this catalogue can ever ask Hetzner for — the `vm_server_type` enum's contents. */
export const ALL_CANDIDATE_TYPES: readonly ServerTypeName[] = [...new Set(BOX_SIZES.flatMap((s) => s.candidates))];

export function isCandidateServerType(name: string): name is ServerTypeName {
  return (ALL_CANDIDATE_TYPES as readonly string[]).includes(name);
}

/**
 * **The one place placement entitlements live.** Every plan may pick every size and location today;
 * a trial is narrower (`TRIAL_PLACEMENT`).
 *
 * What a size costs is not here any more: servers are billed at the provider's price × 1.3, by
 * location (`server-prices.ts`), and what a plan includes is in
 * `app/(payments)/lib/pricing.ts`.
 */
export const PLACEMENT_ENTITLEMENTS: {
  readonly default: { sizes: readonly BoxSizeId[]; locations: readonly HetznerLocation[] };
  readonly byPlan: Partial<Record<PlanSlug, { sizes?: readonly BoxSizeId[]; locations?: readonly HetznerLocation[] }>>;
} = {
  default: {
    sizes: ["small", "standard", "large"],
    locations: ["nbg1", "fsn1", "hel1", "ash", "hil", "sin"],
  },
  byPlan: {},
};

/**
 * The free trial: one Small or Standard agent in an EU city (owner: Small in October 2026, Standard
 * too from November 2026). This is the only copy of the rule: Checkout's `trialAgentFits`
 * (`pricing.ts`) reads it, and so do placement and resize during a trial. Onboarding tries the sizes
 * in this order.
 */
export const TRIAL_PLACEMENT: { sizes: readonly BoxSizeId[]; locations: readonly HetznerLocation[] } = {
  sizes: ["small", "standard"],
  locations: HETZNER_GROUPS["hetzner-eu"],
};

/** A size's server price in the EU, in dollars: the cheapest place it runs, for the picker's label. */
export function sizeServerUsdEu(size: BoxSizeId): number {
  return hetznerPriceUsd("nbg1", size);
}

/** "$13.77/mo in the EU" — what the picker and the resize dialog put next to a size. */
export function sizePriceLabel(size: BoxSizeId): string {
  return `$${sizeServerUsdEu(size).toFixed(2)}/mo in the EU`;
}

/** Sizes this plan may pick. An organisation with no plan sees the default list (it cannot create anyway). */
export function sizesForPlan(plan: PlanSlug | null): BoxSizeId[] {
  const allowed = (plan && PLACEMENT_ENTITLEMENTS.byPlan[plan]?.sizes) || PLACEMENT_ENTITLEMENTS.default.sizes;
  // Ordered by the catalogue, not by the entitlement list, so the picker never reshuffles.
  return BOX_SIZES.filter((s) => allowed.includes(s.id)).map((s) => s.id);
}

export function locationsForPlan(plan: PlanSlug | null): HetznerLocation[] {
  const allowed = (plan && PLACEMENT_ENTITLEMENTS.byPlan[plan]?.locations) || PLACEMENT_ENTITLEMENTS.default.locations;
  return LOCATIONS.filter((l) => allowed.includes(l.id)).map((l) => l.id);
}
