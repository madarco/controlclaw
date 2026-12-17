import "server-only";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentBatch, agentBatchItem } from "@/lib/db/schema/agent-batch";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { BATCH_MAX_ROWS } from "@/app/(agents)/lib/agent-batch";
import { confirmerRole, issueApplyGrant, mayApply } from "./apply-grant.server";
import { isSettingTool, valuesHash } from "./setting-tools.server";
import { templateLabel, templateOf } from "./system-templates";
import { CREATE_GRANT_MINUTES, mergeTemplateMetadata, settingSteps } from "./template-run.server";

/**
 * The one apply grant of a batch (docs/plans/agent-templates.md, "Decisions": one confirmation
 * covers every step and every agent created together).
 *
 * The agents of a batch do not exist when it is confirmed, so the grant is made when the first one
 * does, and each later agent is added to it. Three rules:
 *
 * - **Only the batch's worker adds an agent.** This is called from `runAgentBatch` for a row it is
 *   creating; there is no procedure for it. The agent must be the one that row made.
 * - **The confirmer's role is read again for every agent.** Someone who is no longer owner or admin
 *   gets no grant for the agents created after that; their settings steps stay unconfirmed.
 * - **Adding never widens the writes.** An agent joins a grant only if the grant lists exactly the
 *   template's settings steps as that agent was given them. Otherwise (a system template changed
 *   in a deploy during the batch) a new grant is made for the agents from here on. One of the
 *   organization's own templates does not change during a batch: every agent has the version kept
 *   at Confirm.
 *
 * Each agent has the full window from its own creation: the grant ends `CREATE_GRANT_MINUTES` after
 * the last agent was added, and never later than `BATCH_GRANT_MAX_MINUTES` after it was made. An
 * agent that the bound would leave less than that window gets a new grant instead.
 *
 * A grant that was cancelled is never replaced: the agents created after that get none, and their
 * settings steps wait for an owner or admin on each agent's page.
 *
 * An agent the sweep finds for a row (its create was cut off after the machine existed) joins the
 * same way, while the row is still `creating`.
 */

/** What one create takes at most, firewall included, when a batch runs one row at a time. */
export const BATCH_MINUTES_PER_AGENT = 10;
/** The longest a batch's grant can live: every row's create, then the last agent's own window. */
export const BATCH_GRANT_MAX_MINUTES = BATCH_MAX_ROWS * BATCH_MINUTES_PER_AGENT + CREATE_GRANT_MINUTES;

/** Never throws: a template must not be able to fail the creation of an agent. */
type AddInput = { batchId: string; itemId: string; vmId: string; /** The batch was ended and this row is being settled from what exists. */ settling?: boolean };

export async function addAgentToBatchGrant(input: AddInput, now = new Date()): Promise<"added" | "issued" | "none"> {
  try {
    return await add(input, now);
  } catch (error) {
    console.error("[templates] could not confirm the template's settings for a batch's agent", { ...input, error });
    return "none";
  }
}

async function add(input: AddInput, now: Date): Promise<"added" | "issued" | "none"> {
  const [row] = await db
    .select({ batch: agentBatch, itemState: agentBatchItem.state, metadata: vmConfig.metadata })
    .from(agentBatchItem)
    .innerJoin(agentBatch, eq(agentBatch.id, agentBatchItem.batchId))
    .innerJoin(vm, and(eq(vm.id, input.vmId), eq(vm.organizationId, agentBatch.organizationId), eq(vm.role, "openclaw"), eq(vm.name, agentBatchItem.slug)))
    .leftJoin(vmConfig, eq(vmConfig.vmId, vm.id))
    .where(and(eq(agentBatchItem.id, input.itemId), eq(agentBatchItem.batchId, input.batchId)))
    .limit(1);
  // Not a row of this batch that is being created, or not the agent that row made.
  if (!row || row.itemState !== "creating" || (row.batch.status !== "running" && !input.settling)) return "none";
  const { batch } = row;
  // Nothing will be applied to this agent, so there is nothing to confirm.
  if (!row.metadata?.templateApply) return "none";
  // The template as this agent was given it: for one of the organization's own, the version kept at Confirm.
  const steps = settingSteps(templateOf(row.metadata, batch.template)).filter((s) => isSettingTool(s.setting.tool));
  if (!steps.length) return "none";

  // As they are now: deleted, removed, banned or demoted since, and there is no grant.
  const role = batch.createdByUserId ? await confirmerRole({ createdByUserId: batch.createdByUserId, organizationId: batch.organizationId }, "manageAgents") : null;
  if (!role || !batch.createdByUserId || !mayApply(role)) return "none";
  const createdByUserId = batch.createdByUserId;

  const writes = steps.map((s) => ({ stepId: s.id, tool: s.setting.tool, valuesHash: valuesHash(s.setting.values) }));
  const confirmed = { templateSettingsConfirmed: steps.map((s) => s.id) };

  if (batch.grantId) {
    // One statement, so two agents added at about the same time cannot undo each other. The grant
    // must be this batch's confirmer's, live, and list exactly these writes.
    const [joined] = await db
      .update(templateApplyGrant)
      .set({
        vmIds: sql`case when ${templateApplyGrant.vmIds} ? ${input.vmId} then ${templateApplyGrant.vmIds} else ${templateApplyGrant.vmIds} || jsonb_build_array(${input.vmId}::text) end`,
        expiresAt: sql`least(greatest(${templateApplyGrant.expiresAt}, ${new Date(now.getTime() + CREATE_GRANT_MINUTES * 60_000).toISOString()}::timestamp), ${templateApplyGrant.createdAt} + make_interval(mins => ${BATCH_GRANT_MAX_MINUTES}::int))`,
      })
      .where(
        and(
          eq(templateApplyGrant.id, batch.grantId),
          eq(templateApplyGrant.organizationId, batch.organizationId),
          eq(templateApplyGrant.createdByUserId, createdByUserId),
          eq(templateApplyGrant.templateName, batch.template),
          isNull(templateApplyGrant.revokedAt),
          gt(templateApplyGrant.expiresAt, now),
          // The bound must still leave this agent its whole window (a retry late in a long batch).
          // If it does not, the agent gets a new grant below instead of a short one.
          sql`${templateApplyGrant.createdAt} + make_interval(mins => ${BATCH_GRANT_MAX_MINUTES}::int) >= ${new Date(now.getTime() + CREATE_GRANT_MINUTES * 60_000).toISOString()}::timestamp`,
          sql`${templateApplyGrant.writes} = ${JSON.stringify(writes)}::jsonb`,
        ),
      )
      .returning({ id: templateApplyGrant.id });
    if (joined) {
      await mergeTemplateMetadata(input.vmId, { templateGrantId: joined.id, ...confirmed });
      return "added";
    }
    // Cancelled by an owner or admin: that stops the batch's confirmation. No new grant is made in
    // its place, and the settings steps of the agents from here on wait to be confirmed on each one.
    const [current] = await db.select({ revokedAt: templateApplyGrant.revokedAt }).from(templateApplyGrant).where(eq(templateApplyGrant.id, batch.grantId)).limit(1);
    if (current?.revokedAt) return "none";
  }

  const grant = await issueApplyGrant(
    { userId: createdByUserId, organizationId: batch.organizationId, memberRole: role },
    { templateName: batch.template, vmIds: [input.vmId], steps: steps.map((s) => ({ stepId: s.id, tool: s.setting.tool, values: s.setting.values })) },
    { minutes: CREATE_GRANT_MINUTES, now, label: templateLabel(row.metadata, batch.template) },
  );
  await db.update(agentBatch).set({ grantId: grant.grantId }).where(eq(agentBatch.id, batch.id));
  await mergeTemplateMetadata(input.vmId, { templateGrantId: grant.grantId, ...confirmed });
  return "issued";
}
