import { DEFAULT_LOCATION, isBoxSizeId, isHetznerLocation, TRIAL_PLACEMENT, type BoxSizeId, type HetznerLocation } from "@/app/(vm)/lib/box-sizes";
import { billingFlags } from "@/lib/billing/flags";
import type { PlacementOptions } from "./agents.schema";

/**
 * Onboarding's free-trial default: a Small or Standard agent in an EU city. Client-safe, so the
 * wizard and the picker agree on what counts. It reads only the flags, not the price lists, so the
 * console shell stays small (docs/plans/oss-fleet-seam.md).
 */

/**
 * The free trial's agent: Solo, a Small or Standard agent in the EU (`TRIAL_PLACEMENT`), a card at
 * the start, never before for this organization, its owner or its card. Checkout decides with it
 * (`app/(payments)/lib/pricing.ts` re-exports it); onboarding uses it to offer the trial and to stop
 * showing it when the pick no longer fits. Nothing given means the defaults: Small, `nbg1`. A build
 * with no billing has no trial.
 */
export function trialAgentFits(size: BoxSizeId | undefined, location: HetznerLocation | undefined): boolean {
  return billingFlags.freeTrial && TRIAL_PLACEMENT.sizes.includes(size ?? "small") && TRIAL_PLACEMENT.locations.includes(location ?? DEFAULT_LOCATION);
}

type Placement = { size: string; location: string };

/** Whether a picked size and location would get the free trial at Checkout. */
export function placementFitsTrial(value: Placement): boolean {
  if (!isBoxSizeId(value.size) || !isHetznerLocation(value.location)) return false;
  return trialAgentFits(value.size, value.location);
}

/**
 * The trial placement to open onboarding on, or null when there is none to offer. Small first, then
 * Standard when the stock check says every EU city is short of Small machines; null when neither is
 * offered, no EU city may be picked, or both are short everywhere (then onboarding falls back to the
 * usual default). The organization's default city comes first (`nbg1` for a new one), then the other
 * EU cities in catalogue order. `prefer` is tried first when it is a trial size: "Use the free trial"
 * passes the size already picked, so Standard in Ashburn becomes Standard in the EU, not Small.
 */
export function trialPlacement(
  options: PlacementOptions,
  prefer?: string,
): { size: BoxSizeId; location: PlacementOptions["defaults"]["location"] } | null {
  const inStock = (size: BoxSizeId, location: string) =>
    options.capacityUnknown || !options.combos.some((c) => c.size === size && c.location === location && c.likelyShort);
  const preferred = TRIAL_PLACEMENT.sizes.filter((s) => s === prefer);
  for (const size of [...preferred, ...TRIAL_PLACEMENT.sizes.filter((s) => s !== prefer)]) {
    if (!options.sizes.some((s) => s.id === size)) continue;
    const pick = options.locations
      .filter((l) => l.allowed && placementFitsTrial({ size, location: l.id }) && inStock(size, l.id))
      .sort((a, b) => Number(b.id === options.defaults.location) - Number(a.id === options.defaults.location))[0];
    if (pick) return { size, location: pick.id };
  }
  return null;
}
