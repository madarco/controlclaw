import { confirmPairing } from "./disk-pairing.server";
import { billing } from "@/lib/billing/server";
import { NOT_FOR_ADOPTED } from "./adopted";
import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, inArray, lt } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { brain } from "@/lib/db/schema/brain";
import { vmResize } from "@/lib/db/schema/vm-resize";
import { vmSnapshot } from "@/lib/db/schema/vm-snapshot";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { backupChange } from "@/lib/db/schema/backups";
import { emit } from "@/lib/events";
import { vmResizeRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import {
  type BoxSizeId,
  type HetznerLocation,
  type ServerTypeName,
  boxSize,
  isBoxSizeId,
  isCandidateServerType,
  isHetznerLocation,
  locationLabel,
  sizesForPlan,
  TRIAL_PLACEMENT,
} from "./box-sizes";
import { resizeCandidatesFor } from "./capacity.server";
import {
  type ResizeTarget,
  billingDeltaLabel,
  currentSizeOf,
  monthlyDeltaUsd,
  resizeTargets,
  sizeLabelOf,
  targetTypesFor,
} from "./resize";
import { HetznerApiError, changeServerType, getAction, powerOnServer, powerOffServer, serverFacts, shutdownServer } from "./hetzner";
import { isUnbuildableHere } from "./provisioning";
import { getVmStatus } from "./vm-command";

/**
 * Changing an agent's machine size, control-plane side
 * (`docs/features/agent-sizes-and-locations.md` → "Changing size later").
 *
 * The shape, and why it is this shape:
 *
 * - **Memory only, `upgrade_disk: false`.** The disk keeps the size it was created at, so the
 *   change is reversible both ways. `resize.ts` holds the arithmetic and the Hetzner rule it comes
 *   from; this file is the bookkeeping, the refusals and the order of operations.
 * - **Agents only.** A firewall holds the CA, the channel tokens and the model keys for the whole
 *   organisation; taking it down for a few minutes takes every agent's internet with it, and it is
 *   the smallest tier by design (`FIREWALL_BOX_SIZE`) because it is a proxy and not a workload.
 *   Not worth the blast radius for v1, so the console has no control for it and `assertResizable`
 *   refuses one.
 * - **No confirmation code.** Codes gate changes that could void zero trust — a new channel, a new
 *   recovery key, new code on the box. More memory is none of those: the disk, the keys, the
 *   firewall binding and the software are all exactly what they were.
 *
 * The durable half is `inngest/resize.ts`. Everything it runs is in this file so the DB-backed test
 * can drive the same steps without an Inngest dev server.
 */

// --- Budgets ------------------------------------------------------------------------------------
//
// Generous on purpose, and each one is the answer to a different question. The numbers are quoted
// in the docs, so they are constants rather than literals in the loops.

/** ACPI shutdown, polled every 5 s. An agent box with an open encrypted container takes ~20 s. */
export const GRACEFUL_SHUTDOWN_MS = 120_000;
/** After the power is cut, how long Hetzner may take to report `off`. */
export const POWER_OFF_MS = 60_000;
/**
 * `change_type` copies the disk. Measured: ~90 s for an 80 GB `cx33`. Ten minutes is far more than
 * that on purpose — the alternative to waiting is a rollback of a resize that was about to work.
 */
export const CHANGE_TYPE_MS = 600_000;
/**
 * Boot → the firewall notices and unlocks the disk (it reconciles once a minute) → OpenClaw starts.
 * The unlock alone can eat a minute, so this is the budget that has to be widest.
 */
export const BACK_UP_MS = 720_000;

/** How often each of the waits above asks again. */
export const POLL_MS = 5_000;

export class ResizeRefused extends Error {}

type VmRow = typeof vm.$inferSelect;

/** A box in Docker changes its memory limit instead (docs/plans/docker-provider.md §3.4): no server types, no disk. */
export const DOCKER_RESIZE = "This agent runs in Docker: change its memory on its Docker panel. Its disk is the host's.";
export type ResizeRow = typeof vmResize.$inferSelect;
export type Actor = { userId: string; memberRole: string };

// --- Refusals -----------------------------------------------------------------------------------

/**
 * Everything that has to be true before a resize is even offered. Thrown as `ResizeRefused` so the
 * RPC can turn it into one message; the dialog shows the same sentences on its rows.
 */
export function assertResizable(row: Pick<VmRow, "role" | "status" | "hetznerServerId" | "provider">): void {
  if (row.provider === "adopted") throw new ResizeRefused(NOT_FOR_ADOPTED);
  if (row.provider === "docker") throw new ResizeRefused(DOCKER_RESIZE);
  // Agents and the organization's brain (docs/plans/gbrain.md §10): Postgres is down for the minutes
  // the resize takes, and GBrain's clients retry.
  if (row.role !== "openclaw" && row.role !== "gbrain") {
    throw new ResizeRefused("Only agents and the brain can be resized. Your firewall is sized for its job and stays as it is.");
  }
  if (row.hetznerServerId == null) {
    throw new ResizeRefused("This agent has no server to resize.");
  }
  if (row.status === "resizing") throw new ResizeRefused("This agent is already being resized.");
  // A running box only, deliberately. Resizing a paused one would be cheaper — it is already off —
  // but it needs a second path through the whole workflow (no shutdown, no power-on, nothing to
  // wait for) and it would quietly un-pause a box somebody paused on purpose. One path, tested, and
  // the person is told exactly what to do instead.
  if (row.status === "off") {
    throw new ResizeRefused("Resume this agent first. A resize shuts it down itself and brings it back when it is done.");
  }
  if (row.status !== "running") {
    throw new ResizeRefused(`An agent can only be resized once it is up. This one is ${row.status}.`);
  }
}

/**
 * The other operations that must not overlap a resize, and the sentence for each.
 *
 * All three take the box away from under themselves if it reboots halfway: an update is running
 * Ansible as root, a restore is writing the workspace back, a snapshot has the server locked at the
 * provider (`change_type` would simply fail while an image is being copied). A resize in flight is
 * refused by the partial unique index on `vm_resize`, which is the check two browser tabs cannot
 * race; this one only produces the friendlier message.
 */
export async function busyReason(vmId: string): Promise<string | null> {
  const [update, restore, snapshot, resizing] = await Promise.all([
    db.query.agentUpdateChange.findFirst({
      where: and(eq(agentUpdateChange.vmId, vmId), inArray(agentUpdateChange.status, ["queued", "awaiting_code"])),
      columns: { id: true },
    }),
    db.query.backupChange.findFirst({
      where: and(eq(backupChange.vmId, vmId), inArray(backupChange.status, ["queued", "awaiting_code"])),
      columns: { id: true },
    }),
    db.query.vmSnapshot.findFirst({
      where: and(eq(vmSnapshot.vmId, vmId), eq(vmSnapshot.status, "creating")),
      columns: { id: true },
    }),
    db.query.vmResize.findFirst({
      where: and(eq(vmResize.vmId, vmId), eq(vmResize.status, "running")),
      columns: { id: true },
    }),
  ]);
  if (resizing) return "This agent is already being resized.";
  if (update) return "This agent has an update waiting. Finish or cancel it first.";
  if (restore) return "This agent has a restore in progress. Wait for it to finish.";
  if (snapshot) return "A snapshot of this agent is still being copied. Wait for it to finish.";
  return null;
}

// --- The dialog's view --------------------------------------------------------------------------

export type ResizeOptionsView = {
  vmId: string;
  /** The tier the box is on now, from its memory. Null for a box whose memory matches no tier. */
  currentSize: BoxSizeId | null;
  currentSizeLabel: string;
  currentServerType: string;
  currentRamGb: number;
  /** The REAL disk, which is what the rule is checked against and what the Machine panel shows. */
  currentDiskGb: number;
  location: string;
  locationLabel: string;
  targets: ResizeTarget[];
  /** Non-null when something else is happening to this box; every row is then unusable. */
  busy: string | null;
  /** The Hetzner stock lookup failed: no specs, and no "may be short" hints. */
  capacityUnknown: boolean;
  /** The resize in flight, or the last one that finished. Null on a box that has never been resized. */
  last: ResizeView | null;
  /** The organization is in its 14-day free trial: nothing is charged until it ends. */
  trialing: boolean;
};

export type ResizeView = {
  id: string;
  status: "running" | "done" | "failed";
  fromSize: string;
  toSize: string;
  toServerType: string | null;
  error: string | null;
  rolledBack: boolean;
  downtimeSeconds: number | null;
  startedAt: string;
  finishedAt: string | null;
};

export function resizeView(row: ResizeRow): ResizeView {
  return {
    id: row.id,
    status: row.status,
    fromSize: row.fromSize,
    toSize: row.toSize,
    toServerType: row.toServerType,
    error: row.error,
    rolledBack: row.rolledBack,
    downtimeSeconds: row.downtimeSeconds,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** The newest resize for a box — the one in flight, or the last one to finish. */
export async function latestResize(vmId: string): Promise<ResizeRow | null> {
  const rows = await db.query.vmResize.findMany({
    where: eq(vmResize.vmId, vmId),
    orderBy: (t, { desc }) => [desc(t.createdAt)],
    limit: 1,
  });
  return rows[0] ?? null;
}

/**
 * Read the box's real disk from Hetzner and cache it on the row.
 *
 * Every row written before T-90 has `disk_gb` null, and the number is not derivable: it is whatever
 * the type the box was CREATED at had, which after a resize is no longer the type it is. So the
 * first read fills it in, and every resize keeps it current. A Hetzner failure falls back to the
 * stored value and, failing that, to 0 — which `fitsDiskRule` reads as "cannot say", so a lookup
 * that did not answer never narrows what the customer may do.
 */
export async function currentDiskGb(row: Pick<VmRow, "id" | "diskGb" | "hetznerServerId">): Promise<number> {
  if (row.hetznerServerId == null) return row.diskGb ?? 0;
  try {
    const facts = await serverFacts(row.hetznerServerId);
    if (facts === "missing" || facts.diskGb <= 0) return row.diskGb ?? 0;
    if (facts.diskGb !== row.diskGb) {
      await db.update(vm).set({ diskGb: facts.diskGb }).where(eq(vm.id, row.id));
    }
    return facts.diskGb;
  } catch (error) {
    console.warn("[resize] could not read the live disk size", { vmId: row.id, error });
    return row.diskGb ?? 0;
  }
}

/** The sizes a box may be resized to: the plan's, and only the trial's (`TRIAL_PLACEMENT`) during the free trial. */
async function resizableSizes(organizationId: string, plan: Parameters<typeof sizesForPlan>[0], trialing?: boolean) {
  const sizes = sizesForPlan(plan);
  return (trialing ?? (await billing.planState(organizationId)).trialing) ? sizes.filter((s) => TRIAL_PLACEMENT.sizes.includes(s)) : sizes;
}

/** Everything the "Change size" dialog renders. One Hetzner snapshot plus one live server read. */
export async function getResizeOptions(opts: {
  row: VmRow;
  plan: Parameters<typeof sizesForPlan>[0];
}): Promise<ResizeOptionsView> {
  const { row } = opts;
  if (row.provider === "docker") throw new ResizeRefused(DOCKER_RESIZE);
  if (row.provider === "adopted" || row.ramGb === null || row.serverType === null) throw new ResizeRefused(NOT_FOR_ADOPTED);
  const trialing = row.organizationId ? (await billing.planState(row.organizationId)).trialing : false;
  const allowedSizes = row.organizationId ? await resizableSizes(row.organizationId, opts.plan, trialing) : sizesForPlan(opts.plan);
  const location = row.internalZone && isHetznerLocation(row.internalZone) ? row.internalZone : null;
  const currentSize = currentSizeOf(row.ramGb);

  const [diskGb, busy, last, deltaUsdBySize] = await Promise.all([
    currentDiskGb(row),
    busyReason(row.id),
    latestResize(row.id),
    row.organizationId ? billing.resizeDeltaUsd(row.organizationId, row.id) : Promise.resolve({}),
  ]);

  // A box whose location was never recorded (created before locations existed) can still be
  // resized: those are all in Nuremberg, and the catalogue's own order is the right fallback.
  const lookupLocation: HetznerLocation = location ?? "nbg1";
  const { bySize, specs, likelyShortBySize, capacityUnknown } = await resizeCandidatesFor(lookupLocation, allowedSizes);

  return {
    vmId: row.id,
    currentSize,
    currentSizeLabel: sizeLabelOf(row.ramGb),
    currentServerType: row.serverType,
    currentRamGb: row.ramGb,
    currentDiskGb: diskGb,
    location: lookupLocation,
    locationLabel: locationLabel(lookupLocation),
    targets: resizeTargets({
      currentSize,
      currentDiskGb: diskGb,
      allowedSizes,
      candidatesBySize: bySize,
      specs,
      likelyShortBySize,
      deltaUsdBySize,
    }),
    busy,
    capacityUnknown,
    last: last ? resizeView(last) : null,
    trialing,
  };
}

// --- Starting one -------------------------------------------------------------------------------

/**
 * Who runs the resize once it is booked. Inngest in production; a test seam so the DB-backed e2e
 * drives the same steps itself instead of needing an Inngest dev server.
 *
 * `vmResizeRequested.create()` rather than a raw `{ name, data }`: Inngest 4 dropped the
 * client-level event record, so `inngest.send` would accept any name and any payload and a typo
 * would show up only as a run that never happens.
 */
export type ResizeDispatcher = (resizeId: string) => Promise<void>;
let dispatchOverride: ResizeDispatcher | null = null;
export function setResizeDispatcher(fn: ResizeDispatcher | null): void {
  dispatchOverride = fn;
}
async function dispatch(resizeId: string): Promise<void> {
  if (dispatchOverride) return dispatchOverride(resizeId);
  await jobs.send(vmResizeRequested.create({ resizeId }));
}

/**
 * Validate, take the one-at-a-time lock, and hand the work to Inngest.
 *
 * Nothing at the provider is touched here: a request must not hold a lambda open for the ten
 * minutes the copy takes, and a resize that started has to survive the request that asked for it.
 */
export async function startResize(
  actor: Actor,
  input: { vmId: string; size: string; confirmUnpaired?: boolean; confirmName?: string },
  ctx: { organizationId: string; plan: Parameters<typeof sizesForPlan>[0]; /** A tool call: a box that never reported is not asked whether it is locked. */ noProbe?: boolean },
): Promise<{ resizeId: string; toSize: BoxSizeId }> {
  if (!hasPermission(actor.memberRole as MemberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can resize agents" });
  }
  if (!isBoxSizeId(input.size)) throw new ResizeRefused("That isn’t a size we offer.");
  const toSize: BoxSizeId = input.size;

  const row = await db.query.vm.findFirst({
    where: and(eq(vm.id, input.vmId), eq(vm.organizationId, ctx.organizationId)),
  });
  if (!row) throw new ORPCError("NOT_FOUND", { message: "Agent not found" });

  assertResizable(row);
  if (row.ramGb === null || row.serverType === null) throw new ResizeRefused(NOT_FOR_ADOPTED);
  if (!(await resizableSizes(ctx.organizationId, ctx.plan)).includes(toSize)) {
    throw new ResizeRefused(`Your plan does not include the ${boxSize(toSize)?.label ?? toSize} size.`);
  }

  const fromSize = currentSizeOf(row.ramGb);
  if (fromSize === toSize) throw new ResizeRefused("This agent is already that size.");

  const busy = await busyReason(row.id);
  if (busy) throw new ResizeRefused(busy);

  // The disk rule, checked here as well as in the picker: the dialog can be a minute stale and a
  // hand-made RPC call never opened it at all.
  const diskGb = await currentDiskGb(row);
  const location: HetznerLocation = row.internalZone && isHetznerLocation(row.internalZone) ? row.internalZone : "nbg1";
  const { bySize } = await resizeCandidatesFor(location, [toSize]);
  const { usable } = targetTypesFor({ candidates: bySize[toSize] ?? [], currentDiskGb: diskGb });
  if (usable.length === 0) {
    throw new ResizeRefused(
      `This agent’s disk is ${diskGb} GB and no ${boxSize(toSize)?.label ?? toSize} machine has one that big. Hetzner cannot shrink a disk, so this agent cannot be made smaller. Start a new agent from its backup at the size you want.`,
    );
  }

  // Last, when nothing else refuses: a resize powers the server off and on, and an agent whose disk
  // no other box can open would come back locked. Asked first, and done when confirmed.
  await confirmPairing(row, input.confirmUnpaired, input.confirmName, { noProbe: ctx.noProbe });

  const resizeId = cuid();
  try {
    await db.insert(vmResize).values({
      id: resizeId,
      organizationId: ctx.organizationId,
      vmId: row.id,
      status: "running",
      fromSize: fromSize ?? `${row.ramGb}gb`,
      toSize,
      fromServerType: row.serverType,
      fromRamGb: row.ramGb,
      fromDiskGb: diskGb,
      requestedByUserId: actor.userId,
    });
  } catch (error) {
    // The partial unique index. Two tabs, or a double submit: the second one is a refusal.
    if (isUniqueViolation(error)) throw new ResizeRefused("This agent is already being resized.");
    throw error;
  }

  await db.update(vm).set({ status: "resizing", errorMessage: null }).where(eq(vm.id, row.id));

  await emit({
    type: "vm.resize.started",
    organizationId: ctx.organizationId,
    actorUserId: actor.userId,
    payload: { vmId: row.id, name: row.name, from: fromSize, to: toSize, fromServerType: row.serverType },
  });

  try {
    await dispatch(resizeId);
  } catch (error) {
    // Nothing has been done to the box yet, so the honest answer is to un-book it rather than
    // leave an agent sitting in `resizing` with nobody coming for it.
    console.error("[resize] could not hand the resize to Inngest", { resizeId, error });
    await db
      .update(vmResize)
      .set({ status: "failed", error: "The resize couldn’t be started. Nothing was changed.", finishedAt: new Date() })
      .where(eq(vmResize.id, resizeId));
    await db.update(vm).set({ status: row.status }).where(eq(vm.id, row.id));
    throw new ResizeRefused("The resize couldn’t be started. Nothing was changed. Try again in a moment.");
  }
  return { resizeId, toSize };
}

/** Postgres 23505. Shared with `snapshots.server.ts`'s own copy rather than imported, to keep the modules apart. */
function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: string; cause?: { code?: string } })?.code ?? (error as { cause?: { code?: string } })?.cause?.code;
  return code === "23505";
}


// --- The workflow -------------------------------------------------------------------------------

/**
 * `step.run` / `step.sleep`, passed in as functions the way `inngest/snapshot.ts` does — so the
 * DB-backed test drives the exact same code with a plain `await fn()` and a no-op sleep, and no
 * Inngest dev server.
 *
 * **Two rules follow from what a step is, and breaking either is a production-only bug the tests
 * cannot see.**
 *
 * 1. **Nothing may be decided from an error's class across a step boundary.** Inngest serialises a
 *    failed step's error and rethrows a reconstructed `Error` at the call site, so an
 *    `error instanceof HetznerApiError` outside the step is always false — which would have turned
 *    "this type is sold out, try the next one" into "the resize failed". Every step below therefore
 *    **returns** a discriminated result and classifies the error *inside* itself, where its class is
 *    still real. `ResizeFailed` is only ever thrown from the orchestration between steps, so the
 *    throw and the catch are in the same execution.
 * 2. **No step may wait.** A step is one serverless invocation, so every wait is a poll step plus a
 *    `sleep` step, never a `setTimeout` loop inside one. Including the rollback, which is the path
 *    that matters most: the box is down while it runs.
 */
export type RunStep = <T>(id: string, fn: () => Promise<T>) => Promise<T>;
export type SleepStep = (id: string, ms: number) => Promise<void>;

export type ResizeOutcome = {
  status: "done" | "failed" | "skipped";
  toServerType?: string | null;
  rolledBack?: boolean;
  error?: string | null;
  downtimeSeconds?: number | null;
};

/**
 * Thrown by the orchestration — never from inside a `run()` callback — to mean "stop, put the box
 * back, and say this to the customer".
 */
class ResizeFailed extends Error {
  /** True when the type has already changed, so there is something to undo. */
  readonly changed: boolean;
  /**
   * The type Hetzner had been asked for when it went wrong. Needed because a failure *after* the
   * migration started never gets to return it, and without it a rollback that really happened
   * would be recorded as "nothing changed".
   */
  readonly attempted: ServerTypeName | null;
  constructor(message: string, changed: boolean, attempted: ServerTypeName | null = null) {
    super(message);
    this.changed = changed;
    this.attempted = attempted;
  }
}

/** A hard ceiling on polls, so a bug in the clock arithmetic cannot loop forever. */
const MAX_POLLS = 250;

/**
 * Wait for something, asking every `POLL_MS`, until `budgetMs` of **real time** has passed.
 *
 * A deadline and not an attempt count, because the two are not the same number: `getVmStatus` takes
 * up to `CONTROL_TIMEOUT_MS` (15 s) to give up, and giving up is the normal answer for most of the
 * wait for OpenClaw. Counting attempts would have made a "12 minute" budget mean up to 48 minutes of
 * an agent sitting in `resizing` with every control disabled.
 *
 * The clock is read **inside** steps so it survives a replay: Inngest re-executes the function body
 * against memoised step results, and a bare `Date.now()` in the loop condition would give a
 * different answer each time.
 */
async function pollFor<T>(
  opts: { id: string; budgetMs: number; run: RunStep; sleep: SleepStep },
  /** The answer once there is one, or `null` to keep waiting. */
  check: () => Promise<T | null>,
): Promise<T | null> {
  const startedAt = await opts.run(`${opts.id}-clock`, async () => Date.now());
  for (let i = 0; i < MAX_POLLS; i++) {
    const tick = await opts.run(`${opts.id}-${i}`, async () => ({ value: await check(), at: Date.now() }));
    if (tick.value !== null) return tick.value;
    if (tick.at - startedAt >= opts.budgetMs) return null;
    await opts.sleep(`${opts.id}-wait-${i}`, POLL_MS);
  }
  return null;
}

/**
 * The boolean case of `pollFor`.
 *
 * **The answer comes back through the step's return value, never through a variable the callback
 * closes over.** Inngest re-invokes the function and replays memoised steps *without running their
 * callbacks again*, so anything a callback assigns to an outer variable is simply not there on the
 * replay — which is how a `change_type` that Hetzner had already completed successfully was read as
 * a failure and rolled back. Measured on a real box, 2026-09-29: both `change_server_type` actions
 * came back `success` in Hetzner's own action log while the workflow undid the second one.
 */
async function until(
  opts: { id: string; budgetMs: number; run: RunStep; sleep: SleepStep },
  check: () => Promise<boolean>,
): Promise<boolean> {
  return (await pollFor<true>(opts, async () => ((await check()) ? true : null))) === true;
}

/** Is the server off / running / gone? One step's worth of work, and the only Hetzner read we poll. */
async function statusIs(serverId: number, want: "off" | "running"): Promise<boolean> {
  const facts = await serverFacts(serverId);
  return facts !== "missing" && facts.status === want;
}

/**
 * What one `change_type` attempt did. A value and not an exception, because this crosses a step
 * boundary — see the note on `RunStep`.
 */
type ChangeAttempt =
  | { outcome: "accepted"; actionId: number }
  | { outcome: "refused"; message: string }
  | { outcome: "failed"; message: string };

/**
 * Change the type, trying the tier's candidates in order and stopping at the first Hetzner accepts.
 *
 * The same shape as `createServerForSize`, and for the same reason: Hetzner's availability metadata
 * is not trustworthy enough to pick from, so asking is the only way to know. Two refusals mean "not
 * this type, here, now" and move to the next candidate — 412 `resource_unavailable` (sold out) and
 * the 422 `invalid_server_type` a resize gets where a create would get "unsupported location for
 * server type". Anything else is a bug in our request and is not swallowed.
 *
 * `isTypeRefusedHere` is called **inside** the step, where the error is still a `HetznerApiError`.
 */
async function changeTypeAcrossCandidates(opts: {
  serverId: number;
  candidates: ServerTypeName[];
  run: RunStep;
  sleep: SleepStep;
}): Promise<ServerTypeName> {
  for (const [i, serverType] of opts.candidates.entries()) {
    const attempt = await opts.run(`change-type-${i}`, async (): Promise<ChangeAttempt> => {
      try {
        const action = await changeServerType({ serverId: opts.serverId, serverType, upgradeDisk: false });
        if (action.status === "error") return { outcome: "failed", message: action.error?.message ?? "Hetzner refused the change" };
        return { outcome: "accepted", actionId: action.id };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isTypeRefusedHere(error)) return { outcome: "refused", message };
        return { outcome: "failed", message };
      }
    });

    if (attempt.outcome === "refused") {
      console.warn(`[resize] ${serverType} refused here, trying the next candidate`, attempt.message);
      continue;
    }
    if (attempt.outcome === "failed") {
      // Not a stock problem: a real error from a server that is already powered off and untouched.
      console.error(`[resize] ${serverType} failed for a reason that is not stock`, attempt.message);
      throw new ResizeFailed("Hetzner couldn’t change this machine’s size, so nothing was changed.", false);
    }

    // Following the action is separate from starting it: once Hetzner has taken the request the
    // disk copy is under way, so a failure here is a real failure and not a reason to try another
    // type on a server that is already being migrated.
    const poll = await pollChangeType({ id: `change-type-${i}-poll`, actionId: attempt.actionId, run: opts.run, sleep: opts.sleep });
    if (poll === "error") throw new ResizeFailed("Hetzner couldn’t change this machine’s size.", true, serverType);
    if (poll === "timeout") throw new ResizeFailed("Hetzner was still copying the disk after ten minutes.", true, serverType);
    return serverType;
  }
  throw new ResizeFailed(
    "Hetzner has none of these machines free right now. Nothing changed and your agent is coming back up at its old size.",
    false,
  );
}

/** Follow one `change_type` action. Its verdict rides the step's return value, never a closure. */
async function pollChangeType(opts: { id: string; actionId: number; run: RunStep; sleep: SleepStep }): Promise<"success" | "error" | "timeout"> {
  const verdict = await pollFor<"success" | "error">(
    { id: opts.id, budgetMs: CHANGE_TYPE_MS, run: opts.run, sleep: opts.sleep },
    async () => {
      const action = await getAction(opts.actionId);
      if (action.status === "running") return null;
      return action.status === "success" ? "success" : "error";
    },
  );
  return verdict ?? "timeout";
}

/**
 * A refusal that means "try the next candidate": the box is untouched, so moving on is safe.
 *
 * `resource_unavailable` is the create path's own sold-out answer and means the same thing here.
 * `invalid_server_type` is the resize-specific one, documented on the endpoint as *"The server type
 * does not fit for the given server or is deprecated"* — which covers both a type that is not sold
 * in this location and one whose disk is too small, and neither is a reason to give up on the size.
 *
 * **Only ever called from inside a step.** See the note on `RunStep`.
 */
export function isTypeRefusedHere(error: unknown): boolean {
  if (isUnbuildableHere(error)) return true;
  return error instanceof HetznerApiError && error.code === "invalid_server_type";
}

/**
 * The whole resize, from a `vm_resize` row that is still `running`.
 *
 * Idempotent at the top: a row that has already settled returns `skipped`, so an Inngest retry, a
 * duplicated event and the stuck-resize sweep all do nothing rather than shutting a box down twice.
 */
export async function runResize(resizeId: string, run: RunStep, sleep: SleepStep): Promise<ResizeOutcome> {
  const loaded = await run("load", async () => {
    const resize = await db.query.vmResize.findFirst({ where: eq(vmResize.id, resizeId) });
    if (!resize || resize.status !== "running") return null;
    const row = await db.query.vm.findFirst({ where: eq(vm.id, resize.vmId) });
    if (!row) return null;
    return { resize, row };
  });
  if (!loaded) return { status: "skipped" };
  const { resize, row } = loaded;
  const serverId = row.hetznerServerId;
  if (serverId == null) {
    const message = "This agent has no server to resize.";
    await settle({ resize, row, serverId: null, run, error: message });
    return { status: "failed", error: message };
  }

  const downSince = await run("down-since", async () => Date.now());
  let landedOn: ServerTypeName | null = null;

  try {
    // 1. Ask the box to close down properly. ACPI only reports that the request was *sent*, so the
    //    server's own status is what is waited on.
    await run("shutdown", async () => {
      await shutdownServer(serverId);
      return null;
    });
    const stoppedGracefully = await until({ id: "await-off", budgetMs: GRACEFUL_SHUTDOWN_MS, run, sleep }, () =>
      statusIs(serverId, "off"),
    );

    // 2. Cut the power if it did not. A container that was not closed cleanly is not a problem — it
    //    is a journalled filesystem and the key comes back from the firewall — but a box that
    //    ignores ACPI would otherwise stall the resize for good.
    if (!stoppedGracefully) {
      console.warn("[resize] ACPI shutdown did not take; cutting the power", { vmId: row.id });
      await run("poweroff", async () => {
        await powerOffServer(serverId);
        return null;
      });
      const off = await until({ id: "await-off-hard", budgetMs: POWER_OFF_MS, run, sleep }, () => statusIs(serverId, "off"));
      if (!off) throw new ResizeFailed("This agent would not shut down, so nothing was changed.", false);
    }

    // 3. The type itself. `upgrade_disk: false` — the disk is never touched, which is what keeps
    //    this reversible.
    const candidates = await run("candidates", async () => {
      const location: HetznerLocation = row.internalZone && isHetznerLocation(row.internalZone) ? row.internalZone : "nbg1";
      const { bySize } = await resizeCandidatesFor(location, [resize.toSize as BoxSizeId]);
      const { usable } = targetTypesFor({
        candidates: bySize[resize.toSize as BoxSizeId] ?? [],
        currentDiskGb: resize.fromDiskGb ?? 0,
      });
      return usable;
    });
    if (candidates.length === 0) {
      throw new ResizeFailed("No machine of that size can take this agent’s disk. Nothing was changed.", false);
    }
    landedOn = await changeTypeAcrossCandidates({ serverId, candidates, run, sleep });

    // 4. Back on.
    await run("poweron", async () => {
      await powerOnServer(serverId);
      return null;
    });
    const booted = await until({ id: "await-running", budgetMs: POWER_OFF_MS, run, sleep }, () => statusIs(serverId, "running"));
    if (!booted) throw new ResizeFailed("The machine didn’t come back on after the change.", true);

    // 5. Wait for the box itself: the firewall unlocks its disk on its own beat, then OpenClaw
    //    starts. `GET /status` over the box's own hostname is the only thing that proves all of it.
    const answering = await until({ id: "await-openclaw", budgetMs: BACK_UP_MS, run, sleep }, async () => {
      try {
        const status = await getVmStatus(row);
        return status.active === true;
      } catch {
        // Expected for most of the wait: no route, no certificate, disk still locked.
        return false;
      }
    });

    if (!answering) {
      /**
       * The awkward one, and it is deliberately NOT a rollback.
       *
       * The machine is up and it is the size that was asked for; the disk was never touched. What
       * has not happened is OpenClaw answering — most often because the organisation's firewall is
       * itself down, so the encrypted container has nobody to unlock it. Changing the type back
       * would cost another few minutes of downtime, would not fix that, and would leave the console
       * claiming a size the box no longer is.
       *
       * So: the box is handed back to the ordinary controls and `settle` records what it actually
       * is, the bill follows the machine, and the failure says which half did not happen.
       */
      const message =
        "The machine is now the new size and is running, but OpenClaw hasn’t answered yet. The likely cause: your firewall is down and the disk hasn’t been unlocked. Nothing was lost. Check the agent in a few minutes.";
      const out = await settle({ resize, row, serverId, run, changedTo: landedOn, error: message, downSince });
      return { status: "failed", error: message, toServerType: out.serverType, rolledBack: false };
    }

    const out = await settle({ resize, row, serverId, run, changedTo: landedOn, downSince });
    return { status: "done", toServerType: out.serverType, downtimeSeconds: out.downtimeSeconds };
  } catch (error) {
    // `instanceof` holds here: `ResizeFailed` is only ever thrown by the orchestration above, never
    // from inside a step. Anything else arrived through a step boundary and has lost its class, so
    // it is treated as an unexpected failure and rolled back if the type had already moved.
    const failed = error instanceof ResizeFailed;
    const message = failed ? (error as ResizeFailed).message : "This agent couldn’t be resized.";
    if (!failed) console.error("[resize] unexpected failure", { resizeId, error });
    // What the machine may have become before it went wrong, so `settle` can tell a real rollback
    // from a resize that never moved.
    const attempted = landedOn ?? (failed ? (error as ResizeFailed).attempted : null);

    if ((failed && (error as ResizeFailed).changed) || landedOn !== null) {
      await rollback({ serverId, resize, vmId: row.id, run, sleep });
    } else {
      // Nothing was changed, but the box is off: it was shut down before the attempt.
      await run("poweron-after-refusal", async () => {
        await powerOnServer(serverId).catch((e) => console.error("[resize] could not power the machine back on", { vmId: row.id, e }));
        return null;
      });
      await until({ id: "await-running-after-refusal", budgetMs: POWER_OFF_MS, run, sleep }, () => statusIs(serverId, "running"));
    }

    const out = await settle({ resize, row, serverId, run, changedTo: attempted, error: message, downSince });
    // Reported from what the machine actually is now, not from what we intended: a revert that
    // itself failed must not be announced as "it is back at its old size".
    return { status: "failed", error: message, rolledBack: out.rolledBack, toServerType: out.serverType };
  }
}

/**
 * Put the box back the way it was: its old type if the type had changed, powered on either way.
 *
 * Best effort by construction — it is the path taken because something already went wrong — but it
 * runs every part it can rather than stopping at the first problem, because "powered on" is the one
 * that matters most to the person whose agent this is. It never decides the outcome: `settle` reads
 * the server afterwards and records what is actually true.
 *
 * Stepped and slept like the rest, because it is the path on which the box is down. An earlier
 * version busy-waited for up to eleven minutes inside a single step, which on Vercel is a killed
 * invocation and, with no retries, an agent left in `resizing` for good.
 */
async function rollback(opts: {
  serverId: number;
  resize: ResizeRow;
  vmId: string;
  run: RunStep;
  sleep: SleepStep;
}): Promise<void> {
  const { serverId, run, sleep } = opts;
  const back = opts.resize.fromServerType;
  if (isCandidateServerType(back)) {
    await run("rollback-poweroff", async () => {
      const facts = await serverFacts(serverId);
      if (facts !== "missing" && facts.status !== "off") await powerOffServer(serverId).catch(() => {});
      return null;
    });
    await until({ id: "rollback-await-off", budgetMs: POWER_OFF_MS, run, sleep }, () => statusIs(serverId, "off"));

    const started = await run("rollback-change-type", async () => {
      try {
        const action = await changeServerType({ serverId, serverType: back, upgradeDisk: false });
        return { actionId: action.status === "error" ? null : action.id };
      } catch (error) {
        console.error("[resize] could not put the machine back on its old type", { vmId: opts.vmId, error });
        return { actionId: null };
      }
    });
    if (started.actionId !== null) {
      await pollChangeType({ id: "rollback-await-type", actionId: started.actionId, run, sleep });
    }
  }

  await run("rollback-poweron", async () => {
    await powerOnServer(serverId).catch((error) => console.error("[resize] could not power the machine back on", { vmId: opts.vmId, error }));
    return null;
  });
  await until({ id: "rollback-await-running", budgetMs: POWER_OFF_MS, run, sleep }, () => statusIs(serverId, "running"));
}

/**
 * Write the outcome — **from what the server actually is**, not from what we meant it to be.
 *
 * An earlier version took its facts from the intent (the type we asked for, the status we hoped
 * for) and was wrong in exactly the cases that matter: a revert that itself failed would have been
 * announced as "it is back at its old size" while the machine was still the new one, with the bill
 * and the console both following the announcement rather than the machine. So one Hetzner read
 * decides all of it.
 *
 * The one thing the read cannot tell us is whether the type ever moved — a box back on its old type
 * looks identical whether it never left or left and was put back — so `changedTo` is passed in.
 *
 * The order of the writes is not arbitrary either: `billing.syncAgentBilling` counts Large agents off
 * `vm.ram_gb`, so the row has to carry the real memory before the Stripe quantity is recalculated.
 */
async function settle(opts: {
  resize: ResizeRow;
  row: VmRow;
  serverId: number | null;
  run: RunStep;
  /** The type Hetzner actually accepted during this resize, or null if none was. */
  changedTo?: ServerTypeName | null;
  /** Absent on success. */
  error?: string;
  downSince?: number;
}): Promise<{ serverType: string | null; rolledBack: boolean; downtimeSeconds: number | null }> {
  return opts.run("settle", async () => {
    const { resize, row } = opts;
    const facts = opts.serverId != null ? await serverFacts(opts.serverId) : "missing";
    const live = facts === "missing" ? null : facts;

    // What the machine is NOW. A type outside the catalogue (which should not happen) is left
    // alone rather than written into an enum column that cannot hold it.
    const serverType = live && isCandidateServerType(live.serverType) ? live.serverType : null;
    const changedTo = opts.changedTo ?? null;
    // "Put back": the type did move, and the machine is on its old one again. A revert that itself
    // failed is therefore not reported as a rollback — the console and the bill follow the machine.
    const rolledBack = Boolean(opts.error) && changedTo !== null && serverType === resize.fromServerType;
    const downtimeSeconds = opts.downSince ? Math.round((Date.now() - opts.downSince) / 1000) : null;

    await db
      .update(vmResize)
      .set({
        status: opts.error ? "failed" : "done",
        error: opts.error ?? null,
        rolledBack,
        // The type Hetzner accepted, whether or not it was later put back. What the box is NOW is
        // `vm.server_type`, written below.
        toServerType: changedTo ?? (serverType !== resize.fromServerType ? serverType : null),
        downtimeSeconds,
        finishedAt: new Date(),
      })
      .where(eq(vmResize.id, resize.id));

    const ramGb = live?.ramGb && live.ramGb > 0 ? live.ramGb : row.ramGb;
    await db
      .update(vm)
      .set({
        // The real power state. A rollback whose power-on failed leaves a box that is off, and a
        // console showing it as running with every control enabled would be a lie.
        status: live?.status === "running" ? "running" : "off",
        ...(serverType ? { serverType, ramGb } : {}),
        // The disk never moves, so this only ever confirms it — and fills it in for a box that had
        // never had one measured.
        ...(live?.diskGb ? { diskGb: live.diskGb } : {}),
      })
      .where(eq(vm.id, row.id));

    // The brain's page names its size from its own row: keep it in step with the machine.
    if (row.role === "gbrain" && serverType) {
      const size = currentSizeOf(ramGb);
      if (size) await db.update(brain).set({ size }).where(eq(brain.vmId, row.id));
    }

    // Only when the memory the org is billed on actually changed. A failed resize that came back on
    // its old type changes no quantity, and calling Stripe for nothing is a write on somebody's
    // subscription.
    if (ramGb !== row.ramGb) await billing.syncAgentBilling(row.organizationId);

    await emit({
      type: opts.error ? "vm.resize.failed" : "vm.resize.done",
      organizationId: row.organizationId,
      actorUserId: resize.requestedByUserId,
      payload: {
        vmId: row.id,
        name: row.name,
        from: resize.fromSize,
        to: resize.toSize,
        serverType: serverType ?? resize.fromServerType,
        rolledBack,
        downtimeSeconds,
        error: opts.error ?? null,
      },
    });

    return { serverType, rolledBack, downtimeSeconds };
  });
}

/**
 * How long a resize may be `running` before nobody is coming for it.
 *
 * The sum of every budget above is about 26 minutes; this is comfortably past that, so a sweep
 * never races a resize that is merely slow.
 */
export const RESIZE_STUCK_MS = 45 * 60 * 1000;

/**
 * Resizes nobody finished, put right.
 *
 * Without this, one lost invocation — a deploy mid-run, a step that timed out, an Inngest outage —
 * leaves the agent at `status = "resizing"` with every control disabled *and* leaves the
 * `vm_resize` row `running`, which the partial unique index then uses to refuse every future resize
 * of that agent, for good, with no way out from the console. `pollStuckSnapshots` /
 * `finishStuckTeardowns` exist for exactly this reason on the snapshot side.
 *
 * It does not try to continue the resize: it reads what the machine actually is, writes that down,
 * powers it on if it is off, and closes the row. Whatever the machine ended up as, the console and
 * the bill now agree with it, and the customer can resize again.
 */
export async function finishStuckResizes(now = new Date()): Promise<{ settled: number }> {
  const stuck = await db.query.vmResize.findMany({
    where: and(eq(vmResize.status, "running"), lt(vmResize.startedAt, new Date(now.getTime() - RESIZE_STUCK_MS))),
    limit: 50,
  });

  let settled = 0;
  for (const resize of stuck) {
    try {
      const row = await db.query.vm.findFirst({ where: eq(vm.id, resize.vmId) });
      if (!row) {
        await db.update(vmResize).set({ status: "failed", error: "The agent was deleted.", finishedAt: now }).where(eq(vmResize.id, resize.id));
        settled++;
        continue;
      }
      if (row.hetznerServerId != null) {
        // On, whatever happened: an agent left powered off by a resize nobody finished is the worst
        // state to be in, and powering on a server that is already on is a no-op at Hetzner.
        const facts = await serverFacts(row.hetznerServerId);
        if (facts !== "missing" && facts.status !== "running") await powerOnServer(row.hetznerServerId).catch(() => {});
      }
      await settle({
        resize,
        row,
        serverId: row.hetznerServerId,
        run: (_id, fn) => fn(),
        changedTo: isCandidateServerType(resize.toServerType ?? "") ? (resize.toServerType as ServerTypeName) : null,
        error: "We lost track of this resize. Your agent is running at the size shown here; nothing was lost, and you can try again.",
      });
      settled++;
    } catch (error) {
      console.error("[resize] could not settle a stuck resize", { resizeId: resize.id, error });
    }
  }
  return { settled };
}

/** What the confirm step says the bill will do. Re-exported so the dialog and the RPC share it. */
export { billingDeltaLabel, monthlyDeltaUsd };
