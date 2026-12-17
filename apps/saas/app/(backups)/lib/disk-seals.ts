import type { DiskResealReport, PastRecoveryKey } from "@/lib/db/schema/backups";

/**
 * Which recovery key each box's disk passphrase is sealed to, for the Backups page
 * (docs/plans/recovery-key-reseal.md).
 *
 * When the recovery key is replaced, the firewall has every box seal its passphrase to the new
 * key. A box that was off, locked or on older software is done later, and until then the previous
 * key is the one that opens it. This says how many boxes are on the current key and lists the rest
 * with the reason.
 *
 * Two sources, kept apart. Whether a box is on the current key is read off the box's own sealed
 * blob, which names its key. Why a box is not is the firewall's word (`disk_reseal` on its
 * heartbeat). The console decides nothing here: it cannot start a re-seal or mark one done.
 */

/**
 * - `off`: the firewall could not reach the box.
 * - `locked`: its disk is not open, so it cannot read its passphrase.
 * - `update`: its software cannot take a new key.
 * - `failed`: it tried and could not. `message` is the box's own sentence.
 * - `unconfirmed`: the current key was saved without a code, so no disk is moved to it.
 * - `firewall`: the firewall has never said anything about sealing: its software is from before this.
 * - `waiting`: nothing wrong is known. The firewall has not got to it, or the box has not reported yet.
 */
export type DiskSealReason = "off" | "locked" | "update" | "failed" | "unconfirmed" | "firewall" | "waiting";

export type DiskSealBox = {
  vmId: string;
  name: string;
  role: "agent" | "firewall" | "brain";
  /** The tag in the box's blob. Null for a blob from before boxes named their key. */
  sealedTo: string | null;
  /** The replaced key that tag belongs to, when the console has it on record. */
  key: { fingerprint: string | null; replacedAt: string } | null;
  reason: DiskSealReason;
  message: string | null;
};

export type DiskSealsView = {
  /** Boxes with a sealed disk passphrase on record. */
  total: number;
  /** How many of them are sealed to the organization's recovery key of today. */
  current: number;
  /** Boxes on an earlier key, or on one the console cannot name. */
  behind: DiskSealBox[];
  /**
   * True when boxes are behind because the current key was saved without a code. The page then
   * offers to confirm the key, which is what moves them.
   */
  notMoved: boolean;
  /** Boxes that are not reporting now, by name: a replacement started now reaches them later. */
  offNow: string[];
};

export type DiskSealInput = {
  boxes: Array<{ id: string; name: string | null; role: string; sealedTo: string | null; running?: boolean }>;
  /** `recoveryKeyTag` of the organization's recovery public key. Null when there is none on record. */
  currentTag: string | null;
  /** True when the current key was accepted without a code. */
  tofu: boolean;
  history: PastRecoveryKey[];
  report: DiskResealReport | null;
  /** The firewall's vm id, to read its own state out of the report. */
  firewallVmId: string | null;
};

const roleOf = (role: string): DiskSealBox["role"] => (role === "mitm" ? "firewall" : role === "gbrain" ? "brain" : "agent");

export function diskSealsView(input: DiskSealInput): DiskSealsView | null {
  const { boxes, currentTag } = input;
  if (!currentTag || boxes.length === 0) return null;
  // The firewall's states are for the key it holds. When that is not the key on record here (a
  // beat from before the replacement landed), they say nothing about this key.
  const report = input.report && input.report.target === currentTag ? input.report : null;
  // No code on the key: the firewall says so, and before its first report the console's own record does.
  const unconfirmed = input.report ? !input.report.confirmed : input.tofu;
  const behind: DiskSealBox[] = [];
  for (const box of boxes) {
    if (box.sealedTo === currentTag) continue;
    const said = box.id === input.firewallVmId ? report?.self : report?.agents.find((a) => a.vmId === box.id);
    const past = box.sealedTo ? [...input.history].reverse().find((k) => k.tag === box.sealedTo) : undefined;
    let reason: DiskSealReason = "waiting";
    if (unconfirmed) reason = "unconfirmed";
    else if (!input.report) reason = "firewall";
    else if (said && said.state !== "done" && said.state !== "none") reason = said.state;
    behind.push({
      vmId: box.id,
      name: box.name ?? box.id,
      role: roleOf(box.role),
      sealedTo: box.sealedTo,
      key: past ? { fingerprint: past.fingerprint, replacedAt: past.replacedAt } : null,
      reason,
      message: reason === "failed" && said?.message ? said.message : null,
    });
  }
  // Firewall first, then by name: the firewall is the box the others depend on.
  behind.sort((a, b) => Number(b.role === "firewall") - Number(a.role === "firewall") || a.name.localeCompare(b.name));
  const offNow = boxes.filter((b) => b.running === false).map((b) => b.name ?? b.id).sort((a, b) => a.localeCompare(b));
  return { total: boxes.length, current: boxes.length - behind.length, behind, notMoved: unconfirmed && behind.length > 0, offNow };
}

/** The reason as the page says it, after the box's name. */
export function diskSealReasonText(box: Pick<DiskSealBox, "reason" | "message" | "role">): string {
  switch (box.reason) {
    case "off":
      return "Off or out of reach. It is sealed to the new key when it answers again.";
    case "locked":
      return "Its disk is locked. Open it with the earlier key; it is sealed to the new key after.";
    case "update":
      return box.role === "firewall" ? "Needs an update. Update the firewall." : "Needs an update. Update it and it is sealed to the new key.";
    case "failed":
      return `Could not be sealed${box.message ? `: ${box.message}` : "."} Your firewall tries again every few minutes.`;
    case "firewall":
      return "Your firewall needs an update before it can seal boxes to a new key.";
    case "unconfirmed":
      return "Not moved: this key was saved without a confirmation code.";
    default:
      return "Your firewall is working on it.";
  }
}

/**
 * The entry to add to the history when the organization's recovery key changes. Null when there was
 * no key before, or the key is the same one (a confirmation of the key already on record).
 */
export function pastKeyEntry(
  before: { publicKey: string | null; fingerprint: string | null; setAt: Date | null },
  next: { publicKey: string },
  tagOfBefore: string | null,
  now: Date,
): PastRecoveryKey | null {
  if (!before.publicKey || !tagOfBefore || before.publicKey === next.publicKey) return null;
  return { publicKey: before.publicKey, fingerprint: before.fingerprint, tag: tagOfBefore, setAt: before.setAt?.toISOString() ?? null, replacedAt: now.toISOString() };
}

/** Twenty replaced keys is more than any organization has; the cap keeps the row small. */
export const MAX_PAST_KEYS = 20;

/** Boxes the firewall newly reports as sealed again, compared with its last report: for Activity. */
export function newlyMoved(before: DiskResealReport | null, now: Omit<DiskResealReport, "seenAt">, firewallVmId: string): string[] {
  if (!now.confirmed || !now.target) return [];
  const prior = before && before.target === now.target ? before : null;
  const was = (vmId: string) => (vmId === firewallVmId ? prior?.self : prior?.agents.find((a) => a.vmId === vmId));
  const moved = (b: { state: string; moved?: boolean } | null | undefined) => b?.state === "done" && b.moved === true;
  const out: string[] = [];
  if (moved(now.self) && !moved(was(firewallVmId))) out.push(firewallVmId);
  for (const a of now.agents) if (moved(a) && !moved(was(a.vmId))) out.push(a.vmId);
  return out;
}
