import { pairingOpts } from "./disk-encryption";
import { diskCardNote, diskLockedUnpaired, recoverableDisk } from "./disk-pairing";
import { recoveryKeyOf } from "./disk-pairing.server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import type { DiskStatusView } from "./disk.schema";
import { readLockedBox } from "./disk-unlock.server";

/**
 * The disk panel's server-side loader, for the agent page and the firewall page.
 *
 * Returns null rather than throwing when the box is not this organization's: the page has already
 * decided what to 404 on, and a disk card is not worth making a whole page fail.
 */
export async function runGetDiskStatus(organizationId: string, vmId: string): Promise<DiskStatusView | null> {
  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)),
    columns: {
      id: true, name: true, role: true, diskState: true, diskSeenAt: true,
      diskRecoveryBlob: true, diskUnlockIdentity: true, diskUnlockFingerprint: true, diskPartners: true, secured: true, createdAt: true, status: true, provider: true,
    },
  });
  if (!row) return null;

  const view: DiskStatusView = {
    state: row.diskState,
    name: row.name,
    role: row.role,
    lastSeenAt: row.diskSeenAt?.toISOString() ?? null,
    recoverySealed: !!row.diskRecoveryBlob,
    recoverable: recoverableDisk(row),
    identityFingerprint: row.diskUnlockFingerprint,
    note: diskCardNote(row, pairingOpts()),
    neverPaired: diskLockedUnpaired(row),
    locked: null,
  };
  // Only a box we already believe is locked is worth calling: a running box has nothing listening on
  // that path, so asking every time would put a timeout on every page load.
  // Also an agent that never said anything about its disk and may be locked: a box locked before
  // its first report was accepted cannot tell us, so it is asked. If it answers that it is locked,
  // the owner gets the place to paste the recovery key all the same.
  if (row.diskState !== "locked" && view.note !== "silent") return withKey(organizationId, view, row.diskRecoveryBlob);

  const live = await readLockedBox(organizationId, row.id);
  if (live?.locked) {
    if (view.note === "silent") {
      view.state = "locked";
      view.neverPaired = true;
      view.note = null;
      view.recoverySealed = (live.sealed ?? row.diskRecoveryBlob) != null;
      view.recoverable = view.recoverySealed;
    }
    view.locked = {
      bootId: live.bootId,
      unlockPublicKey: live.unlockPublicKey,
      signature: live.signature,
      identityPublicKey: live.identityPublicKey,
      sealed: live.sealed ?? row.diskRecoveryBlob,
    };
  }
  return withKey(organizationId, view, view.locked?.sealed ?? row.diskRecoveryBlob);
}

/** Adds which recovery key the passphrase is sealed to, read off the blob the panel would open. */
async function withKey(organizationId: string, view: DiskStatusView, blob: unknown): Promise<DiskStatusView> {
  const key = await recoveryKeyOf(organizationId, blob);
  return { ...view, sealedTo: key.sealedTo, recoveryKey: key.state };
}
