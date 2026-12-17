import { NOT_FOR_ADOPTED } from "@/app/(vm)/lib/adopted";
import "server-only";
import { clearStopReason, reasonOf } from "./stop-reason.server";
import { askUnpaired, pairingOf, recoverableDisk, unpairedRestoreWarning, unpairedSnapshotWarning } from "./disk-pairing";
import { askPairing, recoveryKeyOf } from "./disk-pairing.server";
import { pairingOpts } from "./disk-encryption";
import { ORPCError } from "@orpc/server";
import { and, count, desc, eq, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { organization, user } from "@/lib/db/schema/auth";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { vm } from "@/lib/db/schema/vm";
import {
  vmSnapshot,
  type VmSnapshotConsistency,
  type VmSnapshotReason,
  type VmSnapshotRow,
} from "@/lib/db/schema/vm-snapshot";
import { emit } from "@/lib/events";
import type { SystemRole } from "@/lib/system-role";
import { recordAdminAction } from "@/lib/admin/admin-action.server";
import { vmSnapshotRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import {
  SNAPSHOT_CAP_PER_VM,
  SNAPSHOT_TTL_DAYS,
  snapshotEnvironment,
  snapshotExpiry,
  snapshotLabels,
  snapshotsOverCap,
  type SnapshotProvider,
  type SnapshotRef,
  type SnapshotVm,
} from "./snapshot-provider";
import { hetznerSnapshotProvider } from "./snapshot-provider.hetzner";
import {
  LIVE_SNAPSHOT_STATUSES,
  SNAPSHOT_PAGE_SIZE,
  type SnapshotListView,
  type SnapshotView,
} from "./snapshots.schema";

/**
 * Whole-server snapshots, control-plane side (`apps/saas/docs/features/vm-snapshots.md`).
 *
 * This is the only file that knows both the database and a provider. The rules it enforces:
 *
 * - **Every list and delete is scoped by ids from this database.** Several control planes can share
 *   one Hetzner project, so a snapshot is found through `organizationId` + `vmId` + environment labels,
 *   never by image name and never by listing the account.
 * - **Nothing waits on a provider action in a request.** Taking a snapshot and restoring one both
 *   return as soon as the provider accepts the action; `lib/inngest/snapshot.ts` follows it.
 * - **Writes are system `owner`.** `admin` reads. Checked here as well as in the RPC layer, because
 *   the hooks and the Inngest functions come in through this file too.
 */

export type SnapshotActor = { userId: string; role: SystemRole };

function assertOwner(actor: SnapshotActor, what: string): void {
  if (actor.role !== "owner") {
    throw new ORPCError("FORBIDDEN", { message: `Only a system owner can ${what}.` });
  }
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

const PROVIDERS: Partial<Record<string, SnapshotProvider>> = { hetzner: hetznerSnapshotProvider };

/** Test seam: the e2e script and the unit tests run this orchestration against a fake provider. */
let providerOverride: SnapshotProvider | null = null;
export function setSnapshotProvider(provider: SnapshotProvider | null): void {
  providerOverride = provider;
}

/**
 * Who follows a snapshot to completion. Inngest in production; the second test seam, so the DB-backed
 * e2e can drive the polling itself instead of needing an Inngest dev server.
 */
export type SnapshotWatcher = (name: "vm/snapshot.requested" | "vm/snapshot.pre-delete", data: Record<string, unknown>) => Promise<void>;
let watcherOverride: SnapshotWatcher | null = null;
export function setSnapshotWatcher(watcher: SnapshotWatcher | null): void {
  watcherOverride = watcher;
}

/**
 * Hand a snapshot over to whatever follows it. `false` when nobody could be told — the image is
 * already being copied at that point, so the answer is not to fail but to say so on the row and let
 * the nightly sweep pick it up (`lib/inngest/snapshot.ts`).
 *
 * Takes an event built by its own `eventType.create()` rather than a name and a bag, so the payload
 * is checked against that event's schema at the call site. A raw `{ name, data }` would not be:
 * Inngest 4 dropped the client-level event record, so `inngest.send` accepts any string name and
 * any data, and a typo would only show up as a run that never happens.
 */
async function tellWatcher(event: { name: "vm/snapshot.requested" | "vm/snapshot.pre-delete"; data: Record<string, unknown> }): Promise<boolean> {
  try {
    if (watcherOverride) await watcherOverride(event.name, event.data);
    else await jobs.send(event);
    return true;
  } catch (error) {
    console.error("could not hand the snapshot to Inngest", { name: event.name, data: event.data, error });
    return false;
  }
}

export { tellWatcher };

export function resolveSnapshotProvider(provider: string): SnapshotProvider {
  if (providerOverride) return providerOverride;
  const impl = PROVIDERS[provider];
  if (!impl) {
    // AWS boxes exist in the enum and nothing provisions them yet. When they do, the EBS/AMI
    // implementation goes in the map above and no caller here changes.
    throw new ORPCError("BAD_REQUEST", { message: `Snapshots are not implemented for ${provider} yet.` });
  }
  return impl;
}

// ---------------------------------------------------------------------------
// The box
// ---------------------------------------------------------------------------

type VmRow = typeof vm.$inferSelect;

export function toSnapshotVm(row: Pick<VmRow, "id" | "name" | "organizationId" | "role" | "hetznerServerId"> & Partial<Pick<VmRow, "provider">>): SnapshotVm {
  if (row.provider === "adopted") throw new ORPCError("BAD_REQUEST", { message: NOT_FOR_ADOPTED });
  if (row.provider === "docker") throw new ORPCError("BAD_REQUEST", { message: "Snapshots of agents in Docker are not available yet. Backups are." });
  if (!row.hetznerServerId) {
    throw new ORPCError("BAD_REQUEST", { message: `${row.name} has no server at its provider, so there is nothing to image.` });
  }
  return {
    id: row.id,
    name: row.name,
    organizationId: row.organizationId,
    kind: row.role === "mitm" ? "firewall" : "agent",
    providerServerId: row.hetznerServerId,
  };
}

/** The box a snapshot row was taken from, reconstructed from the row when the `vm` row is gone. */
function snapshotVmOf(row: VmSnapshotRow): SnapshotVm {
  if (!row.providerServerId) {
    throw new ORPCError("BAD_REQUEST", { message: "This snapshot doesn’t name a server, so it can’t be restored in place." });
  }
  return {
    id: row.vmId,
    name: row.vmName,
    organizationId: row.organizationId,
    kind: row.vmKind,
    providerServerId: row.providerServerId,
  };
}

/**
 * Refuse to act on a row another deployment owns.
 *
 * The provider re-checks an image's labels before it deletes or restores it, but that check cannot
 * catch this on its own: `refOf` builds the scope out of the row, so a production row's labels match
 * a production image perfectly no matter which control plane is holding it. Deployments can share a
 * database, so without this one deployment's nightly sweep could delete another's images. Every sweep and every operator write goes
 * through here or through an `environment` filter on the query.
 */
function assertThisEnvironment(row: VmSnapshotRow): void {
  const here = snapshotEnvironment();
  if (row.environment !== here) {
    throw new ORPCError("FORBIDDEN", {
      message: `That snapshot belongs to the ${row.environment} deployment; this one is ${here}. Act on it from there.`,
    });
  }
}

function refOf(row: VmSnapshotRow): SnapshotRef {
  if (!row.providerImageId) throw new ORPCError("BAD_REQUEST", { message: "This snapshot has no image at the provider." });
  return {
    providerImageId: row.providerImageId,
    organizationId: row.organizationId,
    vmId: row.vmId,
    environment: row.environment,
  };
}

// ---------------------------------------------------------------------------
// Taking one
// ---------------------------------------------------------------------------

/** Statuses in which imaging a box makes sense. `creating`/`deleting` boxes are moving targets. */
const SNAPSHOTTABLE_VM_STATUSES = ["running", "off", "error"] as const;

/**
 * Is anything else already happening to this box? A snapshot or a restore on top of another action
 * is refused by the provider anyway; this says so in words, before destroying anything.
 */
export async function boxBusyReason(box: SnapshotVm, provider: SnapshotProvider, opts: { forRestore: boolean }): Promise<string | null> {
  const [inFlight] = await db
    .select({ value: count() })
    .from(vmSnapshot)
    .where(and(eq(vmSnapshot.vmId, box.id), eq(vmSnapshot.status, "creating")));
  if ((inFlight?.value ?? 0) > 0) return "A snapshot of this box is still being taken.";

  // The box-software update round trip (docs/features/agent-updates.md). Queried directly rather
  // than through `(agents)/lib/agent-update.server`, which would drag the whole console flow in.
  const [openUpdate] = await db
    .select({ value: count() })
    .from(agentUpdateChange)
    .where(and(eq(agentUpdateChange.vmId, box.id), inArray(agentUpdateChange.status, ["queued", "awaiting_code"])));
  if ((openUpdate?.value ?? 0) > 0) return "This box has an update waiting to be confirmed.";

  const live = await provider.serverBusy(box);
  if (live.busy) return live.reason ?? "The provider is busy with this box.";

  if (opts.forRestore) {
    const row = await db.query.vm.findFirst({ where: eq(vm.id, box.id), columns: { status: true } });
    if (row && !(SNAPSHOTTABLE_VM_STATUSES as readonly string[]).includes(row.status)) {
      return `This box is ${row.status}. Wait for it to settle before restoring.`;
    }
  }
  return null;
}

export type StartSnapshotOpts = {
  box: SnapshotVm;
  reason: VmSnapshotReason;
  label?: string;
  stopFirst?: boolean;
  /** Null when a hook took it rather than a person. */
  createdBy: string | null;
  now?: Date;
  /** For a snapshot a person asked for: they were told the agent's disk is not paired and said to go on. */
  confirmUnpaired?: boolean;
  /** With stop-first, when nothing could open the disk afterwards: the agent's name as typed. */
  confirmName?: string;
};

function defaultLabel(box: SnapshotVm, reason: VmSnapshotReason, now: Date): string {
  const when = now.toISOString().slice(0, 16).replace("T", " ");
  const why = reason === "pre_update" ? "pre-update" : reason === "pre_delete" ? "pre-delete" : "manual";
  return `${box.name} ${why} ${when}`;
}

/** Postgres unique-violation, i.e. the one-snapshot-per-box index caught a concurrent create. */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "23505";
}

/**
 * Start a snapshot: write the row, ask the provider, hand the polling to Inngest. Returns as soon as
 * the provider has accepted the action.
 *
 * `stopFirst` powers the box off before reading the disk, and the poller starts it again once the
 * image has settled — but only if the box was running to begin with. A box the customer had already
 * paused gives a quiescent image with no power cycle at all, and waking it up would undo their
 * pause. Without `stopFirst` a running box keeps running and the image is crash-consistent, which is
 * fine for a journalling filesystem and not a promise about what a database on the box was doing.
 * The row records which of the two happened, and whether the box is owed a start.
 */
export async function startSnapshot(opts: StartSnapshotOpts): Promise<VmSnapshotRow> {
  const now = opts.now ?? new Date();
  const provider = resolveSnapshotProvider("hetzner");
  const environment = snapshotEnvironment();
  const label = opts.label?.trim() || defaultLabel(opts.box, opts.reason, now);

  const busy = await boxBusyReason(opts.box, provider, { forRestore: false });
  if (busy) throw new ORPCError("CONFLICT", { message: busy });

  // A box that is already off needs no power cycle, and must not be started afterwards: its disk is
  // quiescent either way, so the image is as clean as a `stopFirst` one.
  const live = await db.query.vm.findFirst({ where: eq(vm.id, opts.box.id), columns: { status: true, role: true, provider: true, name: true, diskState: true, diskPartners: true, diskSeenAt: true, secured: true, createdAt: true, diskRecoveryBlob: true, diskUnlockIdentity: true } });
  const wasRunning = live?.status === "running";
  const stopIt = !!opts.stopFirst && wasRunning;
  // What the image will hold: 0 when no other box can open the disk it is taken of, or when that is
  // not known. A restore of such a snapshot warns (`runRestoreSnapshot`).
  const pairing = live?.role === "openclaw" ? pairingOf(live, pairingOpts()) : "paired";
  // Also 0 when the record says so whatever the state: a locked agent that never paired, and a new
  // one a person stopped or restarted before it had (the console's own note, `disk-pairing.server.ts`).
  const diskPartners = pairing !== "paired" || live?.diskPartners === 0 ? 0 : live?.diskState === "unlocked" ? (live.diskPartners ?? null) : null;
  // A snapshot a person asked for: told first, and taken when they confirm. One taken by the system
  // (before an update) is not held up; it is recorded as unpaired, and its restore warns.
  if (pairing !== "paired" && opts.reason === "manual") {
    // Stopping the server first is a restart: the whole rule, with "nothing could open it afterwards".
    if (stopIt && live) await askPairing({ ...live, id: opts.box.id, organizationId: opts.box.organizationId }, opts.confirmUnpaired, opts.confirmName);
    else if (opts.confirmUnpaired !== true) askUnpaired(unpairedSnapshotWarning({ recoverable: !!live && recoverableDisk(live), recoveryKey: (await recoveryKeyOf(opts.box.organizationId, live?.diskRecoveryBlob)).state }), false);
  }
  const consistency: VmSnapshotConsistency = stopIt || !wasRunning ? "stopped" : "live";

  const id = cuid();
  let row: VmSnapshotRow | undefined;
  try {
    [row] = await db
      .insert(vmSnapshot)
      .values({
        id,
        organizationId: opts.box.organizationId,
        vmId: opts.box.id,
        vmName: opts.box.name,
        vmKind: opts.box.kind,
        provider: "hetzner",
        providerServerId: opts.box.providerServerId,
        environment,
        status: "creating",
        reason: opts.reason,
        consistency,
        diskPartners,
        restartAfter: stopIt,
        label,
        createdBy: opts.createdBy,
        createdAt: now,
        expiresAt: snapshotExpiry(now),
      })
      .returning();
  } catch (error) {
    // `boxBusyReason` reads before this insert, so two requests arriving together both saw nothing
    // in flight. The partial unique index is what actually decides; the loser says so in words
    // rather than going on to ask the provider for a second image it would refuse anyway.
    if (isUniqueViolation(error)) throw new ORPCError("CONFLICT", { message: "A snapshot of this box is still being taken." });
    throw error;
  }

  try {
    if (stopIt) {
      // The card says why, and the Hetzner check does not read this power-off as unexpected. A
      // person's Stop of OpenClaw is kept: the snapshot's restart leaves OpenClaw as it was.
      await db.update(vm).set({ stopReason: reasonOf("snapshot", "server") }).where(and(eq(vm.id, opts.box.id), isNull(vm.stopReason)));
      await provider.stopServer(opts.box);
      // Every other power path keeps `vm.status` in step (`pauseVm` / `resumeVm`), and the console
      // reads that column. Without this the box shows as running for the minutes it is powered off.
      await db.update(vm).set({ status: "off" }).where(eq(vm.id, opts.box.id));
    }
    const started = await provider.createSnapshot(opts.box, { label, labels: snapshotLabels(opts.box, environment) });
    const [updated] = await db
      .update(vmSnapshot)
      .set({ providerImageId: started.providerImageId, providerActionId: started.providerActionId })
      .where(eq(vmSnapshot.id, id))
      .returning();

    await emit({
      type: "vm.snapshot.started",
      organizationId: opts.box.organizationId,
      actorUserId: opts.createdBy,
      payload: { snapshotId: id, vmId: opts.box.id, vmName: opts.box.name, reason: opts.reason, consistency, label },
    });
    // The provider copies the disk for minutes. Inngest follows it; the request is done here.
    const watched = await tellWatcher(vmSnapshotRequested.create({ snapshotId: id }));
    if (!watched) {
      await db
        .update(vmSnapshot)
        .set({ error: "Nothing is watching this snapshot; the nightly sweep will check on it" })
        .where(eq(vmSnapshot.id, id));
    }
    // A provider that copied the disk before it answered (no Hetzner call does, but the interface
    // allows it) still has to go through `pollSnapshot`, or the box would never be started again,
    // the cap would not run and no `ready` event would be written.
    if (started.status !== "creating") {
      try {
        await pollSnapshot(id);
      } catch (error) {
        console.error("could not settle a snapshot the provider returned complete", { snapshotId: id, error });
      }
    }
    return (await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, id) })) ?? updated ?? row!;
  } catch (error) {
    const message = error instanceof Error ? error.message : "The provider refused the snapshot";
    await db.update(vmSnapshot).set({ status: "failed", error: message.slice(0, 500) }).where(eq(vmSnapshot.id, id));
    // A box we powered off for a snapshot that never started must not be left off.
    if (stopIt) {
      try {
        await provider.startServer(opts.box);
        await db.update(vm).set({ status: "running" }).where(eq(vm.id, opts.box.id));
        await clearStopReason(opts.box.id, ["snapshot"]);
      } catch (restartError) {
        console.error("failed to power the box back on after a failed snapshot", restartError);
      }
    }
    throw new Error("Failed to start the snapshot", { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Following one to the end
// ---------------------------------------------------------------------------

export type PollResult = { done: boolean; status: VmSnapshotRow["status"]; sizeGb: number | null };

/**
 * One pass of "is it there yet": ask the provider, write what it said, and once the image is usable
 * apply the per-vm cap and start the box again if we stopped it. Idempotent, so an Inngest retry is
 * harmless.
 */
export async function pollSnapshot(snapshotId: string): Promise<PollResult> {
  const row = await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, snapshotId) });
  if (!row) return { done: true, status: "failed", sizeGb: null };
  // A stale event, or a queue shared with another deployment: not ours to poll, and certainly not
  // ours to let the cap delete images over.
  if (row.environment !== snapshotEnvironment()) return { done: true, status: row.status, sizeGb: numeric(row.sizeGb) };
  if (row.status !== "creating") return { done: true, status: row.status, sizeGb: numeric(row.sizeGb) };
  if (!row.providerImageId) return { done: true, status: row.status, sizeGb: null };

  const provider = resolveSnapshotProvider(row.provider);
  let state: Awaited<ReturnType<SnapshotProvider["getSnapshot"]>>;
  try {
    state = await provider.getSnapshot(refOf(row));
  } catch (error) {
    // The image is there but its labels do not name this box and this environment. Record what the
    // provider actually said: the row must not claim the image is gone, because it is not, and an
    // operator has to be able to see that something is billing that nothing here may delete.
    const message = error instanceof Error ? error.message : "The provider would not vouch for this image";
    await settle(row, { status: "failed", error: message.slice(0, 500) });
    return { done: true, status: "failed", sizeGb: null };
  }

  if (state === "missing") {
    await settle(row, { status: "failed", error: "The provider no longer has this image" });
    return { done: true, status: "failed", sizeGb: null };
  }
  if (state.status === "creating") return { done: false, status: "creating", sizeGb: null };
  if (state.status === "failed") {
    await settle(row, { status: "failed", error: "The provider couldn’t finish copying the disk" });
    return { done: true, status: "failed", sizeGb: null };
  }

  await settle(row, { status: "ready", sizeGb: state.sizeGb, error: null });
  // Only now: the cap must never throw away the last good image for one that may yet fail.
  await enforceSnapshotCap(row.vmId);
  return { done: true, status: "ready", sizeGb: state.sizeGb };
}

/** Write the outcome, power the box back on if we stopped it, and say so in the activity feed. */
async function settle(
  row: VmSnapshotRow,
  outcome: { status: "ready" | "failed"; sizeGb?: number | null; error?: string | null },
): Promise<void> {
  await db
    .update(vmSnapshot)
    .set({
      status: outcome.status,
      sizeGb: outcome.sizeGb != null ? String(outcome.sizeGb) : row.sizeGb,
      readyAt: outcome.status === "ready" ? new Date() : row.readyAt,
      error: outcome.error ?? null,
    })
    .where(eq(vmSnapshot.id, row.id));

  // `restartAfter`, not `consistency`: a box that was already off when the snapshot was taken also
  // has a `stopped` image, and starting it would undo the customer's pause.
  if (row.restartAfter && row.providerServerId) {
    try {
      await resolveSnapshotProvider(row.provider).startServer(snapshotVmOf(row));
      await db.update(vm).set({ status: "running" }).where(eq(vm.id, row.vmId));
      await clearStopReason(row.vmId, ["snapshot"]);
    } catch (error) {
      console.error("failed to power the box back on after a snapshot", error);
    }
  }

  await emit({
    type: outcome.status === "ready" ? "vm.snapshot.ready" : "vm.snapshot.failed",
    organizationId: row.organizationId,
    actorUserId: row.createdBy,
    payload: {
      snapshotId: row.id,
      vmId: row.vmId,
      vmName: row.vmName,
      sizeGb: outcome.sizeGb ?? null,
      error: outcome.error ?? null,
    },
  });
}

// ---------------------------------------------------------------------------
// Retention: the per-vm cap and the expiry
// ---------------------------------------------------------------------------

/**
 * Keep at most `SNAPSHOT_CAP_PER_VM` usable snapshots of one box, dropping the oldest. Scoped to the
 * box, so one busy box cannot evict another's.
 */
export async function enforceSnapshotCap(vmId: string, cap = SNAPSHOT_CAP_PER_VM): Promise<{ deleted: number }> {
  const rows = await db.query.vmSnapshot.findMany({
    // This environment's rows only: each deployment keeps its own three, and none of them may evict
    // another's images out of a database they share.
    where: and(
      eq(vmSnapshot.vmId, vmId),
      eq(vmSnapshot.environment, snapshotEnvironment()),
      inArray(vmSnapshot.status, LIVE_SNAPSHOT_STATUSES),
    ),
    orderBy: [desc(vmSnapshot.createdAt)],
  });
  const over = snapshotsOverCap(rows, cap);
  let deleted = 0;
  for (const row of over) {
    if (await deleteAtProvider(row, `Dropped: this box keeps ${cap} snapshots`)) deleted++;
  }
  return { deleted };
}

/**
 * The daily sweep: delete every image past its expiry at the provider and mark the row. Bounded, and
 * one failure never stops the rest — an image we cannot delete has to be visible, not silently
 * retried forever.
 */
export async function pruneExpiredSnapshots(now = new Date(), limit = 200): Promise<{ deleted: number; failed: number }> {
  const due = await db.query.vmSnapshot.findMany({
    where: and(
      // Never another deployment's rows: this cron runs on every deployment pointed at this database.
      eq(vmSnapshot.environment, snapshotEnvironment()),
      inArray(vmSnapshot.status, LIVE_SNAPSHOT_STATUSES),
      isNotNull(vmSnapshot.expiresAt),
      lte(vmSnapshot.expiresAt, now),
    ),
    orderBy: [vmSnapshot.expiresAt],
    limit,
  });
  let deleted = 0;
  let failed = 0;
  for (const row of due) {
    if (await deleteAtProvider(row, `Expired after ${SNAPSHOT_TTL_DAYS} days`, "expired")) deleted++;
    else failed++;
  }
  return { deleted, failed };
}

/**
 * Delete one image at the provider and record it. `true` when the image is gone (or already was).
 * Never throws: both callers are sweeps that must carry on.
 */
async function deleteAtProvider(row: VmSnapshotRow, why: string, status: "deleted" | "expired" = "deleted"): Promise<boolean> {
  try {
    if (row.providerImageId) {
      const provider = resolveSnapshotProvider(row.provider);
      // Scoped by our own ids: the provider re-reads the image and refuses anything whose labels
      // do not name this organization, this box and this environment.
      await provider.deleteSnapshot(refOf(row));
    }
    await db
      .update(vmSnapshot)
      .set({ status, deletedAt: new Date(), error: why })
      .where(eq(vmSnapshot.id, row.id));
    await emit({
      type: "vm.snapshot.deleted",
      organizationId: row.organizationId,
      payload: { snapshotId: row.id, vmId: row.vmId, vmName: row.vmName, why },
    });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "delete failed";
    // An image that is already gone at the provider should not keep a row alive for ever.
    if (/no longer exists/i.test(message)) {
      await db.update(vmSnapshot).set({ status, deletedAt: new Date(), error: message.slice(0, 500) }).where(eq(vmSnapshot.id, row.id));
      return true;
    }
    console.error("snapshot delete failed", { snapshotId: row.id, error });
    await db.update(vmSnapshot).set({ error: message.slice(0, 500) }).where(eq(vmSnapshot.id, row.id));
    return false;
  }
}

/**
 * One poll of every snapshot still marked `creating`. The rescue for a snapshot nobody is watching —
 * an Inngest event that never arrived, a watcher that ran out of patience, a deploy mid-copy. Without
 * it such a row would sit `creating` for ever, and a `pre_delete` one would hold up its teardown.
 */
export async function pollStuckSnapshots(limit = 100): Promise<{ settled: number; pending: number }> {
  const rows = await db.query.vmSnapshot.findMany({
    where: and(eq(vmSnapshot.environment, snapshotEnvironment()), eq(vmSnapshot.status, "creating")),
    orderBy: [vmSnapshot.createdAt],
    limit,
  });
  let settled = 0;
  let pending = 0;
  for (const row of rows) {
    try {
      const result = await pollSnapshot(row.id);
      if (result.done) settled++;
      else pending++;
    } catch (error) {
      console.error("stuck snapshot poll failed", { snapshotId: row.id, error });
    }
  }
  return { settled, pending };
}

// ---------------------------------------------------------------------------
// Operator actions
// ---------------------------------------------------------------------------

export async function runCreateSnapshot(
  actor: SnapshotActor,
  input: { vmId: string; label?: string; stopFirst?: boolean; confirmUnpaired?: boolean; confirmName?: string },
): Promise<{ snapshotId: string }> {
  assertOwner(actor, "take a snapshot");
  const row = await db.query.vm.findFirst({ where: eq(vm.id, input.vmId) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such box." });
  if (!(SNAPSHOTTABLE_VM_STATUSES as readonly string[]).includes(row.status)) {
    throw new ORPCError("BAD_REQUEST", { message: `This box is ${row.status}. Snapshots need a box that has finished settling.` });
  }
  const box = toSnapshotVm(row);
  const snapshot = await startSnapshot({ box, reason: "manual", label: input.label, stopFirst: input.stopFirst, createdBy: actor.userId, confirmUnpaired: input.confirmUnpaired, confirmName: input.confirmName });
  await recordAdminAction({
    action: "vm.snapshot.create",
    actorUserId: actor.userId,
    actorRole: actor.role,
    organizationId: row.organizationId,
    target: { kind: "vm_snapshot", id: snapshot.id },
    detail: { vmId: row.id, vmName: row.name, consistency: snapshot.consistency, label: snapshot.label },
  });
  return { snapshotId: snapshot.id };
}

export async function runDeleteSnapshot(actor: SnapshotActor, input: { id: string }): Promise<{ ok: true }> {
  assertOwner(actor, "delete a snapshot");
  const row = await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, input.id) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such snapshot." });
  assertThisEnvironment(row);
  // Already gone at the provider — nothing to do.
  if (row.status === "deleted" || row.status === "expired") return { ok: true };
  // `failed` is included on purpose. A row can be marked failed while its image is alive and
  // billing: the provider gave up part way, or `getSnapshot` could not vouch for it. Neither the cap
  // nor the expiry sweep looks at a failed row, so this button is the only thing that can clear it.
  const ok = await deleteAtProvider(row, `Deleted by an operator`);
  if (!ok) throw new ORPCError("BAD_REQUEST", { message: "The provider would not delete that image. Its row now carries the reason." });
  await recordAdminAction({
    action: "vm.snapshot.delete",
    actorUserId: actor.userId,
    actorRole: actor.role,
    organizationId: row.organizationId,
    target: { kind: "vm_snapshot", id: row.id },
    detail: { vmId: row.vmId, vmName: row.vmName, providerImageId: row.providerImageId },
  });
  return { ok: true };
}

/**
 * Rebuild the box from one of its snapshots, in place. **Destructive**: everything written since the
 * snapshot is gone.
 *
 * Four guards, all server-side:
 * - system `owner`;
 * - the box's name typed back exactly;
 * - nothing else running on the box (another snapshot, an update waiting for a code, a provider
 *   action);
 * - the image must be `ready` and must carry this environment's labels for this box.
 *
 * The box keeps its server, so it keeps its IP, its hostname and the identity keys on its disk: it
 * comes back as itself and registers again through the normal `/ready` callback. The row goes to
 * `initializing` for exactly that reason — nothing here marks the box running, the box does.
 */
export async function runRestoreSnapshot(
  actor: SnapshotActor,
  input: { id: string; confirmName: string; confirmUnpaired?: boolean },
): Promise<{ ok: true; vmId: string }> {
  assertOwner(actor, "restore a box from a snapshot");
  const row = await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, input.id) });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "No such snapshot." });
  assertThisEnvironment(row);
  if (row.status !== "ready") {
    throw new ORPCError("BAD_REQUEST", { message: `This snapshot is ${row.status}. Only a finished snapshot can be restored.` });
  }
  if (input.confirmName.trim() !== row.vmName) {
    throw new ORPCError("BAD_REQUEST", { message: `Type the box’s name (${row.vmName}) to confirm the restore.` });
  }
  const box = snapshotVmOf(row);
  const provider = resolveSnapshotProvider(row.provider);
  const busy = await boxBusyReason(box, provider, { forRestore: true });
  if (busy) throw new ORPCError("CONFLICT", { message: busy });

  const live = await db.query.vm.findFirst({ where: eq(vm.id, row.vmId), columns: { id: true, diskRecoveryBlob: true, diskUnlockIdentity: true } });
  if (!live) {
    // A pre-delete snapshot of a box whose server is also gone. Bringing that back means creating a
    // server from the image, which is a different operation; say so rather than half-doing it.
    throw new ORPCError("BAD_REQUEST", {
      message: "This box no longer exists, so there is nothing to rebuild in place. Create a server from the image instead.",
    });
  }

  // Last, when nothing else refuses. Taken while no other box could open the disk: the restored
  // agent comes back locked. Told first.
  // Whether a recovery key could open it is read off the agent as it is now: the passphrase of a
  // disk does not change between a snapshot and today.
  if (row.diskPartners === 0 && input.confirmUnpaired !== true) {
    askUnpaired(unpairedRestoreWarning({ recoverable: recoverableDisk(live), recoveryKey: (await recoveryKeyOf(row.organizationId, live.diskRecoveryBlob)).state }), false);
  }
  await provider.restoreInPlace(box, refOf(row));
  // The rebuild powers the box off, writes the disk and starts it again. Its own agent tells us
  // when it is back, exactly as it does on first boot.
  await db.update(vm).set({ status: "initializing", errorMessage: null }).where(eq(vm.id, row.vmId));
  await emit({
    type: "vm.snapshot.restore.started",
    organizationId: row.organizationId,
    actorUserId: actor.userId,
    payload: { snapshotId: row.id, vmId: row.vmId, vmName: row.vmName, label: row.label, takenAt: row.createdAt.toISOString() },
  });
  await recordAdminAction({
    action: "vm.snapshot.restore",
    actorUserId: actor.userId,
    actorRole: actor.role,
    organizationId: row.organizationId,
    target: { kind: "vm", id: row.vmId },
    detail: { snapshotId: row.id, vmName: row.vmName, providerImageId: row.providerImageId, takenAt: row.createdAt.toISOString() },
  });
  return { ok: true, vmId: row.vmId };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function numeric(value: string | null): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function viewOf(
  row: VmSnapshotRow & { organizationName: string | null; createdByEmail: string | null; vmExists: boolean },
  provider: SnapshotProvider,
): SnapshotView {
  const sizeGb = numeric(row.sizeGb);
  const cost = provider.describeCost({ sizeGb });
  return {
    id: row.id,
    organizationId: row.organizationId,
    organizationName: row.organizationName,
    vmId: row.vmId,
    vmName: row.vmName,
    vmKind: row.vmKind,
    vmExists: row.vmExists,
    provider: row.provider,
    providerImageId: row.providerImageId,
    environment: row.environment,
    status: row.status,
    reason: row.reason,
    consistency: row.consistency,
    label: row.label,
    sizeGb,
    // Zero once the image is gone: an expired row costs nothing and must not inflate the total.
    monthlyCost: LIVE_SNAPSHOT_STATUSES.includes(row.status) ? cost.monthlyCost : 0,
    currency: cost.currency,
    createdBy: row.createdBy,
    createdByEmail: row.createdByEmail,
    createdAt: row.createdAt.toISOString(),
    readyAt: row.readyAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    error: row.error,
  };
}

/**
 * Snapshot rows for the admin panel: everything, one organization's, or one box's. Read-only, so
 * `admin` may call it; `canWrite` on the result is what the UI hides its buttons behind.
 *
 * Scoped to this environment's rows. A production image is not this deployment's business, and the
 * cost total would be wrong if it counted images another deployment pays for.
 */
export async function listSnapshots(
  /** Only the role matters for a read, so a page that has one need not resolve a user id too. */
  role: SystemRole,
  opts: { vmId?: string; organizationId?: string; page?: number },
): Promise<SnapshotListView> {
  const page = Math.max(1, opts.page ?? 1);
  const environment = snapshotEnvironment();
  const conditions = [eq(vmSnapshot.environment, environment)];
  if (opts.vmId) conditions.push(eq(vmSnapshot.vmId, opts.vmId));
  if (opts.organizationId) conditions.push(eq(vmSnapshot.organizationId, opts.organizationId));
  const where = and(...conditions);

  const [rows, [total], [live]] = await Promise.all([
    db
      .select({
        row: vmSnapshot,
        organizationName: organization.name,
        createdByEmail: user.email,
        vmExists: sql<boolean>`${vm.id} is not null`,
      })
      .from(vmSnapshot)
      .leftJoin(organization, eq(vmSnapshot.organizationId, organization.id))
      .leftJoin(user, eq(vmSnapshot.createdBy, user.id))
      .leftJoin(vm, eq(vmSnapshot.vmId, vm.id))
      .where(where)
      .orderBy(desc(vmSnapshot.createdAt))
      .limit(SNAPSHOT_PAGE_SIZE)
      .offset((page - 1) * SNAPSHOT_PAGE_SIZE),
    db.select({ value: count() }).from(vmSnapshot).where(where),
    // The bill is every live image in scope, not just this page's.
    db
      .select({ sizeGb: sql<string | null>`sum(${vmSnapshot.sizeGb})` })
      .from(vmSnapshot)
      .where(and(where, inArray(vmSnapshot.status, LIVE_SNAPSHOT_STATUSES))),
  ]);

  const provider = resolveSnapshotProvider("hetzner");
  const price = provider.describeCost({ sizeGb: numeric(live?.sizeGb ?? null) });
  return {
    rows: rows.map((r) => viewOf({ ...r.row, organizationName: r.organizationName, createdByEmail: r.createdByEmail, vmExists: !!r.vmExists }, provider)),
    total: total?.value ?? 0,
    page,
    monthlyCost: price.monthlyCost,
    currency: price.currency,
    priceNote: price.note,
    capPerVm: SNAPSHOT_CAP_PER_VM,
    ttlDays: SNAPSHOT_TTL_DAYS,
    canWrite: role === "owner",
  };
}

/**
 * Images at the provider that this database does not know about, for one box. A leak check for
 * operators: a row deleted by hand, or a snapshot whose control plane died between the provider call
 * and the row update, keeps costing money every month and nothing else would ever notice it.
 *
 * Asks the provider, so it is an explicit action rather than something a page load does. Scoped like
 * everything else — this box, this organization, this environment.
 */
export async function findOrphanSnapshots(actor: SnapshotActor, input: { vmId: string }): Promise<{ orphans: string[] }> {
  assertOwner(actor, "ask the provider what it is holding");
  const box = await db.query.vm.findFirst({ where: eq(vm.id, input.vmId), columns: { id: true, organizationId: true } });
  if (!box) throw new ORPCError("NOT_FOUND", { message: "No such box." });

  const environment = snapshotEnvironment();
  const scope = { organizationId: box.organizationId, vmId: box.id, environment };
  const provider = resolveSnapshotProvider("hetzner");
  const atProvider = await provider.listSnapshots(scope);

  // Only rows that could legitimately still have an image count as "known". A row marked `deleted`
  // or `expired` whose image is somehow still at the provider is exactly the leak this is looking
  // for, so those must not vouch for it.
  const known = await db
    .select({ providerImageId: vmSnapshot.providerImageId })
    .from(vmSnapshot)
    .where(
      and(
        eq(vmSnapshot.vmId, box.id),
        eq(vmSnapshot.environment, environment),
        inArray(vmSnapshot.status, [...LIVE_SNAPSHOT_STATUSES, "failed"]),
      ),
    );
  const mine = new Set(known.map((k) => k.providerImageId));

  return { orphans: atProvider.map((s) => s.providerImageId).filter((id) => !mine.has(id)) };
}
