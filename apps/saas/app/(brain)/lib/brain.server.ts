import "server-only";
import { billingRules } from "@/lib/billing/rules";
import { billing, CouponZoneError, type BillableBox, type PlanSlug, type TrialCharge, type TrialPaymentApi } from "@/lib/billing/server";
import { ORPCError } from "@orpc/server";
import { and, desc, eq, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { brain, brainConnection, brainStat } from "@/lib/db/schema/brain";
import { BRAIN_CHAT_MODELS, BRAIN_DEFAULT_MODEL, BRAIN_MODEL_LABEL, brainNightUsd, isBrainModel } from "./brain-models";
import { backup } from "@/lib/db/schema/backups";
import { queueBrainDisconnect } from "./brain-connections.server";
import { vm } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { emit } from "@/lib/events";
import { BOX_SIZES, sizesForPlan } from "@/app/(vm)/lib/box-sizes";
import { ProvisioningError } from "@/app/(vm)/lib/provisioning-error";
import { callVmAgent, getVmStatus, SERVICE_ACTION_TIMEOUT_MS, type VmOpenClawResponse } from "@/app/(vm)/lib/vm-command";
import { openLink } from "@/app/(vm)/lib/open-link.server";
import { hardRebootBox, type HardRebootDeps } from "@/app/(vm)/lib/hard-reboot.server";
import { recordVmSoftware } from "@/app/(vm)/lib/software.server";
import { parseBoxSoftware } from "@/app/(vm)/lib/software.schema";
import { BRAIN_CLIENTS_FEATURE, type BrainAction, type BrainBoxStatus, type BrainSizeId, type BrainView } from "./brain.schema";
import { brainClientsView, brainMcpUrl } from "./brain-clients.server";
import { TRIAL_END_MESSAGES, TrialEndError, trialMayHaveEnded } from "@/lib/billing/trial-end-failure";
import { brainAgentsView, changeView, openBrainChange } from "./brain-connections.server";

/**
 * The organization's brain, for the console (docs/plans/gbrain.md §7).
 *
 * Creating and deleting happen inline in the request, as an agent's do: both are a Hetzner call or
 * two, and the page polls the box's own row for the minutes of setup that follow. Nothing here holds
 * a secret or talks to GBrain; the box's vm-agent is the only thing on the far side.
 */

/** What each size is for, on a brain. Measured: 1,000 pages peaked at 860 MB for the whole box. */
const SIZE_BLURB: Record<BrainSizeId, string> = {
  small: "Tens of thousands of pages. Right for most organizations.",
  standard: "Hundreds of thousands of pages, or heavy nightly work.",
  large: "The largest brains, or several agents searching at once.",
};

/** A machine still `creating` after this long was left by a request that died; it may be deleted. */
const CREATE_ABANDONED_MS = 10 * 60_000;

/** How long the page waits for the box to say how GBrain is doing before it shows "not responding". */
const LIVE_STATUS_TIMEOUT_MS = 4_000;

export type BrainActor = { userId: string; memberRole: string };

export type BrainDeps = {
  /** The plan, when a test wants to set it. Defaults to the organization's subscription. */
  plan?: () => Promise<PlanSlug | null>;
  /** Ask the box's vm-agent something. Tests stub it; production goes to the box's hostname. */
  call?: (box: typeof vm.$inferSelect, path: string, method: "GET" | "POST", timeoutMs: number) => Promise<unknown>;
  /** Create the box. Production is `provisionGbrainBox`: a live Hetzner call. */
  provision?: (input: { organizationId: string; size: BrainSizeId; brainId: string }) => Promise<typeof vm.$inferSelect>;
  /** Delete the box and let the firewall know. Production is `teardownGbrainBox` + the idle check. */
  teardown?: (box: typeof vm.$inferSelect) => Promise<void>;
  /** The Stripe calls that end a trial. Tests pass a fake; production goes to Stripe. */
  stripe?: TrialPaymentApi;
  /** Bring the subscription's items in line after a create. Production is `billing.syncAgentBilling`. */
  syncBilling?: (organizationId: string) => Promise<void>;
};

const defaultCall: NonNullable<BrainDeps["call"]> = (box, path, method, timeoutMs) => callVmAgent(box, path, method, timeoutMs);

async function defaultProvision(input: { organizationId: string; size: BrainSizeId; brainId: string }) {
  const { provisionGbrainBox } = await import("@/app/(vm)/lib/provisioning");
  return provisionGbrainBox(input);
}

async function defaultTeardown(box: typeof vm.$inferSelect) {
  const { teardownGbrainBox, teardownOrgMitmBoxIfIdle } = await import("@/app/(vm)/lib/provisioning");
  await teardownGbrainBox(box);
  // Kept, never torn down from here: whoever deletes a brain did not ask to lose the firewall. With
  // no agent left either, it is stamped idle and the Firewall page offers "Tear it down now".
  await teardownOrgMitmBoxIfIdle(box.organizationId, { keep: true });
}

function canManage(memberRole: string): boolean {
  return hasPermission(memberRole as MemberRole, "manageAgents");
}

function assertCanManage(actor: BrainActor, what: string): void {
  if (!canManage(actor.memberRole)) {
    throw new ORPCError("FORBIDDEN", { message: `Only owners and admins can ${what} the brain.` });
  }
}

/**
 * The plan, and whether the organization is in its 14-day free trial (with its end). A test that sets
 * the plan is never in the trial.
 */
async function planAndTrial(organizationId: string, deps: BrainDeps): Promise<{ plan: PlanSlug | null; trial: { endsAt: Date | null } | null }> {
  if (deps.plan) return { plan: await deps.plan(), trial: null };
  const state = await billing.planState(organizationId);
  if (!state.trialing) return { plan: state.plan, trial: null };
  const sub = await billing.currentSubscription(organizationId);
  return { plan: state.plan, trial: { endsAt: sub?.trialEnd ?? null } };
}

async function findFirewall(organizationId: string) {
  return db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), ne(vm.status, "deleting")),
    columns: { id: true, internalZone: true, zone: true },
  });
}

const NO_FIREWALL = "Create an agent first. The brain runs next to your firewall, and your organization has none yet.";

/** The refusal for a create during the trial that did not say to end it. The page asks first; a tool must pass `endTrial`. */
export const TRIAL_BRAIN_REFUSAL =
  "The brain isn’t part of the free trial. Adding it ends your trial now and charges the card on file for the Solo plan, your agent and the brain.";

/** The brain's box as billing will count it, next to the firewall. */
async function brainBoxToBill(organizationId: string, size: BrainSizeId) {
  const firewall = await findFirewall(organizationId);
  if (!firewall) throw new ORPCError("PRECONDITION_FAILED", { message: NO_FIREWALL });
  return billing.draftBrainBox(size, { location: firewall.internalZone, zone: firewall.zone });
}

/** Only owners and admins may end a trial: it charges the card (`manageBilling`). */
function assertCanBill(actor: BrainActor): void {
  if (!hasPermission(actor.memberRole as MemberRole, "manageBilling")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can end the free trial." });
  }
}

/**
 * What adding the brain charges today during the free trial: Stripe's preview of the invoice that
 * ending the trial makes, with the brain's lines on it. Null when the organization is not in the
 * trial (the brain is then simply added to the next bill).
 */
export async function runBrainTrialCharge(
  organizationId: string,
  actor: BrainActor,
  input: { size: BrainSizeId },
  deps: BrainDeps = {},
): Promise<TrialCharge | null> {
  assertCanManage(actor, "create");
  const { plan, trial } = await planAndTrial(organizationId, deps);
  if (!billingRules.allowsBrain(plan)) throw new ORPCError("FORBIDDEN", { message: "The brain isn’t available on your plan." });
  if (!sizesForPlan(plan).includes(input.size)) throw new ORPCError("FORBIDDEN", { message: "Your plan doesn’t include that size." });
  if (!trial) return null;
  assertCanBill(actor);
  const box = await brainBoxToBill(organizationId, input.size);
  try {
    return await billing.previewTrialEnd(organizationId, [box], deps.stripe);
  } catch (error) {
    if (error instanceof TrialEndError) throw new ORPCError("PRECONDITION_FAILED", { message: error.message });
    console.error("[brain] trial charge preview failed", { organizationId, error });
    throw new ORPCError("BAD_GATEWAY", { message: "Couldn’t work out the charge. Try again in a minute.", cause: error });
  }
}

async function findBrain(organizationId: string) {
  return db.query.brain.findFirst({ where: eq(brain.organizationId, organizationId) });
}

async function findBox(organizationId: string, vmId: string | null) {
  if (!vmId) return null;
  return (
    (await db.query.vm.findFirst({
      where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId), eq(vm.role, "gbrain")),
    })) ?? null
  );
}

/** Everything the Brain page shows. Asks the box live, once, and only when it is meant to be up. */
export async function runGetBrain(organizationId: string, memberRole: string, deps: BrainDeps = {}): Promise<BrainView> {
  const { plan, trial } = await planAndTrial(organizationId, deps);
  const allowed = new Set(sizesForPlan(plan));
  const [row, firewall] = await Promise.all([findBrain(organizationId), findFirewall(organizationId)]);
  const view: BrainView = {
    entitled: billingRules.allowsBrain(plan),
    canManage: canManage(memberRole),
    hasFirewall: !!firewall,
    trial: trial ? { endsAt: trial.endsAt?.toISOString() ?? null } : null,
    sizes: BOX_SIZES.map((s) => ({ id: s.id, label: s.label, ramGb: s.ramGb, blurb: SIZE_BLURB[s.id], allowed: allowed.has(s.id) })),
    brain: null,
  };
  if (!row) return view;

  const box = await findBox(organizationId, row.vmId);
  let service: { active: boolean; status: string } | null = null;
  let features: string[] | null = box?.software?.features ?? null;
  // A locked disk means the vm-agent is not running (it waits for the container), so there is no
  // one to ask; the disk state on the row is the whole answer then.
  if (box && box.status === "running" && box.diskState !== "locked") {
    try {
      const res = (await (deps.call ?? defaultCall)(box, "/status", "GET", LIVE_STATUS_TIMEOUT_MS)) as VmOpenClawResponse;
      service = { active: !!res.active, status: String(res.status ?? "unknown") };
      // What the brain can do, for its Open: `open_v1` appears once the firewall has told it where
      // it is, which is after boot, so the /ready record alone would keep saying "update".
      await recordVmSoftware(box, (res as { software?: unknown }).software).catch(() => undefined);
      const live = parseBoxSoftware((res as { software?: unknown }).software)?.features;
      if (live) features = live;
    } catch {
      service = null;
    }
  }
  const now = new Date();
  const [agents, change, clients, stat] = await Promise.all([
    brainAgentsView(organizationId, row.id),
    openBrainChange(row.id, now),
    brainClientsView(organizationId, row.id, box?.id ?? null, now),
    row.vmId
      ? db.query.brainStat.findFirst({ where: and(eq(brainStat.organizationId, organizationId), eq(brainStat.boxId, row.vmId)), orderBy: desc(brainStat.ts), columns: { pageCount: true } })
      : undefined,
  ]);
  const pageCount = stat?.pageCount ?? null;
  view.brain = {
    id: row.id,
    name: row.name,
    size: row.size,
    createdAt: row.createdAt.toISOString(),
    box: box
      ? {
          id: box.id,
          status: box.status as BrainBoxStatus,
          errorMessage: box.errorMessage ?? null,
          setup: box.provision ? { stage: box.provision.stage, task: box.provision.task ?? null, at: box.provision.at } : null,
          service,
          disk: box.diskState,
          pages: box.software?.features?.includes("brain_pages") === true,
        }
      : null,
    agents,
    clients,
    mcpUrl: box && features?.includes(BRAIN_CLIENTS_FEATURE) ? brainMcpUrl(box) : null,
    change: change ? changeView(change, now) : null,
    model: isBrainModel(row.model) ? row.model : BRAIN_DEFAULT_MODEL,
    models: BRAIN_CHAT_MODELS.map((id) => ({ id, label: BRAIN_MODEL_LABEL[id], nightUsd: brainNightUsd(id, pageCount) })),
    pageCount,
  };
  return view;
}

/**
 * Create the organization's brain. Refused without the plan, without a firewall, with a size the plan
 * does not allow, or when one exists — each with a sentence the page can show as it is.
 *
 * During the 14-day free trial, which does not include the brain, it is refused unless `endTrial` is
 * true. Then the trial is ended in Stripe and the brain's lines added in one update, paid on the card
 * on file before the machine is created (`billing.endTrialNow`). A declined card, or one that needs the bank's
 * confirmation, leaves the trial running and creates nothing.
 *
 * The brain row is claimed before anything is charged, so a second press (a double click, a retry, a
 * second tab) is refused as "already has a brain" and never reaches Stripe.
 */
export async function runCreateBrain(
  organizationId: string,
  actor: BrainActor,
  input: { size: BrainSizeId; endTrial?: boolean },
  deps: BrainDeps = {},
): Promise<{ id: string; vmId: string; endedTrial: boolean }> {
  assertCanManage(actor, "create");
  // The free trial's card check: nothing is created while it holds the organization back. A test
  // that sets the plan has no subscription to check.
  if (!deps.plan) await billing.assertNoProvisionHold(organizationId);
  const { plan, trial } = await planAndTrial(organizationId, deps);
  if (!billingRules.allowsBrain(plan)) {
    throw new ORPCError("FORBIDDEN", { message: "The brain isn’t available on your plan." });
  }
  if (!sizesForPlan(plan).includes(input.size)) {
    throw new ORPCError("FORBIDDEN", { message: "Your plan doesn’t include that size." });
  }
  // The brain goes next to the firewall, so the firewall's city is its city. A running coupon offer
  // may cover other cities only (`billing.assertCouponZone`, the check every create path shares). With no
  // firewall, provisioning refuses and says so.
  const firewall = await findFirewall(organizationId);
  try {
    if (firewall) await billing.assertCouponZone(organizationId, [firewall.internalZone]);
  } catch (error) {
    if (error instanceof CouponZoneError) throw new ORPCError("FORBIDDEN", { message: error.message, cause: error });
    throw error;
  }
  // The brain is a paid extra, and the trial bills nothing: adding it ends the trial, which the person
  // must have said yes to.
  let billBox: BillableBox | null = null;
  if (trial) {
    if (!input.endTrial) throw new ORPCError("PRECONDITION_FAILED", { message: TRIAL_BRAIN_REFUSAL });
    assertCanBill(actor);
    billBox = await brainBoxToBill(organizationId, input.size);
  }

  // The claim. `brain_one_per_org` decides a race between two people pressing Create at once.
  const id = cuid();
  try {
    await db.insert(brain).values({ id, organizationId, size: input.size, createdByUserId: actor.userId });
  } catch (error) {
    if (await findBrain(organizationId)) throw new ORPCError("CONFLICT", { message: "This organization already has a brain." });
    throw new Error("Failed to create the brain", { cause: error });
  }

  let endedTrial = false;
  if (billBox) {
    try {
      // Keyed on this claim: Stripe answers a retry of the same request with the same result.
      endedTrial = (await billing.endTrialNow(organizationId, [billBox], { idempotencyKey: `brain-trial-end:${id}`, reason: "brain", actorUserId: actor.userId }, deps.stripe)) === "ended";
    } catch (error) {
      await db.delete(brain).where(eq(brain.id, id));
      if (error instanceof TrialEndError) {
        // The trial may have ended with the brain's lines on it: with no brain, the sync takes them off again.
        if (trialMayHaveEnded(error.reason)) await (deps.syncBilling ?? billing.syncAgentBilling)(organizationId);
        throw new ORPCError("PAYMENT_REQUIRED", { status: 402, message: error.message, data: { reason: error.reason }, cause: error });
      }
      // Something of ours failed (the database, the lock) before or after Stripe: check the items anyway.
      console.error("[brain] ending the trial failed", { organizationId, error });
      await (deps.syncBilling ?? billing.syncAgentBilling)(organizationId);
      throw new ORPCError("BAD_GATEWAY", { message: TRIAL_END_MESSAGES.unconfirmed, cause: error });
    }
  }

  let box: typeof vm.$inferSelect;
  try {
    // The box row is linked to this brain inside provisioning's own claim, not after it returns: a
    // request that dies half way must not leave a paid server no brain points at.
    box = await (deps.provision ?? defaultProvision)({ organizationId, size: input.size, brainId: id });
  } catch (error) {
    await db.delete(brain).where(eq(brain.id, id));
    if (endedTrial) {
      // The trial has ended and the plan is paid; the brain's lines come off again, with a credit.
      await (deps.syncBilling ?? billing.syncAgentBilling)(organizationId);
    }
    const after = endedTrial ? " Your free trial has ended and your plan is active; the brain’s charge is credited back." : "";
    // A ProvisioningError is written for the person who pressed the button ("Create an agent
    // first…", "Hetzner has no Small machines left…"); anything else is ours to log, not theirs to read.
    if (error instanceof ProvisioningError) throw new ORPCError("BAD_REQUEST", { message: `${error.message}${after}` });
    console.error("[brain] create failed", { organizationId, error });
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message: `The brain could not be created. Nothing was left behind; try again.${after}` });
  }
  await emit({ type: "brain.create", organizationId, actorUserId: actor.userId, payload: { brainId: id, vmId: box.id, size: input.size } });
  // Its fee and its server go on the bill (`pricing.ts`). After a trial ended for it they already are.
  await (deps.syncBilling ?? billing.syncAgentBilling)(organizationId);
  return { id, vmId: box.id, endedTrial };
}

/** Start, stop or restart GBrain on the box. The box must be up; the vm-agent does the rest. */
export async function runBrainCommand(
  organizationId: string,
  actor: BrainActor,
  action: BrainAction,
  deps: BrainDeps = {},
): Promise<{ active: boolean; status: string }> {
  assertCanManage(actor, action);
  const row = await findBrain(organizationId);
  const box = row ? await findBox(organizationId, row.vmId) : null;
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  if (box.status !== "running") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain is still being set up. Try again when it is running." });
  }
  let res: VmOpenClawResponse;
  try {
    res = (await (deps.call ?? defaultCall)(box, `/${action}`, "POST", SERVICE_ACTION_TIMEOUT_MS)) as VmOpenClawResponse;
  } catch (error) {
    console.error("[brain] command failed", { organizationId, action, error });
    throw new ORPCError("BAD_GATEWAY", { message: "The brain did not answer. It may be restarting; try again in a minute." });
  }
  await emit({ type: "brain.command", organizationId, actorUserId: actor.userId, payload: { brainId: row!.id, vmId: box.id, action, ok: !!res.ok } });
  return { active: !!res.active, status: String(res.status ?? "unknown") };
}

/**
 * Hard reboot the brain's server at Hetzner, for when Restart cannot reach it. Owners and admins.
 * The checks and the Hetzner call are the shared ones (`hard-reboot.server.ts`).
 */
export async function runHardRebootBrain(organizationId: string, actor: BrainActor, deps: HardRebootDeps = {}): Promise<{ ok: true }> {
  assertCanManage(actor, "reboot");
  const row = await findBrain(organizationId);
  const box = row ? await findBox(organizationId, row.vmId) : null;
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  await hardRebootBox(box, deps);
  await emit({ type: "brain.hard_reboot", organizationId, actorUserId: actor.userId, payload: { brainId: row!.id, vmId: box.id } });
  return { ok: true };
}

/**
 * A one-use link that signs the person in to the brain's GBrain admin page (docs/plans/gbrain.md §9).
 *
 * The same Open an agent has (docs/plans/browser-enrollment.md): an intent signed with the firewall
 * row's key, checked by the firewall against this browser's enrollment, and turned into the ticket the
 * brain accepts. The control plane's key signs nobody in to the brain either. Only owners and admins:
 * the admin page reads every page in the brain and changes its settings, and the brain refuses a
 * ticket without `canWrite` on its own, so a member stays out even with a link.
 */
export async function runOpenBrain(organizationId: string, actor: BrainActor & { email?: string | null }): Promise<{ url: string }> {
  assertCanManage(actor, "open");
  const row = await findBrain(organizationId);
  const box = row ? await findBox(organizationId, row.vmId) : null;
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  if (box.status !== "running" || box.diskState === "locked") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain isn’t running. Open it once it is." });
  }
  const link = await openLink(box, { userId: actor.userId, email: actor.email ?? null, canWrite: true }, "chat");
  await emit({ type: "brain.open", organizationId, actorUserId: actor.userId, payload: { brainId: row!.id, vmId: box.id } });
  return link;
}

/**
 * Open the brain's own pages (Pages, Lately, Ask, Import, Export) in a new tab. They are served by
 * the brain, not here: the link is the same sign-in as Open, with the firewall's `files`
 * destination, which the brain lands on its pages instead of GBrain's admin page. A brain whose
 * software does not report `brain_pages` is asked once more, as Open does, before it is told to update.
 */
export async function runOpenBrainPages(organizationId: string, actor: BrainActor & { email?: string | null }): Promise<{ url: string }> {
  assertCanManage(actor, "open");
  const row = await findBrain(organizationId);
  const box = row ? await findBox(organizationId, row.vmId) : null;
  if (!box) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  if (box.status !== "running" || box.diskState === "locked") {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain isn’t running. Open its pages once it is." });
  }
  let software = box.software;
  if (!software?.features?.includes("brain_pages")) {
    try {
      software = (await recordVmSoftware(box, (await getVmStatus(box)).software)).software;
    } catch {
      /* unreachable brain: the software on hand is the answer */
    }
  }
  if (!software?.features?.includes("brain_pages")) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "Update the brain to get its pages. The Update button is on the Settings tab." });
  }
  const link = await openLink({ ...box, software }, { userId: actor.userId, email: actor.email ?? null, canWrite: true }, "files");
  await emit({ type: "brain.open", organizationId, actorUserId: actor.userId, payload: { brainId: row!.id, vmId: box.id, page: "pages" } });
  return link;
}

/**
 * How long a delete waits for its final backup before it gives up and keeps the brain. Above the
 * firewall's own budget for one backup (`BACKUP_MS`, 60 minutes), so a large brain whose backup
 * does finish is deleted rather than kept.
 */
export const FINAL_BACKUP_WAIT_MS = 75 * 60_000;
const FINAL_BACKUP_POLL_MS = 20_000;

async function defaultFinalBackup(box: typeof vm.$inferSelect, userId: string): Promise<string> {
  const { startBackup } = await import("@/app/(backups)/lib/backups.server");
  const { backupId } = await startBackup({ organizationId: box.organizationId, agent: box, kinds: ["gbrain"], trigger: "pre_delete", requestedByUserId: userId });
  return backupId;
}

async function defaultFinishLater(brainId: string, backupId: string): Promise<void> {
  const [{ jobs }, { brainDeleteRequested }] = await Promise.all([import("@/lib/jobs"), import("@/lib/inngest/client")]);
  await jobs.send(brainDeleteRequested.create({ brainId, backupId }));
}

/**
 * Delete the organization's brain and everything in it (docs/plans/gbrain.md §10).
 *
 * A running brain is backed up once more first, and the delete finishes when that backup does
 * (`runFinishBrainDelete`, from Inngest): the box shows "deleting" meanwhile. A backup that cannot
 * be taken (backups off, no firewall) refuses the delete with the reason, and the owner can then ask
 * for it `withoutBackup`, which is also the only way to delete a brain that is not running.
 */
export async function runDeleteBrain(
  organizationId: string,
  actor: BrainActor,
  input: { confirmName: string; withoutBackup?: boolean },
  deps: BrainDeps & {
    finalBackup?: (box: typeof vm.$inferSelect, userId: string) => Promise<string>;
    finishLater?: (brainId: string, backupId: string) => Promise<void>;
  } = {},
): Promise<{ deleted: boolean; backupId: string | null }> {
  assertCanManage(actor, "delete");
  const row = await findBrain(organizationId);
  if (!row) throw new ORPCError("NOT_FOUND", { message: "This organization has no brain." });
  if (input.confirmName.trim() !== row.name) {
    throw new ORPCError("BAD_REQUEST", { message: `Type “${row.name}” to delete it.` });
  }
  const box = await findBox(organizationId, row.vmId);
  // While the machine is being created, the create is still running somewhere and owns it: deleting
  // under it is what orphans a server. Refused for the minute or two that takes, and allowed again if
  // it has plainly been abandoned (a request that died half way).
  if (box && box.status === "creating" && Date.now() - box.createdAt.getTime() < CREATE_ABANDONED_MS) {
    throw new ORPCError("PRECONDITION_FAILED", { message: "The brain is still being created. Delete it in a minute, once it is setting up." });
  }
  // Already waiting for its final backup. Deleting it without one is still the owner's call, and the
  // way out of a delete whose finishing job went missing.
  if (box?.status === "deleting" && !input.withoutBackup) {
    throw new ORPCError("CONFLICT", { message: "The brain is already being deleted. To delete it without waiting for its backup, choose to delete it without a backup." });
  }

  if (box && !input.withoutBackup) {
    if (box.status !== "running" || box.diskState === "locked") {
      throw new ORPCError("PRECONDITION_FAILED", { message: "The brain isn’t running, so it can’t be backed up first. Delete it without a backup, or start it and try again." });
    }
    let backupId: string;
    try {
      backupId = await (deps.finalBackup ?? defaultFinalBackup)(box, actor.userId);
    } catch (error) {
      // The backup's own refusal is the sentence the owner needs ("Turn backups on…").
      const message = error instanceof ORPCError ? error.message : "The final backup couldn’t be started.";
      if (!(error instanceof ORPCError)) console.error("[brain] final backup failed to start", { organizationId, error });
      throw new ORPCError("PRECONDITION_FAILED", { message: `${message} To delete the brain anyway, choose to delete it without a backup.` });
    }
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
    try {
      await (deps.finishLater ?? defaultFinishLater)(row.id, backupId);
    } catch (error) {
      // Nothing will finish it: put the brain back rather than leave it "deleting" for good.
      await db.update(vm).set({ status: "running" }).where(and(eq(vm.id, box.id), eq(vm.status, "deleting")));
      console.error("[brain] could not hand the delete over", { organizationId, error });
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "The brain could not be deleted. It is running as before; try again." });
    }
    await emit({ type: "brain.delete.started", organizationId, actorUserId: actor.userId, payload: { brainId: row.id, vmId: box.id, backupId } });
    return { deleted: false, backupId };
  }

  await tearDownBrain(row, box, actor.userId, deps, null);
  return { deleted: true, backupId: null };
}

async function tearDownBrain(
  row: typeof brain.$inferSelect,
  box: typeof vm.$inferSelect | null,
  actorUserId: string | null,
  deps: BrainDeps,
  backupId: string | null,
): Promise<void> {
  if (box) {
    // Tell the firewall first, while the box is still in its identity map: it takes each agent's
    // brain entry out of OpenClaw's config. Its reconcile would also notice the brain gone.
    const connections = await db.query.brainConnection.findMany({ where: eq(brainConnection.brainId, row.id) });
    for (const c of connections) {
      await queueBrainDisconnect({ id: c.agentVmId, organizationId: row.organizationId }, actorUserId).catch(() => undefined);
    }
    try {
      await (deps.teardown ?? defaultTeardown)(box);
    } catch (error) {
      console.error("[brain] delete failed", { organizationId: row.organizationId, error });
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "The brain could not be deleted. Try again; nothing else was touched." });
    }
  }
  await db.delete(brain).where(eq(brain.id, row.id));
  await emit({ type: "brain.delete", organizationId: row.organizationId, actorUserId, payload: { brainId: row.id, vmId: box?.id ?? null, name: row.name, backupId } });
}

/**
 * The second half of a delete with a final backup: wait for the backup, then delete. A backup that
 * fails or does not finish in `FINAL_BACKUP_WAIT_MS` keeps the brain (back to running) and says so;
 * deleting something whose last copy did not get made is the owner's call, not ours.
 */
export async function runFinishBrainDelete(
  brainId: string,
  backupId: string,
  step: {
    run: <T>(name: string, fn: () => Promise<T>) => Promise<T>;
    sleep: (name: string, ms: number) => Promise<void>;
  },
  deps: BrainDeps = {},
): Promise<"deleted" | "kept" | "gone"> {
  try {
    return await finishBrainDelete(brainId, backupId, step, deps);
  } catch (error) {
    // Any step that threw (the function has no retries): put the brain back, and say so.
    console.error("[brain] finishing a delete failed", { brainId, error });
    return keepBrain(brainId, backupId, "the delete couldn’t finish");
  }
}

async function keepBrain(brainId: string, backupId: string, reason: string): Promise<"kept" | "gone"> {
  const row = await db.query.brain.findFirst({ where: eq(brain.id, brainId) });
  if (!row) return "gone";
  if (row.vmId) await db.update(vm).set({ status: "running" }).where(and(eq(vm.id, row.vmId), eq(vm.status, "deleting")));
  await emit({ type: "brain.delete.failed", organizationId: row.organizationId, payload: { brainId, vmId: row.vmId, backupId, reason } });
  return "kept";
}

async function finishBrainDelete(
  brainId: string,
  backupId: string,
  step: Parameters<typeof runFinishBrainDelete>[2],
  deps: BrainDeps,
): Promise<"deleted" | "kept" | "gone"> {
  // Memoized by the step, so a rerun of the handler (Inngest replays it after every step) keeps the
  // deadline it started with instead of pushing it forward each time.
  const deadline = await step.run("deadline", async () => Date.now() + FINAL_BACKUP_WAIT_MS);
  for (let i = 0; ; i++) {
    const status = await step.run(`backup-status-${i}`, async () => (await db.query.backup.findFirst({ where: eq(backup.id, backupId), columns: { status: true } }))?.status ?? "missing");
    if (status === "complete") break;
    const late = await step.run(`late-${i}`, async () => Date.now() > deadline);
    if (status === "failed" || status === "missing" || late) {
      return step.run("keep", () => keepBrain(brainId, backupId, status === "failed" || status === "missing" ? "the final backup failed" : "the final backup didn’t finish in time"));
    }
    await step.sleep(`wait-${i}`, FINAL_BACKUP_POLL_MS);
  }
  return step.run("delete", async () => {
    const row = await db.query.brain.findFirst({ where: eq(brain.id, brainId) });
    if (!row) return "gone" as const;
    const box = await findBox(row.organizationId, row.vmId);
    await tearDownBrain(row, box, null, deps, backupId);
    return "deleted" as const;
  });
}
