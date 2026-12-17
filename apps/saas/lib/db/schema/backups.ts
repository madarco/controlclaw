import { pgTable, text, timestamp, boolean, integer, bigint, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Encrypted backups (`docs/features/backups.md`).
 *
 * The control plane stores ciphertext and bookkeeping and nothing else. What is NOT in these tables
 * is the point of them: no data key, no private key, no plaintext, no file names. A `backup` row can
 * tell you that an agent was backed up, how big it was and where the object is; it cannot tell you
 * what is in it, and neither can anyone who takes the database.
 *
 * What is here, and why each part has to be:
 *   - `backup`          one row per backup, with the stream header and manifest hash of each of its
 *                       archives. The header is not a secret (it is a nonce); the hash is what lets a
 *                       box refuse a blob that is not what was recorded.
 *   - `backupKeyWrap`   the data key sealed once per recipient. Useless without a private half, which
 *                       lives on the firewall box or in the owner's head.
 *   - `orgBackupSettings`  whether backups are on, the recovery key's PUBLIC half and fingerprint,
 *                       and the schedule.
 */

/** `agent` = an OpenClaw box's content; `firewall` = the org firewall's own state. */
export type BackupKind = "agent" | "firewall";

/**
 * `pending` = the firewall has been asked; `running` = an archive is being sealed and uploaded;
 * `complete` = every archive is in the store and its row is written; `failed` = it is not, with a
 * reason; `expired` = retention has passed it and its objects are being deleted.
 */
export type BackupStatus = "pending" | "running" | "complete" | "failed" | "expired";

/** Why this backup exists. Shown in the list, because it changes how someone reads it. */
/** `pre_delete`: the organization's brain, backed up once more before it is deleted. */
export type BackupTrigger = "manual" | "scheduled" | "pre_update" | "pre_delete";

/**
 * One archive of a backup. `objectKey` is where the ciphertext is; `header` is the secretstream
 * header the box produced; `manifestHash` is what the archive must hash to when it is opened.
 */
export type BackupArchive = {
  kind: "workspace" | "state" | "firewall" | "gbrain";
  objectKey: string;
  /** base64, 24 bytes. A nonce, not a secret. */
  header: string;
  manifestHash: string;
  /** Size of the content before compression, and of the sealed blob in the store. */
  plainBytes: number;
  cipherBytes: number;
  entries: number;
  /** What the exclude list left out, so someone can see why their backup is smaller than their disk. */
  excludedBytes: number;
  /**
   * `firewall` archives only: the backup-key fingerprint of the firewall that took it. It is what
   * answers "is the firewall I have now the one that took this?", and the box id cannot — a
   * firewall rebuilt in place from the Firewall page keeps its row and gets new keys. Absent on
   * rows written before this existed, where the box id is the fallback.
   */
  firewallFingerprint?: string;
};

export const backup = pgTable(
  "backup",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * The box this backup is OF. Not cascade-deleted with it: someone who destroys an agent by
     * mistake still wants the backup, and the whole point is to be able to make a new agent from it.
     */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    /**
     * The same id, copied and never nulled. `vmId` is the live FK and goes to null when the agent is
     * destroyed, which is exactly when a backup matters most — and both the retention grid and the
     * "start from a backup" picker group by agent. Falling back to the display name there was wrong:
     * display names are not unique, so two destroyed agents that happened to share one would share a
     * retention grid and expire each other's backups.
     */
    sourceVmId: text("source_vm_id"),
    /** Kept when the `vm` row goes, so the list can still say which agent a backup came from. */
    vmName: text("vm_name").notNull(),
    kind: text("kind").$type<BackupKind>().notNull().default("agent"),
    status: text("status").$type<BackupStatus>().notNull().default("pending"),
    trigger: text("trigger").$type<BackupTrigger>().notNull().default("manual"),
    archives: jsonb("archives").$type<BackupArchive[]>().notNull().default([]),
    /** Totals across the archives, so the list does not have to add them up in SQL. */
    plainBytes: bigint("plain_bytes", { mode: "number" }).notNull().default(0),
    cipherBytes: bigint("cipher_bytes", { mode: "number" }).notNull().default(0),
    /** The command that asked the firewall for it, for the same reason a channel change keeps one. */
    commandId: text("command_id"),
    error: text("error"),
    /** When retention will delete it. Null while it is still in the grid. */
    expiresAt: timestamp("expires_at"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    // The agent's Backups tab, newest first.
    index("backup_vm_started_idx").on(t.vmId, t.startedAt),
    // The retention sweep and the org's list.
    index("backup_org_status_idx").on(t.organizationId, t.status, t.startedAt),
    // The sweep's second pass: rows whose grace has run out, across every organisation.
    index("backup_expires_idx").on(t.expiresAt),
  ],
);

/** Which private half can open a backup. */
export type BackupRecipientKind = "firewall" | "recovery";

/**
 * The data key, sealed once per recipient (`crypto_box_seal`). Adding a recipient is a row here and
 * nothing else — the archive is never rewritten. After a firewall rebuild the owner's browser writes
 * a new `firewall` row for the new key, having unsealed the `recovery` one locally.
 */
export const backupKeyWrap = pgTable(
  "backup_key_wrap",
  {
    id: text("id").primaryKey(),
    backupId: text("backup_id")
      .notNull()
      .references(() => backup.id, { onDelete: "cascade" }),
    recipient: text("recipient").$type<BackupRecipientKind>().notNull(),
    /** Which public key this was sealed to, so a stale wrap can be told from a current one. */
    fingerprint: text("fingerprint").notNull(),
    /** base64 sealed box over the 32-byte data key. Opaque and useless here. */
    wrapped: text("wrapped").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    // One wrap per recipient FINGERPRINT: a rebuilt firewall adds a row rather than replacing one,
    // so a box that was not rebuilt after all can still use the original.
    uniqueIndex("backup_key_wrap_unique").on(t.backupId, t.recipient, t.fingerprint),
    index("backup_key_wrap_backup_idx").on(t.backupId),
  ],
);

/** A recovery key the organization replaced. Public halves and names only. */
export type PastRecoveryKey = {
  publicKey: string;
  fingerprint: string | null;
  /** `recoveryKeyTag` of `publicKey`: what a box sealed to this key names in its blob. */
  tag: string;
  setAt: string | null;
  replacedAt: string;
};

/** A box's state in the firewall's re-seal loop (`rust/bins/mitm-agent/src/core/disk_reseal.rs`). */
export type DiskResealState = "done" | "off" | "locked" | "update" | "failed" | "none";

export type DiskResealReport = {
  /** False when the firewall's key was taken without a code, so it moves no disk to it. */
  confirmed: boolean;
  target: string | null;
  fingerprint: string | null;
  /** `moved`: the firewall's loop wrote a new seal on the box, which was on another key before. */
  self: { state: DiskResealState; message?: string; moved?: boolean } | null;
  /** `dropped`: the firewall stopped waiting for this agent; it is not sealed. */
  agents: Array<{ vmId: string; state: DiskResealState; message?: string; moved?: boolean; dropped?: "deleted" | "silent" | "refused"; at: number }>;
  seenAt: string;
};

/**
 * The organization's backup settings. One row per org, created when backups are turned on.
 *
 * `recoveryPublicKey` is the half that may be stored. The secret half was shown once in the owner's
 * browser and sent nowhere — which is why `recoveryFingerprint` is the only handle anyone here has on
 * it, and why the console has to say, plainly, that a lost recovery key cannot be recovered by us.
 */
export const orgBackupSettings = pgTable("org_backup_settings", {
  organizationId: text("organization_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** base64 X25519 public key. Null until the firewall has confirmed one. */
  recoveryPublicKey: text("recovery_public_key"),
  /**
   * base64 Ed25519 public key, derived in the browser from the same recovery secret
   * (`@controlclaw/backup-envelope`'s `recovery-identity.ts`). It is what a firewall checks
   * `npx @controlclaw/recover`'s signatures against, so it has to be relayed to the box — and
   * re-relayed to a rebuilt one, which is the only thing in this feature the control plane could
   * lie about. As public as the other half; keeping it is not a new risk, and the owner's check is
   * the fingerprint the box prints on its serial console.
   *
   * Null on a recovery key made before the offline path existed. It is backfilled the next time
   * that key is pasted into the console, because both halves come from the one secret.
   */
  recoverySigningPublicKey: text("recovery_signing_public_key"),
  recoveryFingerprint: text("recovery_fingerprint"),
  /** `recoveryKeyFingerprint` over BOTH halves: the string the firewall prints and the CLI prints. */
  recoveryControlFingerprint: text("recovery_control_fingerprint"),
  /** True while the first one was accepted without a code (nobody was approved on any channel yet). */
  recoveryTofu: boolean("recovery_tofu").notNull().default(false),
  /**
   * True when the key was saved before the organization had a firewall: at sign-up, or in the
   * create-agent dialog, because an encrypted box cannot be built without it. No firewall has
   * confirmed it yet, so the first firewall's heartbeat must not read "the box holds no key" as
   * "the box was rebuilt" and stop showing it. That firewall is sent the key
   * (`backup.recovery.rebind`); this goes back to false once a firewall reports holding a key.
   */
  recoveryAwaitingFirewall: boolean("recovery_awaiting_firewall").notNull().default(false),
  recoverySetAt: timestamp("recovery_set_at"),
  /**
   * The recovery keys this organization had before the current one, oldest first: public halves
   * only. A box's sealed disk passphrase names its key by a short tag (`recoveryKeyTag`), which the
   * owner has never seen; this is how the console says "the key you replaced on 3 October" for a
   * box still sealed to one of them (docs/plans/recovery-key-reseal.md).
   */
  recoveryKeyHistory: jsonb("recovery_key_history").$type<PastRecoveryKey[]>().notNull().default([]),
  /**
   * What the firewall last said about moving the boxes' disk seals to its recovery key
   * (`disk_reseal` on its heartbeat). Shown, never acted on: which key a box is sealed to is read
   * off the box's own blob.
   */
  diskReseal: jsonb("disk_reseal").$type<DiskResealReport>(),
  /** Hour of the day (UTC) the daily backup runs. Spread per org so the sweep is not one spike. */
  scheduleHourUtc: integer("schedule_hour_utc").notNull().default(3),
  /** Off means only manual and pre-update backups. */
  scheduleEnabled: boolean("schedule_enabled").notNull().default(true),
  /** What the firewall last said its own backup key is, mirrored from the heartbeat. */
  firewallPublicKey: text("firewall_public_key"),
  firewallFingerprint: text("firewall_fingerprint"),
  firewallKeySeenAt: timestamp("firewall_key_seen_at"),
  /**
   * The self-signed certificate the firewall serves its `/recovery/*` routes with, as IT reported
   * it. Shown in the console's CLI card so the command can be copied with `--fingerprint` already
   * filled in — and shown next to the instruction to check it against the box's serial console,
   * because a fingerprint this row served is only as trustworthy as this row is.
   */
  recoveryCertFingerprint: text("recovery_cert_fingerprint"),
  lastRunAt: timestamp("last_run_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

/**
 * One restore or recovery-key change, and the code round trip behind it. The same shape as
 * `agent_update_change` and `llm_change`, for the same reason: the console proposes, the firewall
 * answers on its heartbeat, and a code step may come in between.
 */
/**
 * `restore` = an agent's files or settings; `recovery_key` = the org's recovery key;
 * `firewall_restore` = the firewall putting ITSELF back from its own backup, which is the one
 * change here whose target box is the firewall rather than an agent.
 */
export type BackupChangeKind = "restore" | "recovery_key" | "firewall_restore";
export type BackupChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const backupChange = pgTable(
  "backup_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").$type<BackupChangeKind>().notNull(),
    /**
     * The box being restored onto: an agent, or — for `firewall_restore` — the firewall itself.
     * Null for a recovery-key change, which is org-wide.
     */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    backupId: text("backup_id").references(() => backup.id, { onDelete: "set null" }),
    /** Which archive of it. Null for a recovery-key change. */
    archiveKind: text("archive_kind").$type<"workspace" | "state" | "gbrain">(),
    /**
     * A recovery-key change: the PUBLIC half being proposed. Kept here rather than read back off the
     * command, because the two commands of one change carry different payloads — `propose` names the
     * key, `confirm` carries only the code — so the applied result of a confirmed change has nowhere
     * else to learn it from. Null for a restore.
     */
    recoveryPublicKey: text("recovery_public_key"),
    /**
     * A `firewall_restore`: the backup-key fingerprint the firewall reported when the restore was
     * proposed — the key about to be REPLACED. It is how a beat tells that the swap landed: the box
     * restarts into its old identity, so a fingerprint that is no longer this one is the outcome
     * arriving, whether or not the box's own report survived the restart. Also what the owner's
     * email names. Null for every other kind.
     */
    firewallFingerprint: text("firewall_fingerprint"),
    /** The firewall's own one-line summary — also what the code message said. */
    summary: text("summary").notNull(),
    status: text("status").$type<BackupChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    expiresAt: timestamp("expires_at"),
    commandId: text("command_id"),
    error: text("error"),
    /** A restore does the work after the code is accepted; this is how far it got. */
    finishedAt: timestamp("finished_at"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("backup_change_org_status_idx").on(t.organizationId, t.status), index("backup_change_vm_idx").on(t.vmId, t.createdAt)],
);

export const backupRelations = relations(backup, ({ many, one }) => ({
  wraps: many(backupKeyWrap),
  vm: one(vm, { fields: [backup.vmId], references: [vm.id] }),
}));

export const backupKeyWrapRelations = relations(backupKeyWrap, ({ one }) => ({
  backup: one(backup, { fields: [backupKeyWrap.backupId], references: [backup.id] }),
}));
