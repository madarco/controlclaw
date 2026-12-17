/**
 * Pure helpers for the disk-open lines on the Activity page (`recordDiskOpens` in
 * disk-encryption.ts). Kept apart so they can be tested without a database.
 */

/** The gate's reason when the caller's address is not on its partner list (`cc-secure-daemon`). */
export const NOT_A_PARTNER = "not a partner of this organization";
/**
 * The gate's reason when the box could not reach its own `tangd` (`cc-secure-daemon`, T-97).
 *
 * Must match that file's string exactly — it is the only thing that keeps the two halves agreeing
 * about this case, and getting it wrong degrades to the ordinary refusal line rather than breaking.
 */
export const TANG_NOT_ANSWERING = "this box's tang is not answering, so nothing was forwarded";
/** How long after a box is created a "not a partner" refusal of it is still its own first boot. */
export const DISK_FIRST_BOOT_RACE_MS = 2 * 60 * 60_000;

/**
 * A refusal that is the org's own new box pairing before its partner has heard of it.
 *
 * Every new agent hits this once, by construction. Its first disk report is what records its tang
 * thumbprint, and it binds a keyslot to the firewall straight after — but the firewall only learns
 * its partners from its own report, once a minute, so its gate turns the agent away as "not a
 * partner". The agent binds again on its next minute and gets in (production, 2026-09-27:
 * `family`, 16:06:44). Shown as a red "blocked" it read as an intruder on the owner's first day.
 *
 * Narrow on purpose: the address has to be one of this organization's own boxes, not the reporter,
 * not being deleted, and created less than `DISK_FIRST_BOOT_RACE_MS` before the refusal. Anything
 * else stays a refusal — a box that has been a partner for days being turned away is worth seeing.
 */
export function firstBootPartner(
  o: { ip: string; why?: string | null },
  at: Date,
  own: Array<{ id: string; name: string; privateIp: string | null; createdAt: Date }>,
  reporterId: string,
): { name: string } | null {
  if (o.why !== NOT_A_PARTNER) return null;
  const match = own.find((b) => b.id !== reporterId && b.privateIp === o.ip);
  if (!match) return null;
  const age = at.getTime() - match.createdAt.getTime();
  return age >= 0 && age <= DISK_FIRST_BOOT_RACE_MS ? { name: match.name } : null;
}

/** The status and summary for one gate event, once the first-boot race has been decided. */
export interface DiskOpenLine {
  status: "allowed" | "blocked" | "retried";
  summary: string;
}

/**
 * What the owner reads on the Activity page for one line from a box's tang gate.
 *
 * Three cases, and the third is why this is a function rather than a ternary. A box that could not
 * reach its own `tangd` is not refusing its partner — it is broken, and it is the box writing the
 * line. Reported as a refusal it sends the owner to look at their partner list, or at the agent that
 * was asking, for a fault that is on this box and that `sudo cc-secure mount` fixes (T-97).
 */
export function diskOpenLine(o: { event: "tang.opened" | "tang.refused" | "tang.adv"; ip: string; name?: string | null; why?: string | null }, race: { name: string } | null): DiskOpenLine {
  const who = o.name || o.ip;
  if (o.event === "tang.opened") return { status: "allowed", summary: `Disk opened for ${who}` };
  if (race) return { status: "retried", summary: `Disk pairing with ${race.name} waited for it to finish setting up` };
  if (o.why === TANG_NOT_ANSWERING) {
    return { status: "blocked", summary: `Could not open this disk for ${who}: this box's own tang was not answering` };
  }
  return { status: "blocked", summary: `Refused to open this disk for ${who}` };
}
