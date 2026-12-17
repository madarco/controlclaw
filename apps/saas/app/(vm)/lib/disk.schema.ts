import { z } from "zod";
import type { VmRole } from "@/lib/db/schema/vm";

export const diskStatusInput = z.object({ vmId: z.string().min(1) });

/**
 * The sealed passphrase, as the owner's browser produces it. Opaque here on purpose: the control plane
 * validates the shape so a malformed body is a 400 rather than a confusing box-side refusal, and looks
 * at nothing inside it, because there is nothing inside it we could read.
 */
export const sealedPassphraseSchema = z.object({
  v: z.literal(1),
  eph: z.string().min(1).max(128),
  iv: z.string().min(1).max(64),
  ct: z.string().min(1).max(4096),
  // No `to`: what the browser seals is for the box's key of this boot, not for a recovery key.
});

export const diskUnlockInput = z.object({
  vmId: z.string().min(1),
  sealed: sealedPassphraseSchema,
});

export type DiskStatusView = {
  /** `none` = this box has no encrypted container: built before the feature, or unsecured. */
  state: "none" | "locked" | "unlocked";
  name: string;
  role: VmRole;
  lastSeenAt: string | null;
  /** Whether a recovery key can open this box at all. False means nothing sealed a passphrase yet. */
  recoverySealed: boolean;
  /**
   * Whether the recovery key could open this box once it is locked (`recoverableDisk`): a sealed
   * passphrase on record and a box that can say it is locked. Left out: taken from `recoverySealed`.
   */
  recoverable?: boolean;
  /** The tag of the recovery key the passphrase is sealed to, as the box reported it. Null: an older box that does not say. */
  sealedTo?: string | null;
  /** Whether that is the organization's recovery key of today (`disk-pairing.ts`, `recoveryKeyState`). */
  recoveryKey?: "current" | "other" | "unknown";
  /**
   * For an agent whose disk is not known to be paired (`disk-pairing.ts`): `pairing` a new agent's
   * first minutes, `lost` an older agent whose disk has no partner any more, `silent` one that never
   * said anything about its disk and may be locked. Left out when there is nothing to say.
   */
  note?: "pairing" | "lost" | "silent" | null;
  /** Locked, and it never had a partner: no other box will open it, only the recovery key. */
  neverPaired?: boolean;
  /** Shown next to the recovery key so an owner has something to compare a box's identity against. */
  identityFingerprint: string | null;
  /** Present only while the box is locked AND answering. What the browser needs to seal a passphrase. */
  locked: null | {
    bootId: string;
    unlockPublicKey: string;
    signature: string;
    identityPublicKey: string;
    sealed: unknown;
  };
};
