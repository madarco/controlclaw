import "server-only";
import { billingRules } from "@/lib/billing/rules";
import { billing, CouponZoneError, type CouponZone, type PlanSlug } from "@/lib/billing/server";
import { getCapacity } from "@/app/(vm)/lib/capacity.server";
import { orgPlacement } from "@/app/(vm)/lib/provisioning";
import {
  BOX_SIZES,
  DEFAULT_BOX_SIZE,
  DEFAULT_LOCATION,
  type BoxSizeId,
  type HetznerLocation,
  LOCATIONS,
  TRIAL_PLACEMENT,
  boxSize,
  locationsForPlan,
  locationsInZone,
  networkZoneOf,
  sizePriceLabel,
  sizeServerUsdEu,
  sizesForPlan,
} from "@/app/(vm)/lib/box-sizes";
import type { PlacementOptions } from "./agents.schema";

/**
 * Everything the "Size and location" picker needs, assembled once: the catalogue, the plan's
 * entitlement, live Hetzner stock, and the zone this organisation is already pinned to.
 *
 * The same function decides what `createAgent` will accept, so a combination the picker offers is
 * one the create call allows — see `resolvePlacement` below, which both share.
 */
export async function getPlacementOptions(organizationId: string, plan: PlanSlug | null): Promise<PlacementOptions> {
  const { sizes, planLocations, couponZone } = await allowedFor(organizationId, plan);
  const placement = await orgPlacement(organizationId);

  // Locations the org may actually use: its plan's list, narrowed to its zone once it has a box.
  const inZone = new Set(
    placement.zone
      ? locationsInZone(placement.zone)
          .map((l) => l.id)
          .filter((l) => planLocations.includes(l))
      : planLocations,
  );
  // And to the cities a running coupon offer covers. Those outside it are shown, disabled, with when
  // they can be picked.
  const allowed = new Set([...inZone].filter((l) => billingRules.couponZoneAllows(couponZone, l)));
  const couponReason = couponZone ? billingRules.couponZoneReason(couponZone) : null;

  // Stock is only asked about for what could be picked. The out-of-zone rows are rendered disabled
  // with the zone as the reason, so their availability is not a fact anybody needs.
  const capacity = await getCapacity({ sizes, locations: [...allowed] });

  return {
    sizes: BOX_SIZES.filter((s) => sizes.includes(s.id)).map((s) => ({
      id: s.id,
      label: s.label,
      ramGb: s.ramGb,
      hint: s.hint,
      recommended: s.id === DEFAULT_BOX_SIZE,
      priceLabel: sizePriceLabel(s.id),
      addOnUsd: sizeServerUsdEu(s.id),
    })),
    locations: LOCATIONS.filter((l) => planLocations.includes(l.id)).map((l) => ({
      id: l.id,
      city: l.city,
      country: l.country,
      zone: l.zone,
      allowed: allowed.has(l.id),
      // Only for a city the network zone allows: the zone's own sentence wins, it never goes away.
      unavailableReason: inZone.has(l.id) && !allowed.has(l.id) ? couponReason : null,
    })),
    combos: capacity.combos.map((c) => ({
      size: c.size,
      location: c.location,
      serverType: c.machine?.serverType ?? null,
      vcpu: c.machine?.vcpu ?? 0,
      ramGb: c.machine?.ramGb ?? 0,
      diskGb: c.machine?.diskGb ?? 0,
      likelyShort: c.likelyShort,
    })),
    pinned: placement.zone
      ? {
          zone: placement.zone,
          byName: placement.pinnedBy?.name ?? "",
          byLocation: placement.pinnedBy?.location ?? DEFAULT_LOCATION,
          byRole: placement.pinnedBy?.role ?? "mitm",
        }
      : null,
    defaults: {
      size: sizes.includes(DEFAULT_BOX_SIZE) ? DEFAULT_BOX_SIZE : (sizes[0] ?? DEFAULT_BOX_SIZE),
      location: defaultLocationFor(placement.zone, defaultCandidates(planLocations, allowed), placement.pinnedBy?.location),
    },
    capacityUnknown: capacity.capacityUnknown,
  };
}

/**
 * Where a box goes when nobody picked: **the city the organisation is already in**, else any city in
 * its zone, else the global default. Never a location the plan does not allow.
 *
 * `pinnedAt` matters for more than tidiness: the picker tells the user "<box> is already there, so
 * that is where this one goes too", so defaulting to the zone's first city instead would have put a
 * Helsinki organisation's next agent in Nuremberg while saying otherwise.
 */
export function defaultLocationFor(
  zone: ReturnType<typeof networkZoneOf> | null,
  planLocations: HetznerLocation[],
  pinnedAt?: HetznerLocation,
): HetznerLocation {
  if (pinnedAt && planLocations.includes(pinnedAt)) return pinnedAt;
  if (zone) {
    const inZone = locationsInZone(zone)
      .map((l) => l.id)
      .filter((l) => planLocations.includes(l));
    if (inZone.length) return inZone[0]!;
  }
  if (planLocations.includes(DEFAULT_LOCATION)) return DEFAULT_LOCATION;
  return planLocations[0] ?? DEFAULT_LOCATION;
}

/**
 * The locations a default is picked from: the ones a coupon offer leaves, unless it leaves none the
 * organization can reach (its firewall is elsewhere). Then the default stays where the org is, and the
 * create is refused with the offer's sentence rather than sent to a zone it cannot join.
 */
function defaultCandidates(planLocations: HetznerLocation[], allowed: ReadonlySet<HetznerLocation>): HetznerLocation[] {
  return allowed.size ? planLocations.filter((l) => allowed.has(l)) : planLocations;
}

export class PlacementNotAllowed extends Error {}

/**
 * The sizes and locations an organization may pick: its plan's, narrowed to Small or Standard in the
 * EU while it is in its free trial (`TRIAL_PLACEMENT`). `couponZone` is the limit a running coupon
 * offer puts on top (`coupon-zone.ts`): the picker shows the cities outside it as unavailable, so they
 * stay in `planLocations`.
 */
export async function allowedFor(
  organizationId: string,
  plan: PlanSlug | null,
): Promise<{ sizes: BoxSizeId[]; planLocations: HetznerLocation[]; couponZone: CouponZone | null }> {
  const sizes = sizesForPlan(plan);
  const planLocations = locationsForPlan(plan);
  const [state, couponZone] = await Promise.all([billing.planState(organizationId), billing.couponZone(organizationId)]);
  if (!state.trialing) return { sizes, planLocations, couponZone };
  return {
    sizes: sizes.filter((s) => TRIAL_PLACEMENT.sizes.includes(s)),
    planLocations: planLocations.filter((l) => TRIAL_PLACEMENT.locations.includes(l)),
    couponZone,
  };
}

/**
 * Validate and fill in what the browser sent. The authoritative check — the picker hides a
 * disallowed size and greys out an out-of-zone location, and this is the same rule on the server, so
 * a hand-made RPC call cannot get past it.
 *
 * Stock is deliberately NOT checked here. The snapshot can be a minute stale, and Hetzner's own 412
 * at create time is both the real answer and the one that produces a message with alternatives in
 * it (`provisioning.ts`).
 */
export async function resolvePlacement(opts: {
  organizationId: string;
  plan: PlanSlug | null;
  size?: BoxSizeId;
  location?: HetznerLocation;
}): Promise<{ size: BoxSizeId; location: HetznerLocation; allowedSizes: BoxSizeId[] }> {
  const { sizes, planLocations, couponZone } = await allowedFor(opts.organizationId, opts.plan);

  const size = opts.size ?? (sizes.includes(DEFAULT_BOX_SIZE) ? DEFAULT_BOX_SIZE : sizes[0]);
  if (!size || !sizes.includes(size)) {
    // `size`, not `opts.size`: with nothing sent, the message would otherwise read "the undefined size".
    throw new PlacementNotAllowed(`Your plan does not include the ${boxSize(size ?? "")?.label ?? size ?? "requested"} size.`);
  }

  const placement = await orgPlacement(opts.organizationId);
  const reachable = new Set(placement.zone ? locationsInZone(placement.zone).map((l) => l.id) : planLocations);
  const couponAllowed = new Set(planLocations.filter((l) => reachable.has(l) && billingRules.couponZoneAllows(couponZone, l)));
  const location = opts.location ?? defaultLocationFor(placement.zone, defaultCandidates(planLocations, couponAllowed), placement.pinnedBy?.location);
  if (!planLocations.includes(location)) {
    throw new PlacementNotAllowed("That region isn’t available on your plan.");
  }
  // A running coupon offer's cities (`billing.assertCouponZone`, the check every create path shares).
  try {
    await billing.assertCouponZone(opts.organizationId, [location], { zone: couponZone });
  } catch (error) {
    if (error instanceof CouponZoneError) throw new PlacementNotAllowed(error.message, { cause: error });
    throw error;
  }
  // The zone rule itself is enforced in `provisionOpenclawVm`, which is the only place that knows
  // it is still true at the moment the network is attached. Checking it here too only buys a
  // better-placed error, so it is left to the one check that cannot be raced.

  return { size, location, allowedSizes: sizes };
}
