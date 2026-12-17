/**
 * An agent's own storage (the encrypted container behind `~/.openclaw`) and making it larger
 * (docs/features/disk-encryption.md, "Making an agent's storage larger"). Client-safe: the dialog,
 * the demo page and the server share these types, rules and sentences.
 *
 * Sizes travel in GiB, because that is what the box grows by, and are shown in decimal GB, which is
 * how the plans and the meters name a size: a 20 GiB container reads "21 GB".
 */

export const GIB = 2 ** 30;

/** What the agent's `GET /storage` answers, once checked (`parseStorageInfo`). */
export type StorageInfo = {
  present: boolean;
  mounted: boolean;
  sizeGb: number;
  maxGb: number;
  diskBytes: number;
  usedBytes: number | null;
  pending: boolean;
};

export type AgentStorageView = { vmId: string; canManage: boolean } & (
  | {
      /** `no-room`: the box allows no size above the current one. */
      state: "ok" | "no-room";
      sizeGb: number;
      maxGb: number;
      /** What is in use inside, in bytes. */
      usedBytes: number | null;
      /** The server's disk, in bytes. */
      diskBytes: number;
      /** The sizes offered, in GiB, smallest first. Empty when there is no room. */
      choices: number[];
      /** A grow was interrupted; the one choice is the current size, which finishes it. */
      pending: boolean;
      /** Something else is happening to this agent, in a sentence. Nothing can be chosen then. */
      busy: string | null;
    }
  /**
   * `old`: the agent's software cannot do this yet. `off`: its server is not running. `locked`: its
   * disk is locked. `none`: it has no encrypted storage (created before 26 September 2026).
   * `unreachable`: it did not answer.
   */
  | { state: "old" | "off" | "locked" | "none" | "unreachable" }
);

const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100_000 ? v : null);
const bytes = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e15 ? v : null);

/** The agent's answer, or null when it is not one the console accepts. Nothing else is read from it. */
export function parseStorageInfo(raw: unknown): StorageInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.present === false) return { present: false, mounted: false, sizeGb: 0, maxGb: 0, diskBytes: 0, usedBytes: null, pending: false };
  const sizeGb = int(o.sizeGb);
  const maxGb = int(o.maxGb);
  const diskBytes = bytes(o.diskBytes);
  if (o.present !== true || sizeGb === null || maxGb === null || diskBytes === null || sizeGb < 1 || maxGb < sizeGb) return null;
  return { present: true, mounted: o.mounted === true, sizeGb, maxGb, diskBytes, usedBytes: bytes(o.usedBytes), pending: o.pending === true };
}

/**
 * The short list the dialog offers: 10 GiB more, twice the current size, and the most the box
 * allows. Only sizes above the current one and within the limit.
 */
export function growChoices(sizeGb: number, maxGb: number): number[] {
  if (maxGb <= sizeGb) return [];
  const wanted = [sizeGb + 10, sizeGb * 2, maxGb].filter((gb) => gb > sizeGb && gb <= maxGb);
  return [...new Set(wanted)].sort((a, b) => a - b);
}

/** "21 GB" for a 20 GiB container: decimal, whole. */
export function gbLabel(gib: number): string {
  return `${Math.round((gib * GIB) / 1e9)} GB`;
}

/** "80 GB" for a server disk of 80,279,486,464 bytes. Hetzner names its disks in round decimal GB. */
export function diskLabel(diskBytes: number): string {
  const gb = diskBytes / 1e9;
  // A filesystem is a little smaller than the disk it is on; show the size the server is sold with.
  // (Measured: 40.0, 80.3 and 160.9 for the 40, 80 and 160 GB disks.)
  const sold = [40, 80, 160, 240, 320, 360].find((s) => gb <= s * 1.02 && gb >= s * 0.92);
  return `${sold ?? Math.round(gb)} GB`;
}

/** What the dialog says when the box allows nothing more. */
export function noRoomText(diskBytes: number): string {
  return `This server’s disk is ${diskLabel(diskBytes)} and the agent’s storage already uses all the space it can. Free some space, or contact support for a server with a larger disk. Changing size adds memory and CPU, not disk.`;
}

/** Where "Contact support" goes from the no-room note. */
export const STORAGE_SUPPORT_HREF = "mailto:support@controlclaw.com?subject=Agent%20storage";

export const STORAGE_NOTES = {
  old: "Update this agent to add storage.",
  off: "The agent is off. Turn it on to add storage.",
  locked: "The agent’s disk is locked. Unlock it first.",
  none: "This agent was created before agents had storage of their own that can be made larger.",
  unreachable: "The agent didn’t answer. Try again in a moment.",
} as const;

/** The Activity line. No size to grow from: an interrupted grow was finished. */
export function grownMessage(name: string | null, fromGb: number | null, toGb: number | null): string {
  const who = `the storage of ${name ?? "agent"}`;
  if (toGb === null) return `Grew ${who}`;
  return fromGb === null || fromGb >= toGb ? `Finished growing ${who} to ${gbLabel(toGb)}` : `Grew ${who} from ${gbLabel(fromGb)} to ${gbLabel(toGb)}`;
}
