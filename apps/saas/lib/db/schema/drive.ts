import { pgTable, text, integer, bigint, boolean, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth";
import { vm } from "./vm";

/**
 * Google Drive folders in the agent's workspace (docs/plans/drive-folders.md): the organization's
 * Google identity, the folders it chose, and which agent mounts which.
 *
 * Like the integrations tables, **the control plane holds no credential and no hint of one**. A
 * service-account key passes through once, encrypted inside the firewall command that carries it
 * (`firewall_command.payload_ciphertext`, wiped when the firewall picks it up), and then lives only
 * in the firewall's own encrypted store. What is kept here is what the console shows: which Google
 * identity is connected, which folders were chosen, who mounts them, and the history of confirmed
 * changes.
 *
 * The access token the agent's rclone actually spends is never here either. The firewall mints it
 * and the proxy swaps it in; this side never sees one.
 */

/**
 * How the firewall gets an access token. Two are offered (T-78):
 *
 * - `service_account` — a key in the customer's own Google Cloud project, with the chosen folders
 *   shared to its address, so the identity's reach *is* the folder list rather than the whole Drive
 *   of whoever consented (plan §2.2, §13.3). Its limit is that it owns no storage, so it cannot
 *   write to an ordinary My Drive folder at all.
 * - `google_account` — the organisation's own Google account, which the firewall already holds for
 *   the Google integration. It owns storage, so read-write on a personal Gmail works; what it costs
 *   is reach, because the token is that account's whole Drive scope.
 *
 * `oauth` (the customer's own OAuth app, a third consent) stays in the type because the firewall
 * implements it (`OAuthTokenSource`). Nothing writes it: borrowing the Google account answers the
 * case it was kept for, with one consent instead of two.
 *
 * `text`, not an enum, which is why adding `google_account` needed no migration.
 */
export type DriveAccountKind = "service_account" | "oauth" | "google_account";

/** `pending` = handed to the firewall, not confirmed yet; `active` = the firewall holds a token. */
export type DriveAccountState = "pending" | "active" | "failed" | "removed";

export const driveAccount = pgTable(
  "drive_account",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    kind: text("kind").$type<DriveAccountKind>().notNull(),
    /**
     * The Google address the credential belongs to, as the firewall read it back: a service
     * account's `client_email`, or the Google account's own address from its `id_token`. Not typed
     * by the person, so two connections are never a guess.
     */
    accountLabel: text("account_label"),
    /**
     * The Google OAuth scope the identity was granted. Widening it means reconnecting, so the
     * console can tell someone a read-write folder needs a new connection before they try.
     */
    scope: text("scope").notNull(),
    state: text("state").$type<DriveAccountState>().notNull().default("pending"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("drive_account_org_idx").on(t.organizationId)],
);

export type DriveFolderMode = "ro" | "rw";

export const driveFolder = pgTable(
  "drive_folder",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => driveAccount.id, { onDelete: "cascade" }),
    /** The Drive folder id, extracted from the URL the person pasted. */
    folderId: text("folder_id").notNull(),
    /** The directory name under `/home/controlclaw/drive/` on every agent that mounts it. */
    name: text("name").notNull(),
    mode: text("mode").$type<DriveFolderMode>().notNull().default("ro"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    // The name is a directory name, so two folders in one organization may not share one. Checked
    // here, again on the firewall and again by cc-drive-apply: this is the first of the three.
    uniqueIndex("drive_folder_org_name").on(t.organizationId, t.name),
    uniqueIndex("drive_folder_org_folder").on(t.organizationId, t.folderId),
    index("drive_folder_org_idx").on(t.organizationId),
  ],
);

export const driveAssignment = pgTable(
  "drive_assignment",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    folderId: text("folder_id")
      .notNull()
      .references(() => driveFolder.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("drive_assignment_folder_vm").on(t.folderId, t.vmId),
    index("drive_assignment_org_idx").on(t.organizationId),
    index("drive_assignment_vm_idx").on(t.vmId),
  ],
);

/**
 * The last health an agent box reported for one mount, from `GET /drive/status`. A cache of what
 * the box said, not a source of truth: the box is, and this row is what the console draws when it
 * has not asked it in the last few seconds.
 */
export const driveMountState = pgTable(
  "drive_mount_state",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    folderId: text("folder_id")
      .notNull()
      .references(() => driveFolder.id, { onDelete: "cascade" }),
    vmId: text("vm_id")
      .notNull()
      .references(() => vm.id, { onDelete: "cascade" }),
    mounted: boolean("mounted").notNull().default(false),
    /** The systemd unit's own word: active, activating, failed, inactive. */
    active: text("active"),
    /** A VFS cache can outgrow an int; a 2 GB cap in bytes already needs more than one. */
    cacheBytes: bigint("cache_bytes", { mode: "number" }),
    queuedUploads: integer("queued_uploads"),
    /**
     * Of those queued, how many have already been refused at least once. rclone retries a rejected
     * upload for ever without marking it errored, so without this a folder the identity cannot
     * write to reads as permanently "busy" rather than as broken.
     */
    failingUploads: integer("failing_uploads"),
    erroredFiles: integer("errored_files"),
    outOfSpace: boolean("out_of_space"),
    lastError: text("last_error"),
    reportedAt: timestamp("reported_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("drive_mount_state_folder_vm").on(t.folderId, t.vmId),
    index("drive_mount_state_org_idx").on(t.organizationId),
  ],
);

export type DriveChangeKind = "connect" | "replace" | "forget" | "add_folder" | "edit_folder" | "remove_folder" | "assign" | "unassign";
/** `queued` = waiting for the firewall; `awaiting_code` = it sent a confirmation code. */
export type DriveChangeStatus = "queued" | "awaiting_code" | "applied" | "failed" | "expired" | "cancelled";

export const driveChange = pgTable(
  "drive_change",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Set for agent-level changes (assign, unassign). */
    vmId: text("vm_id").references(() => vm.id, { onDelete: "set null" }),
    folderRowId: text("folder_row_id").references(() => driveFolder.id, { onDelete: "set null" }),
    accountId: text("account_id").references(() => driveAccount.id, { onDelete: "set null" }),
    kind: text("kind").$type<DriveChangeKind>().notNull(),
    /**
     * For connect and replace: the scope this change is asking for. Held here rather than written
     * onto the account at propose time, so a refused reconnect does not leave the console believing
     * the grant changed.
     */
    scope: text("scope"),
    /**
     * For `edit_folder`: what the folder was called and how it was mounted before. The new values
     * are written optimistically, so a refusal needs something to put back — and a folder left
     * saying `rw` while it is mounted read-only fails every write on the box.
     */
    previousName: text("previous_name"),
    previousMode: text("previous_mode").$type<DriveFolderMode>(),
    /** The firewall's own one-line summary — the same words the code message carries. */
    summary: text("summary").notNull(),
    status: text("status").$type<DriveChangeStatus>().notNull().default("queued"),
    tofu: boolean("tofu").notNull().default(false),
    sentVia: text("sent_via"),
    attemptsLeft: integer("attempts_left"),
    /** When the confirmation code runs out, as the firewall reported it. */
    expiresAt: timestamp("expires_at"),
    error: text("error"),
    /** The firewall command carrying this proposal, for telling a stale one from a slow one. */
    commandId: text("command_id"),
    requestedByUserId: text("requested_by_user_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index("drive_change_org_idx").on(t.organizationId, t.createdAt)],
);
