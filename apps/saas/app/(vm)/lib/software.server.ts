import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm, type VmSoftware } from "@/lib/db/schema/vm";
import { featuresChanged, parseBoxSoftware, softwareChanged, softwareView, type BoxSoftwareView } from "./software.schema";

/**
 * Storing what a box says it is running. See `./software.schema.ts` for the shape and why every field
 * is untrusted.
 *
 * Both reporting paths land here: `/api/vm-agent/ready` (both kinds of box), the firewall
 * heartbeat, and the `/status` probe the console makes while an agent's page is open. The
 * heartbeat is the reason for the "only when it changed" rule — it arrives every five seconds
 * per box, and the value changes a few times a year.
 */

/** What is stored for a box after a report: the value and since when it has been that value. */
export type StoredSoftware = { software: VmSoftware | null; at: Date | null };

/**
 * Record a report against a row whose current `software` is already in hand. Returns what is
 * now stored, so a caller building a response can use it without re-reading.
 *
 * Never throws: a box must be able to report ready, or beat, even if this fails.
 */
export async function recordVmSoftware(
  row: { id: string; software: VmSoftware | null; softwareAt: Date | null },
  reported: unknown,
  now: Date = new Date(),
): Promise<StoredSoftware> {
  const unchanged: StoredSoftware = { software: row.software, at: row.softwareAt };
  const next = parseBoxSoftware(reported);
  // A box that said nothing keeps what it said last time. Silence is an older daemon, not a box
  // that has lost its software.
  if (!next) return unchanged;
  const version = softwareChanged(row.software, next);
  if (!version && !featuresChanged(row.software, next)) return unchanged;
  // A box that only gained a feature (the firewall told it where it is, and now it says `open_v1`)
  // is still on the same version, so `softwareAt`, "since when this version", does not move.
  const at = version ? now : (row.softwareAt ?? now);
  try {
    await db.update(vm).set({ software: next, softwareAt: at }).where(eq(vm.id, row.id));
  } catch (error) {
    console.error("[software] could not record what the box reported", { vmId: row.id, error });
    return unchanged;
  }
  return { software: next, at };
}

/**
 * What one box is running, by vm id. Deliberately not scoped to an organization: this is the
 * seam `app/(admin)` will use, and an admin looks across organizations. Callers reached from a
 * customer session must scope the row themselves — `runGetAgentSettings` and `runGetFirewall`
 * both read the column off a row they have already scoped, and do not call this.
 */
export async function getVmSoftware(vmId: string): Promise<BoxSoftwareView | null> {
  const row = await db.query.vm.findFirst({
    where: eq(vm.id, vmId),
    columns: { software: true, softwareAt: true },
  });
  if (!row) return null;
  return softwareView(row.software, row.softwareAt);
}
