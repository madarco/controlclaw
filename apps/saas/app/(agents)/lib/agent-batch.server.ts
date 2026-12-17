import "server-only";
import { billing } from "@/lib/billing/server";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { agentBatch, agentBatchItem, type AgentBatch, type AgentBatchItem } from "@/lib/db/schema/agent-batch";
import { event } from "@/lib/db/schema/events";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { emit } from "@/lib/events";
import { agentBatchRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { recoveryKeyRequirement } from "@/app/(vm)/lib/disk-encryption";
import { deleteServer, findServersByLabel, probeServer } from "@/app/(vm)/lib/hetzner";
import { AGENT_ID_LABEL, agentSecuredDefault, isUniqueViolation } from "@/app/(vm)/lib/provisioning";
import { confirmerRole, mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { addAgentToBatchGrant } from "@/app/(templates)/lib/batch-grant.server";
import { devTemplatesAllowed, isDevTemplate, isOrgTemplateId, templateName, templateOf } from "@/app/(templates)/lib/system-templates";
import { orgTemplateSnapshot } from "@/app/(templates)/lib/org-templates.server";
import { isSettingTool } from "@/app/(templates)/lib/setting-tools.server";
import { agentTemplateView, settingSteps } from "@/app/(templates)/lib/template-run.server";
import {
  BATCH_MAX_ROWS,
  CERTS_PER_DOMAIN_PER_WEEK,
  CERTS_PER_NAME_PER_WEEK,
  rowShapeProblem,
  type BatchPreview,
  type BatchPreviewRow,
  type BatchRowInput,
  type BatchListItem,
  type BatchStartInput,
  type BatchView,
} from "./agent-batch";
import { agentHostname } from "./agent-domain";
import { agentSlugUsage } from "./agent-slug-availability.server";
import { resolvePlanSlug } from "./agent-quota";
import { runGetAgentQuota } from "./agent-quota.server";
import type { AgentTemplate } from "./agents.schema";
import { runCreateAgent } from "./create-agent.server";
import { confirmedStartSkills } from "@/app/(skills)/lib/skill-installs.server";
import { PlacementNotAllowed, resolvePlacement } from "./placement.server";

/**
 * Several agents created at once from one template (`docs/features/agent-templates.md`, "Creating
 * several agents").
 *
 * The list is checked and shown first (`previewAgentBatch`), then one Confirm writes the batch and
 * hands it to a worker (`runAgentBatch`, driven by Inngest). The worker creates the rows **one at a
 * time**, each through `runCreateAgent`, which is what the New agent dialog calls: the plan's limit,
 * the name check, provisioning, the event and the bill are the same code, read again for every row.
 *
 * One at a time because a create call only lasts until Hetzner has accepted the server, and the
 * install then runs on the boxes side by side anyway. In turn, the first row builds the firewall
 * with nothing waiting on it, the plan's limit is read with no second create in flight, and the
 * Hetzner API sees one organization's calls in sequence.
 *
 * A row that fails does not stop the others. A failed create leaves no agent (`provisionOpenclawVm`
 * removes its row and its server), and the Stripe quantity follows the agents that exist, so a
 * failed row is never charged.
 *
 * Reading a batch is for owners and admins, like making one: a row that never became an agent
 * still carries a name and a note.
 */

type Actor = { userId: string; organizationId: string; memberRole: MemberRole };
type StepRun = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** A running batch whose worker has not started a row for this long has lost its worker. */
export const BATCH_STALE_MS = 20 * 60_000;

const STOPPED = "This batch stopped before it finished: the service that creates the agents was interrupted. Retry creates the rows that are left.";
const STOPPED_QUEUED = "The batch stopped before this agent was started. Nothing was created.";
const STOPPED_CREATING = "The batch stopped while this agent was being created. Nothing was kept.";
const UNCHECKED = "Something went wrong while creating this agent, and ControlClaw couldn’t check its machine. Retry checks it again.";
const CONFIRMER_GONE = "The person who started this batch can no longer create agents. An owner or admin can retry it.";
const TEMPLATE_CHANGED = "The template was changed or deleted after this batch was confirmed, so this agent wasn’t created. Start a new batch for it.";
const TEMPLATE_CHANGED_BEFORE = "Someone changed the template while this list was open. Check it again, then create the agents.";
const CANCELLED = "Cancelled before this agent was started.";

/** A row being created tells the sweep it is alive this often, so a slow create is not taken for a lost worker. */
const HEARTBEAT_MS = 60_000;

/** What the worker asks of the outside world. The DB-backed test replaces them. */
export type BatchDeps = {
  /** `runCreateAgent`, which is what New agent calls. */
  create?: typeof runCreateAgent;
  /** Whether Hetzner still has this server. Throws when it cannot be asked. */
  serverExists?: (serverId: number) => Promise<boolean>;
  /** The servers Hetzner has that were ordered for this agent row (the `cc-vm` label). Throws when it cannot be asked. */
  serversOf?: (vmId: string) => Promise<number[]>;
  deleteServer?: (serverId: number) => Promise<void>;
};
const realServerExists = async (serverId: number) => (await probeServer(serverId)) !== "missing";
const realServersOf = async (vmId: string) => (await findServersByLabel(`${AGENT_ID_LABEL}==${vmId}`)).map((server) => server.id);

function assertMayManage(role: MemberRole) {
  if (!hasPermission(role, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can create agents" });
}

async function runningBatch(organizationId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: agentBatch.id })
    .from(agentBatch)
    .where(and(eq(agentBatch.organizationId, organizationId), eq(agentBatch.status, "running")))
    .limit(1);
  return row?.id ?? null;
}

const NAME_USED_OFTEN = "This subdomain was used several times this week, so Let’s Encrypt may refuse its certificate. Another subdomain avoids that.";

/**
 * The check above is a read, and two people can confirm at the same moment. The index
 * `agent_batch_one_running_uq` is what makes "one batch at a time" true; this words its refusal.
 */
async function oneRunningBatch<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolation(error)) throw new ORPCError("CONFLICT", { message: "A batch is still being created. Wait for it to finish.", cause: error });
    throw error;
  }
}

/**
 * The list with what is wrong with each row. Nothing is created. The same check runs again when
 * the batch is confirmed, so what the dialog showed is what happens unless something changed since.
 */
export async function previewAgentBatch(organizationId: string, given: BatchRowInput[], now = new Date()): Promise<BatchPreview> {
  // Trimmed once, here: the checks below and the row that is stored must see the same subdomain.
  const rows = given.map((r) => ({ name: r.name.trim(), slug: r.slug.trim(), ...(r.note?.trim() ? { note: r.note.trim() } : {}) }));
  const slugs = [...new Set(rows.map((r) => r.slug).filter(Boolean))];
  const since = new Date(now.getTime() - WEEK_MS);
  const [quota, keyNeed, running, { taken: takenNames, createdThisWeek }, weekTotal] = await Promise.all([
    runGetAgentQuota(organizationId),
    recoveryKeyRequirement(organizationId, { secured: agentSecuredDefault() }),
    runningBatch(organizationId),
    // Global, like `vm_unique_agent_name`, and creations this week per name (the certificate limit).
    agentSlugUsage(slugs, now),
    db.select({ value: count() }).from(event).where(and(eq(event.type, "vm.create"), gte(event.createdAt, since))),
  ]);

  const seen = new Set<string>();
  // A paying plan bills agents past the included ones (`canCreate` with no room left), so the batch is
  // not capped there; a trial, free months or a local plan stop at the included number.
  let room = quota.canCreate && quota.remaining === 0 ? null : quota.remaining;
  const checked: BatchPreviewRow[] = rows.map((row) => {
    const bad = (problem: BatchPreviewRow["problem"], message: string): BatchPreviewRow => ({ ...row, problem, message, warning: null });
    const shape = rowShapeProblem(row);
    if (shape) return bad(shape.problem, shape.message);
    if (seen.has(row.slug)) return bad("duplicate", "This subdomain is in the list twice.");
    seen.add(row.slug);
    if (takenNames.has(row.slug)) return bad("taken", "This subdomain is taken. Pick another one.");
    if (room !== null) {
      if (room <= 0) return bad("over_limit", `Over the ${quota.included} agent${quota.included === 1 ? "" : "s"} your ${quota.planLabel} plan includes.`);
      room--;
    }
    // Said without the number: the count is of every organization's creations under this name.
    const warning = (createdThisWeek.get(row.slug) ?? 0) >= CERTS_PER_NAME_PER_WEEK ? NAME_USED_OFTEN : null;
    return { ...row, problem: null, message: null, warning };
  });
  const creatable = checked.filter((r) => !r.problem).length;

  let blocked: string | null = null;
  if (quota.holdMessage) blocked = quota.holdMessage;
  else if (quota.reason === "no_subscription") blocked = "No plan yet. Pick a plan before creating agents.";
  else if (keyNeed.state === "needed") blocked = "Create your first agent with New agent. It saves the recovery key that every later agent’s disk is encrypted to.";
  else if (keyNeed.state === "needed_via_backups") blocked = "Set a recovery key in Settings, Backups, before creating agents. Their disks are encrypted to it.";

  const week = Number(weekTotal[0]?.value ?? 0);
  return {
    rows: checked,
    creatable,
    remaining: quota.remaining,
    planLabel: quota.planLabel,
    blocked,
    running,
    warning:
      creatable > 0 && week + creatable > CERTS_PER_DOMAIN_PER_WEEK
        ? "Many agents were created this week. Let’s Encrypt issues a limited number of new certificates a week for the agents’ domain. Some of these agents may wait for theirs, or get one from ZeroSSL."
        : null,
  };
}

async function sendBatch(batch: { id: string; organizationId: string }) {
  await jobs.send(agentBatchRequested.create({ batchId: batch.id, organizationId: batch.organizationId }));
}

/**
 * The agent a row's create got as far as, when the create itself did not come back to say so (the
 * worker went away, or the write after it failed).
 *
 * The agent is found by its id only. The id is chosen when the row is claimed, written on the row,
 * and given to the create, which makes the agent's row with it and labels the server with it. An
 * agent that only shares the row's name (made by hand, or by a create at the same moment) is never
 * this row's agent: it is neither kept for the row nor removed.
 *
 * - The agent's row names a server and Hetzner has it: this is the row's agent. It joins the
 *   batch's grant like any other.
 * - The row names no server. The create was cut off before the server's id was written, so Hetzner
 *   is asked for servers ordered for this agent. One found is deleted (it has no bootstrap token on
 *   record, so the agent could never finish setting up), then the row is removed: nothing is left
 *   to count or bill, and the subdomain is free for a retry.
 * - `unchecked`: Hetzner could not be asked, or a server could not be deleted. Nothing is removed
 *   from the database, because a server may be there. Retry looks again.
 */
async function agentLeftBehind(batch: AgentBatch, item: AgentBatchItem, deps: BatchDeps): Promise<{ vmId: string } | "none" | "unchecked"> {
  if (!item.vmId) return "none";
  const [row] = await db
    .select({ id: vm.id, hetznerServerId: vm.hetznerServerId })
    .from(vm)
    .where(and(eq(vm.id, item.vmId), eq(vm.organizationId, batch.organizationId), eq(vm.role, "openclaw")))
    .limit(1);
  try {
    if (row?.hetznerServerId && (await (deps.serverExists ?? realServerExists)(Number(row.hetznerServerId)))) {
      await addAgentToBatchGrant({ batchId: batch.id, itemId: item.id, vmId: row.id, settling: true });
      return { vmId: row.id };
    }
    // No row, or a row with no server behind it: a server ordered for this id has nothing to belong to.
    for (const serverId of await (deps.serversOf ?? realServersOf)(item.vmId)) await (deps.deleteServer ?? deleteServer)(serverId);
  } catch (error) {
    console.error("[agent-batch] could not check a row's machine", { batchId: batch.id, itemId: item.id, vmId: item.vmId, error });
    return "unchecked";
  }
  if (row) {
    await db.delete(vmConfig).where(eq(vmConfig.vmId, row.id));
    await db.delete(vm).where(eq(vm.id, row.id));
  }
  return "none";
}

/** What a row that was cut off ends as. An unchecked row keeps its agent's id, so Retry can look again. */
const endOf = (left: Awaited<ReturnType<typeof agentLeftBehind>>): Partial<typeof agentBatchItem.$inferInsert> =>
  left === "unchecked" ? { state: "failed", error: UNCHECKED } : left === "none" ? { state: "failed", error: STOPPED_CREATING, vmId: null } : { state: "created", vmId: left.vmId, error: null };

/**
 * End a batch whose worker is gone: no row is left `queued` or `creating`.
 *
 * The batch is taken first, in one statement, and its rows are touched only if that took it. With
 * `staleBefore`, only a batch whose worker has been quiet since then is taken, so a sweep that read
 * the batch a moment ago cannot end one whose worker has come back and started a row. A worker that
 * comes back after this finds the batch no longer running and creates nothing.
 */
async function stopBatch(batchId: string, now: Date, deps: BatchDeps = {}, staleBefore?: Date): Promise<boolean> {
  const [batch] = await db
    .update(agentBatch)
    .set({ status: "done", error: STOPPED, finishedAt: now })
    .where(and(eq(agentBatch.id, batchId), eq(agentBatch.status, "running"), staleBefore ? lt(agentBatch.heartbeatAt, staleBefore) : undefined))
    .returning();
  if (!batch) return false;
  const live = await db
    .select()
    .from(agentBatchItem)
    .where(and(eq(agentBatchItem.batchId, batch.id), inArray(agentBatchItem.state, ["queued", "creating"])));
  let wasCreating = false;
  for (const item of live) {
    let end: Partial<typeof agentBatchItem.$inferInsert> = { state: "failed", error: STOPPED_QUEUED };
    if (item.state === "creating") {
      wasCreating = true;
      end = endOf(await agentLeftBehind(batch, item, deps));
    }
    await db
      .update(agentBatchItem)
      .set({ ...end, finishedAt: now })
      .where(and(eq(agentBatchItem.id, item.id), eq(agentBatchItem.state, item.state)));
  }
  // A create that was cut off never aligned the bill, whether its agent was kept or removed.
  // Best-effort; never throws.
  if (wasCreating) await billing.syncAgentBilling(batch.organizationId);
  return true;
}

/**
 * Confirm: write the batch and queue it. Rows with a problem are kept as `skipped` with the reason,
 * so the result lists every row that was in the dialog.
 */
export async function startAgentBatch(actor: Actor, input: BatchStartInput, options: { send?: typeof sendBatch; now?: Date } = {}): Promise<{ batchId: string }> {
  const now = options.now ?? new Date();
  assertMayManage(actor.memberRole);
  if (isDevTemplate(input.template) && !devTemplatesAllowed()) throw new ORPCError("BAD_REQUEST", { message: "That template isn’t available." });
  // One of the organization's own templates: read now, checked again, and kept with the batch as it
  // is at this moment. Confirm is the confirmation for this version, for every agent of the batch.
  const orgSnapshot = isOrgTemplateId(input.template) ? await orgTemplateSnapshot(actor.organizationId, input.template) : null;
  // As for one agent (`agents.rpc.ts`): the template must exist here and the person must be allowed to apply one.
  if (isOrgTemplateId(input.template) && (!orgSnapshot || !mayApply(actor.memberRole))) throw new ORPCError("BAD_REQUEST", { message: "That template isn’t available." });
  if (orgSnapshot?.kind === "bundle") throw new ORPCError("BAD_REQUEST", { message: "That is a bundle, not a template. Create the agents from a template, then apply the bundle to each." });
  // The version the dialog showed is required, so what is created is what was read.
  if (orgSnapshot && input.templateHash !== orgSnapshot.hash) throw new ORPCError("CONFLICT", { message: TEMPLATE_CHANGED_BEFORE });
  if (input.rows.length > BATCH_MAX_ROWS) throw new ORPCError("BAD_REQUEST", { message: `A batch takes ${BATCH_MAX_ROWS} agents at most.` });

  const preview = await previewAgentBatch(actor.organizationId, input.rows, now);
  if (preview.running) throw new ORPCError("CONFLICT", { message: "A batch is still being created. Wait for it to finish." });
  if (preview.blocked) throw new ORPCError("FORBIDDEN", { message: preview.blocked });
  if (!preview.creatable) throw new ORPCError("BAD_REQUEST", { message: "None of these rows can be created. Fix the problem shown on each row." });

  // Size and location are chosen once, so they are checked once, before anything is written.
  const quota = await runGetAgentQuota(actor.organizationId);
  try {
    await resolvePlacement({ organizationId: actor.organizationId, plan: resolvePlanSlug(quota.plan), size: input.size, location: input.location });
  } catch (error) {
    if (error instanceof PlacementNotAllowed) throw new ORPCError("FORBIDDEN", { message: error.message, cause: error });
    throw error;
  }

  const batchId = cuid();
  // The skills every agent of the batch starts with: exactly the ones the dialog showed, pinned now.
  const startSkills = await confirmedStartSkills(actor.organizationId, input.startSkills);
  await oneRunningBatch(() =>
    db.transaction(async (tx) => {
      await tx.insert(agentBatch).values({
        id: batchId,
        organizationId: actor.organizationId,
        createdByUserId: actor.userId,
        template: input.template,
        templateSnapshot: orgSnapshot,
        // The skills for new agents as they are at this moment: every agent of the batch starts with these versions.
        skills: startSkills,
        size: input.size ?? null,
        location: input.location ?? null,
        timeZone: input.timeZone ?? null,
        heartbeatAt: now,
      });
      await tx.insert(agentBatchItem).values(
        preview.rows.map((row, position) => ({
          id: cuid(),
          batchId,
          position,
          name: row.name.slice(0, 200),
          slug: row.slug.slice(0, 200),
          note: row.note ? row.note.slice(0, 1000) : null,
          state: row.problem ? ("skipped" as const) : ("queued" as const),
          error: row.message,
          warning: row.warning,
          finishedAt: row.problem ? now : null,
        })),
      );
    }),
  );
  await emit({
    type: "agent_batch.confirmed",
    organizationId: actor.organizationId,
    actorUserId: actor.userId,
    payload: { batchId, template: input.template, ...(orgSnapshot ? { templateLabel: orgSnapshot.name } : {}), agents: preview.creatable, skipped: preview.rows.length - preview.creatable },
  });
  await queue({ id: batchId, organizationId: actor.organizationId }, options.send, now);
  return { batchId };
}

/** Hand the batch to the worker. If that fails, the batch is ended now and says so; the sweep is not waited for. */
async function queue(batch: { id: string; organizationId: string }, send: typeof sendBatch = sendBatch, now: Date) {
  try {
    await send(batch);
  } catch (error) {
    console.error("[agent-batch] could not queue the batch", { batchId: batch.id, error });
    // Nothing was handed over, so there is no worker to wait for.
    await stopBatch(batch.id, now);
  }
}

/**
 * Create one row. What went wrong with the create is written on the row. It throws only when the
 * row's own state cannot be written; the run then ends and the sweep settles the row from what
 * exists.
 */
async function createItem(batchId: string, itemId: string, deps: BatchDeps): Promise<AgentBatchItem["state"]> {
  const now = new Date();
  // The agent's id is chosen here and kept on the row before anything is made, so whatever the
  // create leaves behind is found by this id and by nothing else.
  const vmId = cuid();
  const [item] = await db
    .update(agentBatchItem)
    .set({ state: "creating", vmId, startedAt: now, finishedAt: null, error: null, attempts: sql`${agentBatchItem.attempts} + 1` })
    .where(and(eq(agentBatchItem.id, itemId), eq(agentBatchItem.batchId, batchId), eq(agentBatchItem.state, "queued")))
    .returning();
  // Not queued any more: created by an earlier run of this step, cancelled, or the batch was ended.
  if (!item) return "skipped";
  const beat = () => db.update(agentBatch).set({ heartbeatAt: new Date() }).where(and(eq(agentBatch.id, batchId), eq(agentBatch.status, "running"))).returning();
  const [batch] = await beat();
  // Nothing was made for this attempt, so the row keeps no agent id.
  const fail = async (error: string) => {
    await db.update(agentBatchItem).set({ state: "failed", error, vmId: null, finishedAt: new Date() }).where(and(eq(agentBatchItem.id, itemId), eq(agentBatchItem.state, "creating")));
    return "failed" as const;
  };
  // The batch was ended (the sweep took it while this worker was away): nothing is created.
  if (!batch) return fail(STOPPED_QUEUED);

  // The person who confirmed, as they are now. Deleted, removed from the organization, banned or
  // no longer an owner or admin: nothing more is created in their name, for this row or the rest.
  const role = batch.createdByUserId ? await confirmerRole({ createdByUserId: batch.createdByUserId, organizationId: batch.organizationId }, "manageAgents") : null;
  if (!role || !batch.createdByUserId) {
    await db.update(agentBatchItem).set({ state: "failed", error: CONFIRMER_GONE, finishedAt: new Date() }).where(and(eq(agentBatchItem.batchId, batchId), eq(agentBatchItem.state, "queued")));
    return fail(CONFIRMER_GONE);
  }
  if (isDevTemplate(batch.template) && !devTemplatesAllowed()) return fail("That template isn’t available.");
  // One of the organization's own: only the version that was confirmed. Changed or deleted since,
  // and the agent could not be handed its files, so the row is not created.
  if (isOrgTemplateId(batch.template)) {
    const current = await orgTemplateSnapshot(batch.organizationId, batch.template);
    if (!mayApply(role) || !batch.templateSnapshot || current?.hash !== batch.templateSnapshot.hash) return fail(TEMPLATE_CHANGED);
  }

  // A create with a firewall to build takes minutes. The sweep must see the worker is still here.
  const beating = setInterval(() => void beat().catch(() => undefined), HEARTBEAT_MS);
  try {
    await (deps.create ?? runCreateAgent)(
      { userId: batch.createdByUserId, organizationId: batch.organizationId, memberRole: role },
      {
        name: item.name,
        slug: item.slug,
        template: batch.template as AgentTemplate,
        channels: [],
        ...(item.note ? { note: item.note } : {}),
        ...(batch.timeZone ? { timeZone: batch.timeZone } : {}),
        ...(batch.size ? { size: batch.size as "small" | "standard" | "large" } : {}),
        ...(batch.location ? { location: batch.location as NonNullable<BatchStartInput["location"]> } : {}),
      },
      // One grant for the whole batch: this agent joins it, and no grant of its own is made.
      {
        confirmTemplate: async (id) => {
          await addAgentToBatchGrant({ batchId, itemId, vmId: id });
        },
        orgSnapshot: batch.templateSnapshot,
        // As pinned at Confirm. A batch from before skills had a list starts its agents with none.
        skills: batch.skills ?? [],
        // A skill or a set of notes deleted since Confirm is not given to the agent: said on the row, next to what the row already says.
        onSkillsSkipped: async (skipped) => {
          await db.update(agentBatchItem).set({ warning: sql`case when ${agentBatchItem.warning} is null then ${skippedNote(skipped)} else ${agentBatchItem.warning} || ' ' || ${skippedNote(skipped)} end` }).where(eq(agentBatchItem.id, itemId));
        },
        vmId,
      },
    );
  } catch (error) {
    // A create can fail after its agent exists (the event or the bill, after provisioning). Such an
    // agent runs and is billed, so the row is its row, not a failure to retry into "name taken".
    // It is looked for by this attempt's id, so an agent of the same name that someone else made
    // (the reason for a "name taken" failure) is never taken for it. A refusal before anything was
    // made (plan limit, name taken, placement) made nothing to look for.
    const refusal = error instanceof ORPCError && error.code !== "INTERNAL_SERVER_ERROR";
    const left = refusal ? "none" : await agentLeftBehind(batch, item, deps);
    if (left === "unchecked") {
      await db.update(agentBatchItem).set({ state: "failed", error: UNCHECKED, finishedAt: new Date() }).where(and(eq(agentBatchItem.id, itemId), eq(agentBatchItem.state, "creating")));
      return "failed";
    }
    if (left === "none") {
      // `runCreateAgent` words its own refusals for the person (plan limit, name taken, no
      // machines left); anything else is replaced so internals never reach the page.
      if (!(error instanceof ORPCError)) console.error("[agent-batch] a row could not be created", { batchId, itemId, error });
      return fail(error instanceof ORPCError && error.message ? error.message : "This agent couldn’t be created.");
    }
    console.error("[agent-batch] a create failed after its agent existed; the row keeps the agent", { batchId, itemId, vmId, error });
    await billing.syncAgentBilling(batch.organizationId);
  } finally {
    clearInterval(beating);
  }
  // Outside the try on purpose: if this write fails, the row must not be marked failed while its
  // agent runs. The step throws instead, and the sweep finds the agent by the id on the row.
  await db.update(agentBatchItem).set({ state: "created", vmId, error: null, finishedAt: new Date() }).where(eq(agentBatchItem.id, itemId));
  return "created";
}

/** What a batch's row says when something pinned for its agent was deleted since Confirm: skills and sets of notes, each named as what it is. */
export function skippedNote(skipped: Array<{ kind: "skill" | "notes"; name: string }>): string {
  const part = (kind: "skill" | "notes", from: string) => {
    const names = skipped.filter((s) => s.kind === kind).map((s) => s.name);
    return names.length ? `Not ${kind === "notes" ? "given to the agent" : "installed"}, because ${names.length === 1 ? "it was" : "they were"} deleted from your organization's ${from} since: ${names.join(", ")}.` : null;
  };
  return [part("skill", "skills"), part("notes", "shared notes")].filter(Boolean).join(" ");
}

/** The DB-backed test calls one row's step by itself, as a worker that resumes after its batch was ended does. */
export const createItemForTest = createItem;

/** Mark the batch done once no row is waiting. */
async function settleBatch(batchId: string): Promise<void> {
  await db
    .update(agentBatch)
    .set({ status: "done", finishedAt: new Date() })
    .where(
      and(
        eq(agentBatch.id, batchId),
        eq(agentBatch.status, "running"),
        sql`not exists (select 1 from ${agentBatchItem} where ${agentBatchItem.batchId} = ${agentBatch.id} and ${agentBatchItem.state} in ('queued', 'creating'))`,
      ),
    );
}

/**
 * The worker. Every step is here so the DB-backed test drives the same sequence with a plain
 * `await` in place of `step.run`, as `runUpdateBatch` does. `deps` is for that test only: it
 * stands in for Hetzner.
 */
export async function runAgentBatch(batchId: string, stepRun: StepRun, deps: BatchDeps = {}): Promise<{ created: number; failed: number }> {
  const queued = await stepRun("plan", async () => {
    const rows = await db
      .select({ id: agentBatchItem.id })
      .from(agentBatchItem)
      .innerJoin(agentBatch, eq(agentBatch.id, agentBatchItem.batchId))
      .where(and(eq(agentBatchItem.batchId, batchId), eq(agentBatchItem.state, "queued"), eq(agentBatch.status, "running")))
      .orderBy(asc(agentBatchItem.position));
    return rows.map((r) => r.id);
  });
  let created = 0;
  let failed = 0;
  for (const itemId of queued) {
    const state = await stepRun(`create-${itemId}`, () => createItem(batchId, itemId, deps));
    if (state === "created") created++;
    else if (state === "failed") failed++;
  }
  await stepRun("settle", () => settleBatch(batchId));
  return { created, failed };
}

/**
 * Batches nobody finished. The worker has no retries and ends its own batch, so a batch stays
 * `running` with a quiet worker only when the invocation went away: a deploy in the middle of one,
 * a step that timed out, an Inngest outage. Its rows are given an end state and the batch says why.
 */
export async function finishStuckAgentBatches(now = new Date(), only: { organizationId?: string } = {}, deps: BatchDeps = {}): Promise<number> {
  const staleBefore = new Date(now.getTime() - BATCH_STALE_MS);
  const rows = await db
    .select({ id: agentBatch.id })
    .from(agentBatch)
    .where(
      and(
        eq(agentBatch.status, "running"),
        lt(agentBatch.heartbeatAt, staleBefore),
        // The DB-backed test moves the clock forward; it must not end another organization's batch.
        only.organizationId ? eq(agentBatch.organizationId, only.organizationId) : undefined,
      ),
    );
  let stopped = 0;
  // Each batch is taken again with the same condition, so one whose worker came back since is left alone.
  for (const row of rows) if (await stopBatch(row.id, now, deps, staleBefore)) stopped++;
  return stopped;
}

/**
 * Failed rows go back in the queue, as the person who pressed Retry. Skipped rows had a problem in
 * the list, or were cancelled, and stay.
 *
 * A failed row that still has an agent id is one whose machine could not be checked. It is looked
 * at again first, by that id: the agent is kept as the row's agent, or cleared and the row queued,
 * or it still cannot be checked and the row stays as it is.
 */
export async function retryAgentBatch(actor: Actor, batchId: string, options: { send?: typeof sendBatch; now?: Date; deps?: BatchDeps } = {}): Promise<{ batchId: string }> {
  const now = options.now ?? new Date();
  assertMayManage(actor.memberRole);
  const running = await runningBatch(actor.organizationId);
  if (running) throw new ORPCError("CONFLICT", { message: running === batchId ? "This batch is still being created." : "Another batch is still being created. Wait for it to finish." });
  const [batch] = await oneRunningBatch(() =>
    db
      .update(agentBatch)
      .set({ status: "running", createdByUserId: actor.userId, heartbeatAt: now, error: null, cancelledAt: null, finishedAt: null })
      .where(
        and(
          eq(agentBatch.id, batchId),
          eq(agentBatch.organizationId, actor.organizationId),
          eq(agentBatch.status, "done"),
          sql`exists (select 1 from ${agentBatchItem} where ${agentBatchItem.batchId} = ${agentBatch.id} and ${agentBatchItem.state} = 'failed')`,
        ),
      )
      .returning(),
  );
  if (!batch) throw new ORPCError("NOT_FOUND", { message: "There is nothing to retry in this batch." });
  const unchecked = await db
    .update(agentBatchItem)
    .set({ state: "creating" })
    .where(and(eq(agentBatchItem.batchId, batchId), eq(agentBatchItem.state, "failed"), isNotNull(agentBatchItem.vmId)))
    .returning();
  for (const item of unchecked) {
    const left = await agentLeftBehind(batch, item, options.deps ?? {});
    const end: Partial<typeof agentBatchItem.$inferInsert> = left === "none" ? { state: "queued", vmId: null, error: null, finishedAt: null } : { ...endOf(left), finishedAt: now };
    await db.update(agentBatchItem).set(end).where(and(eq(agentBatchItem.id, item.id), eq(agentBatchItem.state, "creating")));
  }
  if (unchecked.length) await billing.syncAgentBilling(batch.organizationId);
  await db.update(agentBatchItem).set({ state: "queued", error: null, finishedAt: null }).where(and(eq(agentBatchItem.batchId, batchId), eq(agentBatchItem.state, "failed"), sql`${agentBatchItem.vmId} is null`));
  // Every row left was settled above: there is nothing for the worker to do.
  await settleBatch(batchId);
  if (!(await runningBatch(actor.organizationId))) return { batchId };
  await queue(batch, options.send, now);
  return { batchId };
}

/**
 * Cancel a running batch: rows not started are skipped, and the row being created finishes (a
 * create cannot be stopped half way without leaving a machine behind). Agents already created stay.
 */
export async function cancelAgentBatch(actor: Actor, batchId: string, now = new Date()): Promise<{ batchId: string }> {
  assertMayManage(actor.memberRole);
  const [batch] = await db
    .update(agentBatch)
    .set({ cancelledAt: now })
    .where(and(eq(agentBatch.id, batchId), eq(agentBatch.organizationId, actor.organizationId), eq(agentBatch.status, "running")))
    .returning();
  if (!batch) throw new ORPCError("NOT_FOUND", { message: "This batch isn’t running." });
  const skipped = await db
    .update(agentBatchItem)
    .set({ state: "skipped", error: CANCELLED, finishedAt: now })
    .where(and(eq(agentBatchItem.batchId, batchId), eq(agentBatchItem.state, "queued")))
    .returning({ id: agentBatchItem.id });
  // With no row in flight the batch is over now; otherwise the worker ends it after that row.
  await settleBatch(batchId);
  await emit({ type: "agent_batch.cancelled", organizationId: actor.organizationId, actorUserId: actor.userId, payload: { batchId, template: batch.template, ...(batch.templateSnapshot ? { templateLabel: batch.templateSnapshot.name } : {}), skipped: skipped.length } });
  return { batchId };
}

const emptyCounts = () => ({ created: 0, failed: 0, skipped: 0, waiting: 0 });
const countInto = (counts: ReturnType<typeof emptyCounts>, state: AgentBatchItem["state"], n = 1) => {
  if (state === "queued" || state === "creating") counts.waiting += n;
  else counts[state] += n;
};

/** The organization's latest batches, for the Agents page. Owners and admins only (the caller checks). */
export async function listAgentBatches(organizationId: string, limit = 5): Promise<BatchListItem[]> {
  const batches = await db
    .select({ id: agentBatch.id, status: agentBatch.status, template: agentBatch.template, templateLabel: sql<string | null>`${agentBatch.templateSnapshot}->>'name'`, createdAt: agentBatch.createdAt, cancelledAt: agentBatch.cancelledAt, error: agentBatch.error })
    .from(agentBatch)
    .where(eq(agentBatch.organizationId, organizationId))
    .orderBy(desc(agentBatch.createdAt))
    .limit(limit);
  if (!batches.length) return [];
  const states = await db
    .select({ batchId: agentBatchItem.batchId, state: agentBatchItem.state, value: count() })
    .from(agentBatchItem)
    .where(inArray(agentBatchItem.batchId, batches.map((b) => b.id)))
    .groupBy(agentBatchItem.batchId, agentBatchItem.state);
  return batches.map((b) => {
    const counts = emptyCounts();
    for (const s of states) if (s.batchId === b.id) countInto(counts, s.state, Number(s.value));
    return { id: b.id, status: b.status, template: b.templateLabel ?? templateName(b.template) ?? b.template, createdAt: b.createdAt.toISOString(), cancelled: !!b.cancelledAt, stopped: !!b.error, counts };
  });
}

export async function getAgentBatch(organizationId: string, memberRole: MemberRole, batchId: string): Promise<BatchView> {
  assertMayManage(memberRole);
  const [batch] = await db
    .select()
    .from(agentBatch)
    .where(and(eq(agentBatch.id, batchId), eq(agentBatch.organizationId, organizationId)))
    .limit(1);
  if (!batch) throw new ORPCError("NOT_FOUND");
  const rows = await db
    .select({ item: agentBatchItem, agent: { id: vm.id, name: vm.name, domainSuffix: vm.domainSuffix, transportName: vm.transportName, status: vm.status, software: vm.software, createdAt: vm.createdAt }, metadata: vmConfig.metadata })
    .from(agentBatchItem)
    .leftJoin(vm, and(eq(vm.id, agentBatchItem.vmId), eq(vm.organizationId, organizationId), ne(vm.status, "deleting")))
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(eq(agentBatchItem.batchId, batchId))
    .orderBy(asc(agentBatchItem.position));
  // An agent with no grant (its confirmer had lost the role, or it was found by the sweep and could
  // not join): its settings steps wait for an owner or admin on the agent's page.
  const hasSettings = (metadata: (typeof rows)[number]["metadata"]) => settingSteps(templateOf(metadata, batch.template)).some((s) => isSettingTool(s.setting.tool));
  const items = rows.map(({ item, agent, metadata }) => {
    const template = agent?.id ? agentTemplateView(metadata, { id: agent.id, features: agent.software?.features ?? null, status: agent.status, createdAt: agent.createdAt }, { memberRole }) : null;
    return {
      id: item.id,
      name: item.name,
      slug: item.slug,
      note: item.note,
      state: item.state,
      error: item.error,
      warning: item.warning,
      attempts: item.attempts,
      agent: item.state === "created" && agent?.id && template ? { id: agent.id, hostname: agentHostname(agent), status: agent.status, template: template.state, settingsUnconfirmed: hasSettings(metadata) && !!metadata?.templateApply && !metadata.templateGrantId } : null,
    };
  });
  const counts = emptyCounts();
  for (const item of items) countInto(counts, item.state);
  return {
    id: batch.id,
    status: batch.status,
    template: { id: batch.template, name: batch.templateSnapshot?.name ?? templateName(batch.template) ?? batch.template },
    createdAt: batch.createdAt.toISOString(),
    finishedAt: batch.finishedAt?.toISOString() ?? null,
    error: batch.error,
    cancelled: !!batch.cancelledAt,
    items,
    counts,
    canRetry: batch.status === "done" && counts.failed > 0,
    canCancel: batch.status === "running" && !batch.cancelledAt,
  };
}
