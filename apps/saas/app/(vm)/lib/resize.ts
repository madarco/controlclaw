import {
  BOX_SIZES,
  type BoxSizeId,
  type ServerTypeName,
  sizeServerUsdEu,
  boxSize,
  sizeForRam,
  sizePriceLabel,
} from "./box-sizes";

/**
 * Changing an agent's size, the part that is pure arithmetic.
 *
 * No `server-only`, no Hetzner call, no database: the console renders the same rows this decides,
 * and the workflow picks its target from the same function, so the picker can never offer a size
 * the resize would then refuse.
 *
 * ## The one rule everything here exists to apply
 *
 * `POST /servers/{id}/actions/change_type` is documented as:
 *
 * > You can only migrate to Server types with the same `storage_type` and **equal or bigger disks**.
 * > Shrinking disks is not possible as it might destroy data.
 * >
 * > If the disk gets upgraded, the Server type can not be downgraded any more. If you plan to
 * > downgrade the Server type, set `upgrade_disk` to `false`.
 *
 * We always send `upgrade_disk: false`, so **the disk never moves**. Two consequences, and they are
 * the whole feature:
 *
 * 1. The comparison is against the box's **real** disk (`server.primary_disk_size`), not against the
 *    nominal disk of the type it happens to be. A `cx33` box (80 GB) that became `cx43` still has
 *    80 GB, so `cx33` — whose catalogue disk is 80 — is still a legal target. **That is what makes a
 *    resize reversible**, and it is the reason the owner asked for `upgrade_disk: false`.
 * 2. A box that was **created** at a big type keeps that big disk forever, and can therefore never
 *    be made smaller. A Large agent created in Falkenstein is a `cpx42` with a 320 GB disk, and no
 *    Standard type has a disk that big — so Standard is not reachable from it, ever. That is
 *    Hetzner's rule and not ours, and the picker says so on the row instead of letting somebody find
 *    out from a failed resize.
 *
 * `storage_type` never varies for us: every type in the catalogue is `local`.
 */

/** A candidate type with the disk Hetzner advertises for it. `diskGb: null` = we could not read it. */
export type ResizeCandidate = { serverType: ServerTypeName; diskGb: number | null };

/**
 * Could Hetzner migrate a box with this disk onto this type?
 *
 * "Equal or bigger", so equality passes — which is the ordinary case for going back down, where the
 * target type's catalogue disk is exactly the disk the box has been carrying all along.
 *
 * An unknown candidate disk passes. The stock lookup is advisory everywhere else in this module's
 * neighbours for the same reason (`capacity.server.ts`): a failed read must not narrow what a
 * customer is allowed to do, and the `change_type` call is the authority either way.
 */
export function fitsDiskRule(candidateDiskGb: number | null, currentDiskGb: number): boolean {
  if (candidateDiskGb === null) return true;
  if (!Number.isFinite(currentDiskGb) || currentDiskGb <= 0) return true;
  return candidateDiskGb >= currentDiskGb;
}

/**
 * The types to try for a size, in order, and the ones the disk rule rules out.
 *
 * `candidates` arrives already ordered by `serverTypeCandidatesFor` — catalogue order, with the
 * types the location claims to sell first — and that order is kept. Nothing is dropped for being
 * out of stock: Hetzner's availability flag under-reports badly (see `capacity.server.ts`), so the
 * `change_type` call remains the only authority on stock, exactly as the create call is.
 */
export function targetTypesFor(opts: {
  candidates: readonly ResizeCandidate[];
  currentDiskGb: number;
}): { usable: ServerTypeName[]; tooSmall: ResizeCandidate[] } {
  const usable: ServerTypeName[] = [];
  const tooSmall: ResizeCandidate[] = [];
  for (const c of opts.candidates) {
    if (fitsDiskRule(c.diskGb, opts.currentDiskGb)) usable.push(c.serverType);
    else tooSmall.push(c);
  }
  return { usable, tooSmall };
}

/**
 * What a resize would add to (or take off) the monthly bill, in dollars to the cent, when nothing
 * better is known: the difference between the two servers in the EU. The dialog gets the exact
 * figure for this organization from its own bill (`resizeDeltaUsd` in `app/(payments)/lib/billing.ts`),
 * which also knows what the plan includes. Negative on a downsize.
 */
export function monthlyDeltaUsd(from: BoxSizeId, to: BoxSizeId): number {
  return Math.round((sizeServerUsdEu(to) - sizeServerUsdEu(from)) * 100) / 100;
}

function usd(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

/** "$11.05 more a month" / "$11.05 less a month" / "No change to your bill". */
export function billingDeltaLabel(from: BoxSizeId, to: BoxSizeId, delta: number = monthlyDeltaUsd(from, to)): string {
  if (delta === 0) return "No change to your bill.";
  return delta > 0
    ? `${usd(delta)} more a month, from the moment it comes back.`
    : `${usd(Math.abs(delta))} less a month, from the moment it comes back.`;
}

/** Why a size cannot be picked, or null when it can. */
export type ResizeBlock = "current" | "plan" | "disk" | null;

/** One row of the "Change size" picker. */
export type ResizeTarget = {
  size: BoxSizeId;
  label: string;
  ramGb: number;
  hint: string;
  /** "Included" / "+$15/month". */
  priceLabel: string;
  addOnUsd: number;
  /** The size the box is on now. Marked, and not selectable. */
  current: boolean;
  blocked: ResizeBlock;
  /** The sentence under the row when it is blocked or short. Null when there is nothing to say. */
  note: string | null;
  /** Hetzner has hinted every type for this size is short here. A warning, never a block. */
  likelyShort: boolean;
  /** The machine it would try first. Null when nothing is reachable or the lookup failed. */
  machine: { serverType: ServerTypeName; vcpu: number; diskGb: number } | null;
  monthlyDeltaUsd: number;
};

/**
 * Turn the catalogue, the plan's entitlement and the live per-location candidates into the rows the
 * dialog renders — including, for each size, whether the disk rule leaves anything to try.
 *
 * `candidatesBySize` is what the location can supply for each size, in try order, each with its
 * disk. `specs` is only needed for the first usable candidate's numbers.
 */
export function resizeTargets(opts: {
  currentSize: BoxSizeId | null;
  currentDiskGb: number;
  allowedSizes: readonly BoxSizeId[];
  candidatesBySize: Partial<Record<BoxSizeId, readonly ResizeCandidate[]>>;
  specs: Partial<Record<ServerTypeName, { vcpu: number; diskGb: number }>>;
  likelyShortBySize?: Partial<Record<BoxSizeId, boolean>>;
  /** The exact change to this organization's bill per target size, when known. */
  deltaUsdBySize?: Partial<Record<BoxSizeId, number>>;
}): ResizeTarget[] {
  return BOX_SIZES.map((size) => {
    const candidates = opts.candidatesBySize[size.id] ?? [];
    const { usable, tooSmall } = targetTypesFor({ candidates, currentDiskGb: opts.currentDiskGb });
    const first = usable[0];
    const spec = first ? opts.specs[first] : undefined;
    const current = opts.currentSize === size.id;
    const allowed = opts.allowedSizes.includes(size.id);

    let blocked: ResizeBlock = null;
    let note: string | null = null;
    if (current) {
      blocked = "current";
    } else if (!allowed) {
      blocked = "plan";
      note = "Not included in your plan.";
    } else if (usable.length === 0) {
      blocked = "disk";
      // The honest sentence. The customer did nothing wrong and there is no workaround inside this
      // dialog, so it names the reason and points at the one thing that does work.
      note =
        tooSmall.length > 0
          ? `This box has a ${opts.currentDiskGb} GB disk and every ${size.label} machine is smaller. Hetzner cannot shrink a disk, so this size is out of reach. To go smaller, start a new agent from this one’s backup.`
          : `No ${size.label} machine is offered where this agent runs.`;
    }

    return {
      size: size.id,
      label: size.label,
      ramGb: size.ramGb,
      hint: size.hint,
      priceLabel: sizePriceLabel(size.id),
      addOnUsd: sizeServerUsdEu(size.id),
      current,
      blocked,
      note,
      likelyShort: blocked === null && (opts.likelyShortBySize?.[size.id] ?? false),
      machine: first && spec ? { serverType: first, vcpu: spec.vcpu, diskGb: opts.currentDiskGb || spec.diskGb } : null,
      monthlyDeltaUsd: opts.deltaUsdBySize?.[size.id] ?? (opts.currentSize ? monthlyDeltaUsd(opts.currentSize, size.id) : 0),
    };
  });
}

/**
 * The size a box is on, from the memory recorded on its row — the same derivation billing uses
 * (`size-billing.ts`), so the dialog and the invoice can never disagree about which tier a box is.
 */
export function currentSizeOf(ramGb: number | null): BoxSizeId | null {
  if (ramGb === null) return null;
  return sizeForRam(ramGb)?.id ?? null;
}

/** "Standard" for a tier we know, else the raw memory. For copy that has to name the size. */
export function sizeLabelOf(ramGb: number | null): string {
  if (ramGb === null) return "Your own machine";
  return sizeForRam(ramGb)?.label ?? `${ramGb} GB`;
}

/** The catalogue row for a size id, or throw — callers have already validated the id. */
export function requireSize(id: BoxSizeId) {
  const size = boxSize(id);
  if (!size) throw new Error(`Unknown box size: ${id}`);
  return size;
}
