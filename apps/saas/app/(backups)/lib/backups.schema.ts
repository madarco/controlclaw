import { z } from "zod";
import type { BackupArchive, BackupChangeStatus, BackupKind, BackupStatus, BackupTrigger } from "@/lib/db/schema/backups";
import type { DiskSealsView } from "./disk-seals";

/** Types and inputs for encrypted backups. See `docs/features/backups.md`. */

export const ARCHIVE_KINDS = ["workspace", "state"] as const;
export type AgentArchiveKind = (typeof ARCHIVE_KINDS)[number];
/** The organization's brain has one archive: its database dump and pages (docs/plans/gbrain.md §10). */
export const BOX_ARCHIVE_KINDS = ["workspace", "state", "gbrain"] as const;
export type BoxArchiveKind = (typeof BOX_ARCHIVE_KINDS)[number];

/** What a box of this role is backed up as. */
export function archiveKindsFor(role: string): BoxArchiveKind[] {
  return role === "gbrain" ? ["gbrain"] : [...ARCHIVE_KINDS];
}

/** A base64 X25519 public key: 32 raw bytes. The browser generates it; we only ever see this half. */
export const publicKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9+/]{43}=$/, "That isn’t a backup key");

/** A base64 sealed box over a 32-byte data key: 48 bytes of overhead + 32 = 80 raw bytes. */
export const wrappedKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9+/]{107}=$/, "That isn’t a wrapped backup key");

/**
 * Turning backups on. BOTH public halves of the recovery key travel: the X25519 one data keys are
 * wrapped to, and the Ed25519 one the firewall checks `npx @controlclaw/recover`'s signatures
 * against. They are derived from the one secret the owner keeps, and both are as public as a
 * public key is — the secret still never leaves the page.
 */
export const enableBackupsSchema = z.object({
  recoveryPublicKey: publicKeySchema,
  /** Optional so a console tab open from before this shipped still works; the CLI then stays off. */
  recoverySigningPublicKey: publicKeySchema.optional(),
});

export const replaceRecoveryKeySchema = enableBackupsSchema;

/**
 * Where an organization stands on the recovery key its next secured box needs
 * (`recoveryKeyRequirement` in `(vm)/lib/disk-encryption.ts`).
 *
 *   - `not_needed` — encryption is off for the boxes it would create, or it already has an
 *     encrypted box (it got past this once; a key rotated away must not strand it now);
 *   - `set`        — it has one;
 *   - `needed`     — it has none and no firewall yet: the key is saved straight to the control
 *     plane (`runSetFirstRecoveryKey`) and the firewall is handed it when it starts. This is every
 *     new organization, which is why onboarding and the create-agent dialog ask for it;
 *   - `needed_via_backups` — it has none but already has a firewall, which is the authority on the
 *     key from then on, so the key goes through Backups and the firewall's own confirmation.
 */
export type RecoveryKeyRequirement =
  | { state: "not_needed" }
  | { state: "set"; fingerprint: string | null }
  | { state: "needed" }
  | { state: "needed_via_backups" };

/**
 * The organization's first recovery key, saved before it has a firewall. Both halves are required
 * here, unlike `enableBackupsSchema`: this path is new, so there is no older tab to stay compatible
 * with, and the firewall can only be handed a key it has both halves of.
 */
export const setFirstRecoveryKeySchema = z.object({
  recoveryPublicKey: publicKeySchema,
  recoverySigningPublicKey: publicKeySchema,
});

export const backupNowSchema = z.object({
  vmId: z.string().min(1),
  /** Both archives by default; the console never offers less, but the API allows it. */
  kinds: z.array(z.enum(BOX_ARCHIVE_KINDS)).min(1).max(2).default([...ARCHIVE_KINDS]),
});

export const restoreBackupSchema = z.object({
  backupId: z.string().min(1),
  archiveKind: z.enum(BOX_ARCHIVE_KINDS),
  /** Where to restore it. Defaults to the agent it came from. */
  vmId: z.string().min(1).optional(),
  /**
   * A data key the owner's browser rewrapped to the firewall's current public key, after a rebuild
   * left the stored wrap useless. Absent on the normal path.
   */
  rewrapped: wrappedKeySchema.optional(),
  /**
   * The Ed25519 half of the pasted recovery key. Sent so a key made before the offline path
   * existed picks up its signing half the first time it is used here — the owner should not have
   * to replace a perfectly good recovery key to get the CLI working.
   */
  recoverySigningPublicKey: publicKeySchema.optional(),
});

/**
 * Putting the firewall back from one of its own backups. The wrap is always required: a firewall
 * backup is sealed to the recovery key alone, so there is never a stored wrap the current firewall
 * could use — the owner's browser has to make one.
 */
export const restoreFirewallSchema = z.object({
  backupId: z.string().min(1),
  rewrapped: wrappedKeySchema,
  /** Typed by the owner in the dialog, and checked here as well as in the page. */
  typed: z.string().trim(),
  /** As above: the signing half of the key just pasted, so an older key backfills it. */
  recoverySigningPublicKey: publicKeySchema.optional(),
});

export const backupIdSchema = z.object({ backupId: z.string().min(1) });
export const backupChangeIdSchema = z.object({ changeId: z.string().min(1) });

/** What the owner types in the firewall-restore dialog, as the dialog asks for it. */
export const FIREWALL_RESTORE_PHRASE = "restore";

/** The published package. One constant, so the console, the docs and the README cannot drift. */
export const RECOVER_CLI_COMMAND = "npx @controlclaw/recover";
/** The recovery routes answer on the agent port, over TLS. */
export const RECOVER_CLI_DEFAULT_PORT = 3100;
export const confirmBackupChangeSchema = z.object({
  changeId: z.string().min(1),
  code: z.string().trim().min(4).max(16),
});
export const downloadBackupSchema = z.object({
  backupId: z.string().min(1),
  archiveKind: z.enum([...BOX_ARCHIVE_KINDS, "firewall"]),
});
export const backupScheduleSchema = z.object({
  scheduleEnabled: z.boolean(),
  scheduleHourUtc: z.number().int().min(0).max(23).optional(),
});

/** A backup as the console lists it. No file names, because the control plane does not have them. */
export type BackupView = {
  id: string;
  vmId: string | null;
  vmName: string;
  kind: BackupKind;
  status: BackupStatus;
  trigger: BackupTrigger;
  archives: BackupArchive[];
  plainBytes: number;
  cipherBytes: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
  /** Which private halves can open it, by recipient. Drives the "needs your recovery key" notice. */
  recipients: { recipient: "firewall" | "recovery"; fingerprint: string }[];
  /**
   * True when no stored wrap matches the firewall's CURRENT key, so restoring needs the recovery key
   * pasted into the browser. The common case after a firewall rebuild.
   */
  needsRecoveryKey: boolean;
  /**
   * The data key sealed to the recovery key, sent to the browser only when it is needed — it is what
   * the page unseals with the pasted recovery key and reseals to the firewall. Opaque and useless to
   * anyone without that key, which is why serving it is safe; null otherwise, so it is not lying
   * around in pages that have no use for it.
   */
  recoveryWrapped: string | null;
};

export type BackupChangeView = {
  id: string;
  kind: "restore" | "recovery_key" | "firewall_restore";
  vmId: string | null;
  backupId: string | null;
  archiveKind: BoxArchiveKind | null;
  summary: string;
  status: BackupChangeStatus;
  tofu: boolean;
  sentVia: string | null;
  attemptsLeft: number | null;
  expiresAt: string | null;
  error: string | null;
  createdAt: string;
  /** The firewall has had longer than a command's life and never picked this up. */
  stuck: boolean;
};

/** `useFirewallChange` calls a change stuck after this long in `queued`. Same as updates. */
export const BACKUP_CHANGE_STUCK_MS = 20_000;

export type BackupRecoveryKeyView = {
  fingerprint: string;
  /** Accepted without a code, because nobody was approved on any channel yet. */
  tofu: boolean;
  setAt: string;
  /**
   * Saved before the organization had a firewall (at sign-up, or in the create-agent dialog), and no
   * firewall has confirmed holding it yet. The first firewall is handed it when it starts.
   */
  awaitingFirewall?: boolean;
};

/**
 * What the console needs to print the `npx @controlclaw/recover` commands, and to be honest about
 * whether they will work.
 *
 * Every field here came off the firewall's heartbeat or out of our own tables, which means the
 * console is serving it — and the console is the thing this whole path exists to route around. So
 * the card prints it as a convenience and tells the owner, in the same breath, to check the two
 * fingerprints against the box's serial console. That is the check; this is the typing saved.
 */
export type RecoverCliView = {
  /** False when the firewall is not serving the routes: the card then says so instead of a command. */
  available: boolean;
  /** Why not, when it is not. */
  reason: string | null;
  /** The firewall's address, as `--firewall`. Null before the box has one. */
  host: string | null;
  port: number;
  /** `--fingerprint`: the certificate the box says it serves the recovery routes with. */
  certFingerprint: string | null;
  /** What the box should print as its "recovery command key", and what the CLI prints. */
  recoveryControlFingerprint: string | null;
  /** The package as it is invoked, so the copy in the page and the docs cannot drift. */
  command: string;
};

/** What the org's Backups settings page needs. */
export type BackupSettingsView = {
  /** False when the deployment has no object store configured at all. */
  available: boolean;
  enabled: boolean;
  canManage: boolean;
  /** No firewall means no key custody, so no backups: an unsecured dev box says so. */
  hasFirewall: boolean;
  firewallReachable: boolean;
  recovery: BackupRecoveryKeyView | null;
  /** The firewall's own backup key, as IT reported it. Shown so an owner can compare fingerprints. */
  firewall: { fingerprint: string; publicKey: string; seenAt: string } | null;
  schedule: { enabled: boolean; hourUtc: number };
  /** The last SCHEDULED run. A manual or pre-update backup does not count as the day's run. */
  lastRunAt: string | null;
  pending: BackupChangeView | null;
  /** The firewall's own backups, newest first. */
  firewallBackups: BackupView[];
  /** Whether this firewall can be put back from one of them, and why not when it cannot. */
  firewallRestore: FirewallRestoreView;
  /** What to tell the owner about `npx @controlclaw/recover`, which is the recommended path. */
  recoverCli: RecoverCliView;
  /** Which recovery key each box's disk is sealed to. Null with no key on record or no sealed box. */
  diskSeals: DiskSealsView | null;
};

/**
 * What the "Put the firewall back" button needs to decide whether to be there at all.
 *
 * `reason` is the sentence shown when it cannot: a refusal nobody can read is the same as a button
 * that silently does nothing. `fingerprint` is the CURRENT firewall's backup key — shown in the
 * dialog so an owner can compare it with the one the firewall prints on its serial console, which
 * is the one channel the control plane is not in the middle of.
 */
export type FirewallRestoreView = {
  can: boolean;
  reason: string | null;
  fingerprint: string | null;
  /** Backups this firewall did NOT take, so putting one back means something. Ids only. */
  restorableBackupIds: string[];
  /** A firewall restore already in flight, if there is one. */
  pending: BackupChangeView | null;
};

/** What an agent's Backups tab needs. */
export type AgentBackupsView = {
  available: boolean;
  enabled: boolean;
  canManage: boolean;
  /** Backups need the firewall's keys, so an unsecured box cannot have them. */
  secured: boolean;
  hasFirewall: boolean;
  firewallReachable: boolean;
  /** `role`: an agent (`openclaw`) or the organization's brain (`gbrain`), which has one archive. */
  vm: { id: string; name: string; displayName: string | null; status: string; role: string };
  recovery: BackupRecoveryKeyView | null;
  firewall: { fingerprint: string; publicKey: string } | null;
  /** The same card the settings page shows, because a backup that needs the key can be on either. */
  recoverCli: RecoverCliView;
  backups: BackupView[];
  pending: BackupChangeView | null;
  /** A backup is being taken right now. The button is off while one is. */
  running: BackupView | null;
};

/** One entry in the "Start from a backup" picker in the new-agent flow. */
export type BackupChoiceView = {
  backupId: string;
  vmId: string | null;
  vmName: string;
  startedAt: string;
  plainBytes: number;
  archives: AgentArchiveKind[];
  needsRecoveryKey: boolean;
};

export function formatBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i > 0 && v < 10 && !Number.isInteger(v) ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
