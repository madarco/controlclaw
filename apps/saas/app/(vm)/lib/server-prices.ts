import type { BoxSizeId, HetznerLocation } from "@/app/(vm)/lib/box-sizes";
import data from "./server-prices.json";

/**
 * What servers cost, from the providers' own price lists (`scripts/refresh-server-prices.ts` writes
 * `server-prices.json`, with the date it read them). The pricing page, the billing code and
 * `infra/stripe` all read that one file.
 *
 * The rule (owner, 2026-11-07): a server is billed at what it costs us, the server plus its public
 * IPv4 (plus the disk on AWS), × 1.3. The firewall server is billed the same way, at the Small price.
 *
 * Kept free of `server-only`: the pricing page renders from it.
 */

export const MARKUP = 1.3;

/** The customer's monthly price for a server that costs us `costUsd` a month, in dollars to the cent. */
export function customerPrice(costUsd: number): number {
  return Math.round(costUsd * MARKUP * 100) / 100;
}

/**
 * The instance types an AWS agent would get. AWS is not launchable yet (the page marks it "coming
 * soon"); these are the types its prices are quoted for. Burstable x86, like Hetzner's cx/cpx line.
 */
export const AWS_TYPES: Record<BoxSizeId, string> = { small: "t3.medium", standard: "t3.large", large: "t3.xlarge" };

export const AWS_REGIONS = [
  { id: "us-east-1", label: "US", priceListName: "US East (N. Virginia)" },
  { id: "eu-west-2", label: "UK", priceListName: "EU (London)" },
  { id: "eu-central-1", label: "EU", priceListName: "EU (Frankfurt)" },
  { id: "ap-southeast-1", label: "Singapore", priceListName: "Asia Pacific (Singapore)" },
] as const;

/**
 * Hetzner locations grouped by price, one Stripe price per group and size. Each group's price is its
 * most expensive location, so no location in it is under-billed (today every location in a group
 * costs the same).
 */
export const HETZNER_GROUPS = {
  "hetzner-eu": ["nbg1", "fsn1", "hel1"],
  "hetzner-us": ["ash", "hil"],
  "hetzner-sin": ["sin"],
} as const satisfies Record<string, readonly HetznerLocation[]>;

export type ServerGroup = keyof typeof HETZNER_GROUPS;
export const SERVER_GROUPS = Object.keys(HETZNER_GROUPS) as ServerGroup[];

type HetznerSizePrice = { type: string; serverUsd: number; ipv4Usd: number; costUsd: number; priceUsd: number };
type AwsSizePrice = HetznerSizePrice & { diskUsd: number };

export type ServerPrices = {
  fetchedAt: string;
  currency: "USD";
  markup: number;
  hetzner: { ipv4Note: string; locations: Record<string, Record<BoxSizeId, HetznerSizePrice>> };
  aws: { diskGb: number; regions: Record<string, Record<BoxSizeId, AwsSizePrice>> };
  stripeGroups: Record<ServerGroup, { locations: string[]; cents: Record<BoxSizeId, number> }>;
};

export const SERVER_PRICES = data as ServerPrices;

/** The price group a Hetzner location bills in. Unknown or missing locations bill as the EU (the default location). */
export function groupOf(location: string | null | undefined): ServerGroup {
  for (const g of SERVER_GROUPS) if ((HETZNER_GROUPS[g] as readonly string[]).includes(location ?? "")) return g;
  return "hetzner-eu";
}

/** A server's monthly price in cents, as Stripe bills it. */
export function serverCents(group: ServerGroup, size: BoxSizeId): number {
  return SERVER_PRICES.stripeGroups[group].cents[size];
}

/** The monthly price shown for one location and size, in dollars. */
export function hetznerPriceUsd(location: HetznerLocation, size: BoxSizeId): number {
  return SERVER_PRICES.hetzner.locations[location][size].priceUsd;
}

export function awsPriceUsd(region: string, size: BoxSizeId): number | null {
  return SERVER_PRICES.aws.regions[region]?.[size]?.priceUsd ?? null;
}

/** "7 November 2026", the date the prices were read, for the page's small print. */
export function pricesFetchedOn(): string {
  return new Date(SERVER_PRICES.fetchedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}
