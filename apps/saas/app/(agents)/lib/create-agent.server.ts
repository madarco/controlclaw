import "server-only";
import { billing } from "@/lib/billing/server";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, eq, ne } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { emit } from "@/lib/events";
import { admin } from "@/lib/admin/server";
import type { MemberRole } from "@/lib/permissions";
import { agentSecuredDefault, provisionOpenclawVm, ProvisioningError } from "@/app/(vm)/lib/provisioning";
import { markRestoreFromBackup } from "@/app/(backups)/lib/backups.server";
import { confirmTemplateAtCreate, templateAppliesAtCreate } from "@/app/(templates)/lib/template-run.server";
import type { TemplateSnapshot } from "@/app/(templates)/lib/system-templates";
import type { StartSkill } from "@/app/(skills)/lib/skill-installs.schema";
import { attachSkillsAtCreate, confirmedStartSkills, type SkippedAtCreate } from "@/app/(skills)/lib/skill-installs.server";
import { runGetAgentQuota } from "./agent-quota.server";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { provisionDockerAgent } from "@/app/(vm)/lib/docker/docker-provision.server";
import { resolvePlanSlug } from "./agent-quota";
import { agentHostname } from "./agent-domain";
import { PlacementNotAllowed, resolvePlacement } from "./placement.server";
import type { CreateAgentInput, CreatedAgent } from "./agents.schema";

/**
 * Creating one agent: the plan gate, the name check, size and location, provisioning, the
 * template's confirmation, the event and the bill. Moved here unchanged from `createAgent` so the
 * New agent dialog and a batch (`agent-batch.server.ts`) create an agent the same way. The caller
 * checks who is asking.
 *
 * `confirmTemplate` replaces the grant made for this one agent: a batch has one grant for all of
 * its agents and adds each agent to it instead.
 *
 * `orgSnapshot` is one of the organization's own templates as the caller read and checked it, kept
 * with the agent as it is at that moment.
 *
 * `vmId` is the id the agent's row gets. A batch chooses it before the create, so it can find this
 * agent again by id if the create is cut off.
 */
export async function runCreateAgent(
  actor: { userId: string; organizationId: string; memberRole: MemberRole },
  input: CreateAgentInput,
  options: { confirmTemplate?: (vmId: string) => Promise<void>; orgSnapshot?: TemplateSnapshot | null; vmId?: string; /** The skills for new agents as a batch pinned them at Confirm. Left out: the list `input.startSkills` names, checked against the list as it is now. */ skills?: StartSkill[]; /** Told the skills that were pinned and are gone (deleted since), so the caller can say so. */ onSkillsSkipped?: (skipped: SkippedAtCreate[]) => Promise<void> } = {},
): Promise<CreatedAgent> {
  const organizationId = actor.organizationId;
  const orgSnapshot = options.orgSnapshot ?? null;
  // A bundle is applied to an agent that already runs, beside its template. Checked here, for every way an agent is created.
  if (orgSnapshot?.kind === "bundle") throw new ORPCError("BAD_REQUEST", { message: "That is a bundle, not a template. Create the agent from a template, then apply the bundle to it." });

  // The skills this agent starts with: exactly the ones the person was shown, or nothing is
  // created. Before anything else, so a list that changed costs no machine.
  const startSkills = input.restoreFromBackupId ? [] : (options.skills ?? (await confirmedStartSkills(organizationId, input.startSkills)));

  // Hard plan gate. The client disables the button too, but this is the authoritative check.
  // Note: the count-then-insert is not atomic — two simultaneous creates could both pass. That is
  // acceptable for a UI-driven action and is documented in docs/features/agents.md.
  await billing.assertNotStopped(organizationId);
  const quota = await runGetAgentQuota(organizationId);
  // A Docker host needs none of the Hetzner settings `console_setup` is about; its own prerequisites
  // are checked by provisionDockerAgent.
  const dockerCreate = !!input.dockerHostId;
  if (!quota.canCreate && !(dockerCreate && quota.reason === "console_setup")) {
    throw new ORPCError("FORBIDDEN", {
      message: quota.holdMessage
        ? quota.holdMessage
        : quota.reason === "no_subscription"
          ? "No plan yet. Pick a plan before creating an agent."
          : `Your ${quota.planLabel} plan includes ${quota.included} agent${quota.included === 1 ? "" : "s"}`,
      data: quota,
    });
  }

  // The slug is the first label of the agent's public hostname (<slug>.<suffix>), so it is unique
  // across every organisation, like a username. The partial unique index vm_unique_agent_name
  // is the real gate; this check only gives a friendlier error.
  const clash = await db.query.vm.findFirst({
    where: and(eq(vm.name, input.slug), eq(vm.role, "openclaw"), ne(vm.status, "deleting")),
    columns: { id: true },
  });
  if (clash) {
    throw new ORPCError("CONFLICT", { message: "That subdomain is taken. Pick another one." });
  }

  // Size and location: absent means "the simple path", which is the recommended size in whatever
  // region this organisation is already in. Re-checked here rather than trusted from the browser.
  // What the new agent's config row holds, wherever it runs.
  const config = { template: input.template, channels: input.channels, displayName: input.name, templateApply: templateAppliesAtCreate(input.template, { restoringFromBackup: !!input.restoreFromBackupId }), ...(input.note ? { note: input.note } : {}), ...(input.timeZone ? { timeZone: input.timeZone } : {}), ...(orgSnapshot ? { templateSnapshots: { [input.template]: orgSnapshot } } : {}) };
  let created;
  // What the event and the notice say about where the agent went.
  let where: { size: string | null; location: string | null };
  if (dockerCreate) {
    where = { size: input.size ?? null, location: "docker" };
    if (!dockerAgentsEnabled()) throw new ORPCError("FORBIDDEN", { message: "This console does not create agents in Docker." });
    try {
      created = await provisionDockerAgent({
        organizationId,
        name: input.slug,
        hostId: input.dockerHostId!,
        size: input.size,
        dockerInside: input.dockerInside,
        config,
      });
    } catch (error) {
      const message = error instanceof ProvisioningError ? error.message : "Couldn’t create the agent. Try again.";
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message, cause: error });
    }
  } else {
  let placement;
  try {
    placement = await resolvePlacement({
      organizationId,
      plan: resolvePlanSlug(quota.plan),
      size: input.size,
      location: input.location,
    });
  } catch (error) {
    if (error instanceof PlacementNotAllowed) throw new ORPCError("FORBIDDEN", { message: error.message, cause: error });
    throw error;
  }
  where = { size: placement.size, location: placement.location };

  try {
    created = await provisionOpenclawVm({
      organizationId,
      name: input.slug,
      size: placement.size,
      location: placement.location,
      allowedSizes: placement.allowedSizes,
      secured: agentSecuredDefault(),
      ...(options.vmId ? { agentId: options.vmId } : {}),
      config,
    });
  } catch (error) {
    // ProvisioningError messages are written for operators but are safe to surface; anything else
    // is replaced with a generic message so internals never reach the browser.
    const message = error instanceof ProvisioningError ? error.message : "Couldn’t create the agent. Try again.";
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message, cause: error });
  }
  }

  // Pressing Create is the one confirmation for the template's ControlClaw settings steps
  // (docs/features/agent-templates.md). Never throws.
  if (options.confirmTemplate) await options.confirmTemplate(created.id);
  else await confirmTemplateAtCreate({ vmId: created.id, templateId: input.template, actor: { userId: actor.userId, organizationId, memberRole: actor.memberRole } });

  // The skills every new agent of the organization starts with (docs/features/skills.md): pressing
  // Create is the confirmation for them too. Never throws.
  const { skipped } = await attachSkillsAtCreate({ vmId: created.id, organizationId, actor: { userId: actor.userId, organizationId, memberRole: actor.memberRole }, skills: startSkills, restoringFromBackup: !!input.restoreFromBackupId });
  if (skipped.length) await options.onSkillsSkipped?.(skipped).catch(() => undefined);

  // "Start from a backup": recorded on the new agent, carried out by the firewall's heartbeat sweep
  // once the box is running (`reconcileRestoreFromBackup`). After provisioning succeeded, so a
  // backup that has gone missing cannot fail the creation.
  if (input.restoreFromBackupId) {
    await markRestoreFromBackup({
      organizationId,
      vmId: created.id,
      backupId: input.restoreFromBackupId,
      requestedByUserId: actor.userId,
    }).catch((error) => console.error("[agents] could not record the backup to start from", { vmId: created.id, error }));
  }

  await emit({
    type: "vm.create",
    organizationId,
    actorUserId: actor.userId,
    payload: {
      vmId: created.id,
      name: created.name,
      displayName: input.name,
      template: input.template,
      channels: input.channels,
      size: where.size,
      location: where.location,
    },
  });

  // Tells the ControlClaw team (docs/email.md). Never throws; Inngest sends the email.
  await admin.requestAgentCreatedNotice({ vmId: created.id, organizationId, actorUserId: actor.userId, size: where.size, location: where.location });

  // Align the subscription quantity with the new agent count. Best-effort; never throws.
  await billing.syncAgentBilling(organizationId);

  return {
    id: created.id,
    name: created.name,
    hostname: agentHostname(created),
    displayName: input.name,
    status: created.status,
    createdAt: created.createdAt,
  };
}
