/**
 * The provider-neutral half of whole-server snapshots: the interface an implementation has to
 * satisfy, the labels that scope every list and delete, the cost arithmetic, and the retention
 * rules. No provider SDK and no database access, so it is unit-testable on its own.
 *
 * Today there is one implementation, `snapshot-provider.hetzner.ts`. The shapes here are the ones
 * an AWS implementation would also fit: a snapshot is "an opaque image id plus a size", taking one
 * is asynchronous and has to be polled, and restoring one replaces a running server's disk
 * (Hetzner: rebuild from image; AWS: a new root volume from an EBS snapshot, or launch from an AMI).
 * Callers only ever see `SnapshotProvider`.
 */

/** What kind of box an image was taken from. `vm.role` maps `openclaw` -> agent, `mitm` -> firewall. */
export type SnapshotVmKind = "agent" | "firewall";

/**
 * The box a snapshot belongs to, as the control plane knows it. Everything the providers need comes
 * from our own database — never from the provider's own naming — because several control planes can
 * share one Hetzner project and an image's name is not ours to trust.
 */
export type SnapshotVm = {
  id: string;
  name: string;
  organizationId: string;
  kind: SnapshotVmKind;
  /** Hetzner server id today; whatever identifies the instance on another provider. */
  providerServerId: number;
};

/** A snapshot we already hold, addressed the way a provider call needs it. */
export type SnapshotRef = {
  providerImageId: string;
  /**
   * The scope the provider re-checks before it deletes or restores. Passing the bare id would let a
   * dev control plane delete a production image by typo; with the scope attached, an implementation
   * can refuse anything whose labels do not match.
   */
  organizationId: string;
  vmId: string;
  environment: string;
};

/** A snapshot as the provider currently sees it. */
export type SnapshotState = {
  providerImageId: string;
  /** `creating` while the disk is still being copied. */
  status: "creating" | "ready" | "failed";
  /** Billable size in GB, once the provider knows it. */
  sizeGb: number | null;
  createdAt: string | null;
  labels: Record<string, string>;
};

export type CreateSnapshotResult = {
  providerImageId: string;
  /** The async action to poll, when the provider hands one back. */
  providerActionId: string | null;
  status: SnapshotState["status"];
};

export type SnapshotCost = {
  sizeGb: number;
  /** Cost of keeping this one image for a month. */
  monthlyCost: number;
  currency: "EUR" | "USD";
  /** Price per GB per month, so the UI can show where the number came from. */
  pricePerGbMonth: number;
  /** Human note naming the price and when it was last checked. */
  note: string;
};

export interface SnapshotProvider {
  readonly id: "hetzner" | "aws";

  /**
   * Start a whole-server image of `vm`. Asynchronous everywhere: the returned status is almost
   * always `creating` and the caller polls `getSnapshot`.
   */
  createSnapshot(vm: SnapshotVm, opts: { label: string; labels: Record<string, string> }): Promise<CreateSnapshotResult>;

  /**
   * Every image this control plane manages for one box, or for one organization when `vmId` is
   * left out. Always scoped by the ids given — an implementation must never list every image in
   * the account.
   */
  listSnapshots(scope: { organizationId: string; vmId?: string; environment: string }): Promise<SnapshotState[]>;

  getSnapshot(ref: SnapshotRef): Promise<SnapshotState | "missing">;

  /** Delete the image. Refuses when the image's labels do not match `ref`'s scope. */
  deleteSnapshot(ref: SnapshotRef): Promise<void>;

  /**
   * Replace the box's disk with the image, in place, keeping the same server (and so the same
   * public IP, hostname and on-disk identity keys). Destructive.
   */
  restoreInPlace(vm: SnapshotVm, ref: SnapshotRef): Promise<{ providerActionId: string | null }>;

  /** True while the provider has another action running on the box, so no snapshot or restore may start. */
  serverBusy(vm: SnapshotVm): Promise<{ busy: boolean; reason: string | null }>;

  /** Power the box off / on around a `stopped`-consistency snapshot. */
  stopServer(vm: SnapshotVm): Promise<void>;
  startServer(vm: SnapshotVm): Promise<void>;

  describeCost(snapshot: { sizeGb: number | null }): SnapshotCost;
}

// ---------------------------------------------------------------------------
// Labels — how a snapshot is recognised as ours, and as *this* environment's
// ---------------------------------------------------------------------------

/** Every image this feature creates carries this, so nothing else in the project is ever touched. */
export const MANAGED_BY_LABEL = "managed-by";
export const MANAGED_BY_VALUE = "controlclaw";

export const ORG_LABEL = "cc-org";
export const VM_LABEL = "cc-vm";
export const VM_KIND_LABEL = "cc-vm-kind";
export const ENV_LABEL = "cc-env";

/**
 * The deployment this control plane is. Several control planes can share one Hetzner project (agent
 * names collide there too), so without this one could list — and its retention sweep could delete —
 * another's images. `VM_SNAPSHOT_ENVIRONMENT` overrides it for a named test environment.
 */
export function snapshotEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.VM_SNAPSHOT_ENVIRONMENT?.trim();
  if (explicit) return sanitizeLabelValue(explicit);
  if (env.VERCEL_ENV) return sanitizeLabelValue(env.VERCEL_ENV);
  return env.NODE_ENV === "production" ? "production" : "development";
}

/**
 * The two automatic snapshots: one before a box updates itself in place, one before a box is
 * deleted. Both are off unless an operator turns them on, because both cost money on every customer
 * action and neither is something a customer asked for. See `snapshot-hooks.ts` for what they do.
 *
 * `VM_SNAPSHOT_HOOKS`:
 *
 * | value                 | what it turns on          |
 * | --------------------- | ------------------------- |
 * | unset, `false`, `off` | nothing (the default)     |
 * | `pre_update`          | before an in-place update |
 * | `pre_delete`          | before a box is deleted   |
 * | `all`, `true`         | both                      |
 */
export type SnapshotHook = "pre_update" | "pre_delete";

export function snapshotHookEnabled(hook: SnapshotHook, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.VM_SNAPSHOT_HOOKS ?? "").trim().toLowerCase();
  if (!raw || raw === "false" || raw === "off" || raw === "0") return false;
  if (raw === "all" || raw === "true" || raw === "1") return true;
  return raw
    .split(/[,\s]+/)
    .filter(Boolean)
    .includes(hook);
}

/**
 * Hetzner label keys and values allow `[A-Za-z0-9]([-_.A-Za-z0-9]*[A-Za-z0-9])?`, 63 characters.
 * Our ids already fit; a hand-set environment name might not, so it is squeezed into shape rather
 * than rejected at snapshot time.
 */
export function sanitizeLabelValue(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 63);
  return cleaned.replace(/[^A-Za-z0-9]+$/, "") || "unknown";
}

/** The labels written onto a new image. */
export function snapshotLabels(vm: SnapshotVm, environment: string): Record<string, string> {
  return {
    [MANAGED_BY_LABEL]: MANAGED_BY_VALUE,
    [ORG_LABEL]: sanitizeLabelValue(vm.organizationId),
    [VM_LABEL]: sanitizeLabelValue(vm.id),
    [VM_KIND_LABEL]: vm.kind,
    [ENV_LABEL]: sanitizeLabelValue(environment),
  };
}

/**
 * The selector a list is scoped by. Always carries `managed-by`, the organization and the
 * environment; the box too when one is named. A selector that would match everything is a bug, so
 * this function cannot produce one.
 */
export function snapshotLabelSelector(scope: { organizationId: string; vmId?: string; environment: string }): string {
  const parts = [
    `${MANAGED_BY_LABEL}==${MANAGED_BY_VALUE}`,
    `${ORG_LABEL}==${sanitizeLabelValue(scope.organizationId)}`,
    `${ENV_LABEL}==${sanitizeLabelValue(scope.environment)}`,
  ];
  if (scope.vmId) parts.push(`${VM_LABEL}==${sanitizeLabelValue(scope.vmId)}`);
  return parts.join(",");
}

/**
 * Does an image's own labels agree with the scope we mean to act on? The guard in front of every
 * delete and restore: an id that came from somewhere other than our database, or a row written by
 * another environment, fails here instead of destroying something.
 */
export function labelsMatchScope(
  labels: Record<string, string>,
  scope: { organizationId: string; vmId: string; environment: string },
): boolean {
  return (
    labels[MANAGED_BY_LABEL] === MANAGED_BY_VALUE &&
    labels[ORG_LABEL] === sanitizeLabelValue(scope.organizationId) &&
    labels[VM_LABEL] === sanitizeLabelValue(scope.vmId) &&
    labels[ENV_LABEL] === sanitizeLabelValue(scope.environment)
  );
}

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

/**
 * Hetzner bills snapshots per GB of image size per month, pro rata by the hour, excluding VAT.
 * Checked against https://www.hetzner.com/cloud (the "Snapshots" line) on 2026-09-21: EUR 0.0119
 * per GB per month. Snapshots are billed whether the server they came from still exists or not,
 * which is exactly why the expiry sweep exists.
 *
 * One constant, one date: if the price moves, change it here and move the date.
 */
export const HETZNER_SNAPSHOT_EUR_PER_GB_MONTH = 0.0119;
export const HETZNER_SNAPSHOT_PRICE_CHECKED = "2026-09-21";

/** Pure cost arithmetic, rounded to the cent a bill is actually expressed in. */
export function estimateMonthlyCost(sizeGb: number | null, pricePerGbMonth: number): number {
  if (!sizeGb || sizeGb <= 0) return 0;
  return Math.round(sizeGb * pricePerGbMonth * 100) / 100;
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

/**
 * How many snapshots one box keeps. The oldest beyond this go as soon as a newer one is usable —
 * never before, so a failed snapshot cannot cost you the last good one.
 */
export const SNAPSHOT_CAP_PER_VM = 3;

/** How long a snapshot lives before the daily sweep deletes it. */
export const SNAPSHOT_TTL_DAYS = 14;

export function snapshotExpiry(createdAt: Date, ttlDays: number = SNAPSHOT_TTL_DAYS): Date {
  return new Date(createdAt.getTime() + ttlDays * 24 * 60 * 60 * 1000);
}

/**
 * Which of one box's snapshots the cap says to drop. Input is newest-first; only usable snapshots
 * count towards the cap, and the ones handed back are always the oldest.
 *
 * Pure so the rule can be read and tested without a provider or a database:
 * - a box at or under the cap loses nothing;
 * - `creating` and already-gone rows never count and are never returned, so a snapshot in flight
 *   cannot push out the newest good one before it is usable.
 */
export function snapshotsOverCap<T extends { id: string; status: string; createdAt: Date }>(
  snapshots: T[],
  cap: number = SNAPSHOT_CAP_PER_VM,
): T[] {
  const keepable = snapshots
    .filter((s) => s.status === "ready")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return keepable.slice(Math.max(0, cap));
}
