import type { VmRole } from "@/lib/db/schema/vm";

/**
 * The "Disk locked" marker on the console's cards, and where it goes.
 *
 * Only `locked` draws it. `unlocked` needs nothing, and `none` (a plain disk: an older box or a
 * development one) has nothing to open. A missing value is read the same way as `none`: a card that
 * does not know must not tell somebody to go and type their recovery key.
 */

export type DiskBadgeState = "none" | "locked" | "unlocked";

export function diskLockedBadge(state: DiskBadgeState | null | undefined): boolean {
  return state === "locked";
}

/**
 * The Encrypted disk section the recovery-key form is in. `#disk` is not a tab on either page, so it
 * lands on the default tab, which is where that section is, and the browser scrolls to it.
 */
export function diskSectionHref(box: { id: string; role: VmRole }): string {
  if (box.role === "mitm") return "/dashboard/firewall#disk";
  // The Brain page arrives with the console half of the brain (docs/plans/gbrain.md §7).
  if (box.role === "gbrain") return "/dashboard/brain#disk";
  return `/dashboard/agents/${box.id}#disk`;
}
