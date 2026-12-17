import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { orgBackupSettings } from "@/lib/db/schema/backups";
import { recoveryKeyTag, sealedTo } from "@controlclaw/backup-envelope";
import { assertPairedOrConfirmed, pairingOf, recoverableDisk, recoveryKeyState, type PairingBox, type RecoveryKeyState, type SilentProbe } from "./disk-pairing";
import { pairingOpts } from "./disk-encryption";
import { readLockedBox } from "./disk-unlock.server";

/** The feature an agent's software reports when its box says how many partners its disk has (vm-agent `software.ts`, the role's marker). */
export const DISK_PARTNERS_FEATURE = "disk_partners";

/**
 * Which recovery key a box's passphrase is sealed to: the tag in its blob, and whether that is the
 * organization's recovery key of today (`disk-pairing.ts`, `recoveryKeyState`). The console only
 * reads and shows this. Sealing a box again after the recovery key was replaced is not done here.
 */
export async function recoveryKeyOf(organizationId: string, blob: unknown): Promise<{ sealedTo: string | null; state: RecoveryKeyState }> {
  const tag = sealedTo(blob);
  if (!tag) return { sealedTo: null, state: "unknown" };
  const row = await db.query.orgBackupSettings.findFirst({ where: eq(orgBackupSettings.organizationId, organizationId), columns: { recoveryPublicKey: true } });
  let current: string | null = null;
  try {
    current = row?.recoveryPublicKey ? await recoveryKeyTag(row.recoveryPublicKey) : null;
  } catch {
    // A key on record that does not decode: not known, and the wording falls back to the careful one.
  }
  return { sealedTo: tag, state: recoveryKeyState(tag, current) };
}

/** How long a box that never reported is waited for. Short: a person is looking at a button. */
export const SILENT_PROBE_MS = 5_000;

export type AskDeps = {
  probe?: typeof readLockedBox;
  /** A tool call (MCP, WebMCP): the box is not asked. A tool gets one fixed sentence whatever it would answer. */
  noProbe?: boolean;
};

type AskedBox = PairingBox & { id: string; organizationId: string; diskRecoveryBlob: unknown; diskUnlockIdentity: string | null };

/**
 * The pairing question with everything it needs read here, so that no caller can leave a part out:
 * whether the recovery key could open the disk afterwards, which recovery key that is, and, for an
 * agent that never said anything about its disk, what the box itself answers.
 *
 * That last one is the same call its Encrypted disk section makes (`disk.server.ts`), so the dialog
 * and the section agree: a box that answers "locked" is told a restart then loses nothing, and one
 * that does not answer is not said to have lost everything. The answer comes from a box with no
 * pinned identity, so it changes the words and never what has to be confirmed.
 */
export async function askPairing(box: AskedBox, confirmed: boolean | undefined, confirmName?: string | null, deps: AskDeps = {}): Promise<void> {
  if (box.role != null && box.role !== "openclaw") return;
  const pairing = pairingOf(box, pairingOpts());
  if (pairing === "paired") return;
  let blob = box.diskRecoveryBlob;
  let recoverable = recoverableDisk(box);
  let probe: SilentProbe | null = null;
  // Asked once per action: the answer only chooses the words, and every answer needs the name typed,
  // so the call that comes back with the name is not held up by a second one.
  const named = confirmed === true && !!box.name && (confirmName ?? "").trim() === box.name;
  if (pairing === "silent" && !named && !deps.noProbe) {
    const live = await (deps.probe ?? readLockedBox)(box.organizationId, box.id, { timeoutMs: SILENT_PROBE_MS });
    probe = live?.locked ? "locked" : live && live.locked === false ? "open" : "no-answer";
    if (live?.locked) {
      // A box that answers is one whose page offers the key form; what it needs is a sealed passphrase.
      blob = live.sealed ?? blob;
      recoverable = blob != null;
    }
  }
  const recoveryKey = (await recoveryKeyOf(box.organizationId, blob)).state;
  assertPairedOrConfirmed({ ...box, recoverable, recoveryKey }, confirmed, { ...pairingOpts(), confirmName, probe });
}

/**
 * The pairing question, for an action that restarts or powers off an agent's server
 * (`disk-pairing.ts`). Throws the warning unless the disk is paired or the person confirmed.
 *
 * When they confirmed for a new agent that had not yet said anything about its disk, that is
 * written down as "no partner". Such an agent comes back locked, and a box that was restarted
 * before its first disk report was accepted cannot tell the console so itself (its report is signed
 * with an identity it never got to register). With the 0 on record, its page says its disk may be
 * locked, and the next action still asks (`pairingOf` reads a silent agent's 0 as unpaired).
 *
 * Only for a box whose software reports the count (`disk_partners`): it is that box's own next
 * report that corrects the 0. A box that never reports one would keep it for ever.
 */
export async function confirmPairing(
  box: AskedBox & { software?: { features?: string[] } | null },
  confirmed: boolean | undefined,
  confirmName?: string | null,
  deps: AskDeps = {},
): Promise<void> {
  await askPairing(box, confirmed, confirmName, deps);
  const reports = box.software?.features?.includes(DISK_PARTNERS_FEATURE) === true;
  if (confirmed === true && reports && box.role === "openclaw" && box.diskPartners == null && pairingOf(box, pairingOpts()) !== "paired") {
    await db.update(vm).set({ diskPartners: 0 }).where(and(eq(vm.id, box.id), isNull(vm.diskPartners)));
  }
}
