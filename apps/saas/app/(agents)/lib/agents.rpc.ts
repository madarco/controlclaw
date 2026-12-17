import { authedProcedure } from "@/lib/orpc";
import { hasPermission } from "@/lib/permissions";
import { ORPCError } from "@orpc/server";
import { runGetAgentQuota } from "./agent-quota.server";
import { agentQuotaSchema, createAgentSchema, createdAgentSchema, placementOptionsSchema } from "./agents.schema";
import { getPlacementOptions } from "./placement.server";
import { resolvePlanSlug } from "./agent-quota";
import { runCreateAgent } from "./create-agent.server";
import { devTemplatesAllowed, isDevTemplate, isOrgTemplateId } from "@/app/(templates)/lib/system-templates";
import { orgTemplateSnapshot } from "@/app/(templates)/lib/org-templates.server";
import { mayApply } from "@/app/(templates)/lib/apply-grant.server";
import { loadAgentLiveView } from "./agent-live.server";
import { agentCreateCostInputSchema, agentCreateCostSchema } from "./agent-cost";
import { runAgentCreateCost } from "./agent-cost.server";

/**
 * Agent-level API. An "agent" is the user-facing unit of a provisioned OpenClaw VM
 * (`vm.role = "openclaw"`); this router owns the product concepts — display name, subdomain,
 * template, channels and the plan quota — and delegates the infrastructure to
 * `provisionOpenclawVm`. The raw VM API stays in `app/(vm)/rpc/vm.rpc.ts`.
 */

const getAgentQuota = authedProcedure.output(agentQuotaSchema).handler(async ({ context }) => {
  return runGetAgentQuota(context.session.organizationId);
});

/**
 * The sizes and locations this organisation may pick from, with live Hetzner stock. Read-only and
 * open to every role that can see the console: it is a catalogue, and the create call does its own
 * permission check.
 */
const getPlacement = authedProcedure.output(placementOptionsSchema).handler(async ({ context }) => {
  const quota = await runGetAgentQuota(context.session.organizationId);
  return getPlacementOptions(context.session.organizationId, resolvePlanSlug(quota.plan));
});

/** What `adds` new agents cost and whether the plan has room, in words (the create tools' preview). Every role: it is about their own bill. */
const createCost = authedProcedure
  .input(agentCreateCostInputSchema)
  .output(agentCreateCostSchema)
  .handler(({ input, context }) => runAgentCreateCost(context.session.organizationId, input.adds));

const createAgent = authedProcedure
  .input(createAgentSchema)
  .output(createdAgentSchema)
  .handler(async ({ input, context }) => {
    const organizationId = context.session.organizationId;

    // Members see agents but never create them.
    if (!hasPermission(context.session.memberRole, "manageAgents")) {
      throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can create agents" });
    }

    if (isDevTemplate(input.template) && !devTemplatesAllowed()) throw new ORPCError("BAD_REQUEST", { message: "That template isn’t available." });
    // One of the organization's own templates: read now, checked again, and kept with the agent as
    // it is at this moment. Pressing Create is the confirmation for it, as for a system template.
    const orgSnapshot = isOrgTemplateId(input.template) ? await orgTemplateSnapshot(organizationId, input.template) : null;
    if (isOrgTemplateId(input.template) && (!orgSnapshot || !mayApply(context.session.memberRole))) throw new ORPCError("BAD_REQUEST", { message: "That template isn’t available." });

    return runCreateAgent({ userId: context.session.userId, organizationId, memberRole: context.session.memberRole }, input, { orgSnapshot });
  });

/**
 * Each agent's traffic line, last action and whether the health check finds it unreachable, for
 * the Agents list's cards and table. Read-only and open to every role: the list itself is.
 */
const live = authedProcedure.handler(({ context }) => loadAgentLiveView(context.session.organizationId, context.session.memberRole));

export const agentsRouter = { getAgentQuota, getPlacement, createCost, createAgent, live };
