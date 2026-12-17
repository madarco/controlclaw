import { pgTable, text, timestamp, integer, numeric, pgEnum, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organization } from "./auth";
import { vmProviderEnum } from "./vm";

/**
 * Whole-server snapshots of agent and firewall boxes, taken by operators from the admin panel
 * (`apps/saas/docs/features/vm-snapshots.md`). Internal: customers never see these rows.
 *
 * These images are NOT the sealed customer backup. The boxes' disks are not LUKS-encrypted yet,
 * so a snapshot is a plaintext copy of a customer's disk sitting in our Hetzner project. It is
 * disaster recovery for the people who run ControlClaw — see `docs/security-design.md`.
 */
export const vmSnapshotStatusEnum = pgEnum("vm_snapshot_status", [
  // The provider is still copying the disk. An Inngest function polls it to one of the below.
  "creating",
  "ready",
  "failed",
  // Deleted at the provider on purpose (an operator, the per-vm cap, or the expiry sweep).
  "deleted",
  // Past `expiresAt` and deleted by the daily sweep. Kept apart from `deleted` so an operator can
  // see whether a missing image was thrown away by a person or by retention.
  "expired",
]);

/** Why the snapshot was taken. The two `pre_*` reasons come from the hooks, which are off by default. */
export const vmSnapshotReasonEnum = pgEnum("vm_snapshot_reason", ["manual", "pre_update", "pre_delete"]);

/**
 * How the disk was read. `live` is crash-consistent: the box kept running and the image is the disk
 * as it happened to be, like pulling the power. `stopped` powered the box off first and started it
 * again afterwards.
 */
export const vmSnapshotConsistencyEnum = pgEnum("vm_snapshot_consistency", ["live", "stopped"]);

export const vmSnapshot = pgTable(
  "vm_snapshot",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * No foreign key on purpose: a `pre_delete` snapshot has to outlive the `vm` row it was taken
     * from — that is the whole point of it. `vmName`, `vmKind` and `providerServerId` below are
     * denormalised for the same reason, so the admin panel can still name a snapshot whose box is
     * gone. Every list and delete is still scoped by these ids, never by image name.
     */
    vmId: text("vm_id").notNull(),
    vmName: text("vm_name").notNull(),
    /** `agent` = an OpenClaw box (`vm.role = 'openclaw'`), `firewall` = the org's mitm box. */
    vmKind: text("vm_kind").$type<"agent" | "firewall">().notNull(),
    provider: vmProviderEnum("provider").notNull(),
    /** The provider's own id for the image: a Hetzner image id, later an EBS snapshot / AMI id. */
    providerImageId: text("provider_image_id"),
    /** The provider's async action, while one is outstanding (Hetzner action id). */
    providerActionId: text("provider_action_id"),
    /** The server the image was taken from, so a restore or a deferred teardown can still find it. */
    providerServerId: integer("provider_server_id"),
    /**
     * Several control planes can share one Hetzner project, so the environment is part of every scope
     * check: one control plane must never list or delete another's image.
     */
    environment: text("environment").notNull(),
    status: vmSnapshotStatusEnum("status").notNull().default("creating"),
    reason: vmSnapshotReasonEnum("reason").notNull().default("manual"),
    consistency: vmSnapshotConsistencyEnum("consistency").notNull().default("live"),
    /**
     * How many partner boxes the disk was bound to when the image was taken, as the box last said
     * (`vm.diskPartners`). 0: the image holds a disk no other box can open, and a box restored from
     * it comes back locked (`app/(vm)/lib/disk-pairing.ts`). Null: not known, or a plain disk.
     */
    diskPartners: integer("disk_partners"),
    /**
     * Did *we* power this box off to read its disk, and so owe it a start afterwards? Not the same
     * question as `consistency`: a box the customer had already paused gives a quiescent image with
     * no power cycle at all, and must not be woken up when the snapshot finishes.
     */
    restartAfter: boolean("restart_after").notNull().default(false),
    /** The human label, also written as the image's description at the provider. */
    label: text("label").notNull(),
    /**
     * Billable image size in GB, as the provider reports it once the copy finishes. `numeric`
     * because Hetzner reports fractions (2.3 GB), and the monthly cost is size x price.
     */
    sizeGb: numeric("size_gb", { precision: 12, scale: 3 }),
    /** The system user who asked for it; null when a hook took it without anyone clicking. */
    createdBy: text("created_by"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    /** When the image became usable. */
    readyAt: timestamp("ready_at"),
    /** When retention may delete it. */
    expiresAt: timestamp("expires_at"),
    /** When it actually went away at the provider. */
    deletedAt: timestamp("deleted_at"),
    error: text("error"),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [
    // "this box's snapshots, newest first" — the card, the cap and the restore guard.
    index("vm_snapshot_vm_idx").on(t.vmId, t.status, t.createdAt),
    // "this org's snapshots" and the admin list.
    index("vm_snapshot_org_idx").on(t.organizationId, t.createdAt),
    // The daily expiry sweep.
    index("vm_snapshot_expiry_idx").on(t.status, t.expiresAt),
    // One snapshot of a box at a time. The check in `boxBusyReason` reads before it inserts, so two
    // requests arriving together both saw nothing in flight and both asked the provider — the second
    // then got a `locked` error and left a failed row behind. This is the gate that actually holds.
    uniqueIndex("vm_snapshot_one_creating_per_vm")
      .on(t.vmId)
      .where(sql`${t.status} = 'creating'`),
  ],
);

export type VmSnapshotRow = typeof vmSnapshot.$inferSelect;
export type VmSnapshotStatus = VmSnapshotRow["status"];
export type VmSnapshotReason = VmSnapshotRow["reason"];
export type VmSnapshotConsistency = VmSnapshotRow["consistency"];
