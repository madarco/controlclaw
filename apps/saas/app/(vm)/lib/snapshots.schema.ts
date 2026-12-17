import { z } from "zod";
import type { VmSnapshotConsistency, VmSnapshotReason, VmSnapshotStatus } from "@/lib/db/schema/vm-snapshot";

/**
 * Shapes shared by the snapshot RPC (server) and the admin UI (client). Nothing here may import
 * server-only code: the admin components pull the types straight from this file.
 */

export const SNAPSHOT_LABEL_MAX = 80;

export const createSnapshotSchema = z.object({
  vmId: z.string().min(1),
  /** Shown in the list and written as the image description. Optional: one is generated. */
  label: z.string().trim().max(SNAPSHOT_LABEL_MAX).optional(),
  /**
   * Power the box off before reading the disk and start it again afterwards. Off by default: a
   * running box is snapshotted live, which is crash-consistent.
   */
  stopFirst: z.boolean().optional(),
  /** The operator was told the agent's disk is not paired (`disk-pairing.ts`) and said to go on. */
  confirmUnpaired: z.boolean().optional(),
  /** With stop-first, when nothing could open the disk afterwards: the agent's name as typed. */
  confirmName: z.string().max(200).optional(),
});

export const listSnapshotsSchema = z.object({
  /** One box's snapshots. */
  vmId: z.string().min(1).optional(),
  /** One organization's, across its boxes. */
  organizationId: z.string().min(1).optional(),
  page: z.number().int().positive().optional(),
});

export const deleteSnapshotSchema = z.object({ id: z.string().min(1) });

/** "What is the provider holding for this box that we have no row for?" */
export const orphanSnapshotsSchema = z.object({ vmId: z.string().min(1) });

export const restoreSnapshotSchema = z.object({
  id: z.string().min(1),
  /**
   * The box's name, typed by the operator. A restore overwrites a customer's disk, so the server
   * compares this against `vm.name` and refuses anything else — the dialog's own check is only a
   * courtesy.
   */
  confirmName: z.string().min(1),
  /** The operator was told the snapshot was taken of an unpaired disk and said to go on. */
  confirmUnpaired: z.boolean().optional(),
});

export type SnapshotView = {
  id: string;
  organizationId: string;
  organizationName: string | null;
  vmId: string;
  vmName: string;
  vmKind: "agent" | "firewall";
  /** False once the box's row is gone (a `pre_delete` snapshot outlives it). */
  vmExists: boolean;
  provider: string;
  providerImageId: string | null;
  environment: string;
  status: VmSnapshotStatus;
  reason: VmSnapshotReason;
  consistency: VmSnapshotConsistency;
  label: string;
  sizeGb: number | null;
  /** What keeping this image costs for a month, from the provider's own price. */
  monthlyCost: number;
  currency: string;
  createdBy: string | null;
  createdByEmail: string | null;
  createdAt: string;
  readyAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
  error: string | null;
};

export type SnapshotListView = {
  rows: SnapshotView[];
  total: number;
  page: number;
  /** What every live image in this list costs per month, together. */
  monthlyCost: number;
  currency: string;
  /** Where the price came from, so nobody has to go looking. */
  priceNote: string;
  /** The retention rules in force, so the UI can state them rather than hard-code them. */
  capPerVm: number;
  ttlDays: number;
  /** `owner` may act; `admin` reads. */
  canWrite: boolean;
};

export const SNAPSHOT_PAGE_SIZE = 50;

/** Statuses whose image still exists at the provider, and therefore still costs money. */
export const LIVE_SNAPSHOT_STATUSES: VmSnapshotStatus[] = ["creating", "ready"];

export function reasonLabel(reason: VmSnapshotReason): string {
  switch (reason) {
    case "pre_update":
      return "Before an update";
    case "pre_delete":
      return "Before delete";
    default:
      return "Manual";
  }
}

export function consistencyLabel(consistency: VmSnapshotConsistency): string {
  return consistency === "stopped" ? "Box stopped first" : "Taken live";
}
