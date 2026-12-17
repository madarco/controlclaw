import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { billing } from "@/lib/billing/server";
import { runGetAgentQuota } from "@/app/(agents)/lib/agent-quota.server";
import { adoptAgentSchema, agentIdSchema, approvePairedSchema, pagesAddressSchema, pairCodeSchema, removeFirewallSchema } from "./adopt.schema";
import { byocEnabled } from "@/lib/byoc";
import {
  AdoptRefused,
  approvePairedAgents,
  removeAdoptedFirewall,
  confirmAdoptedFirewall,
  createAdoptedAgent,
  createFirewallAdoptCode,
  readAdoptionState,
  readAgentPairCode,
  rejectAdoptedFirewall,
  renewAgentPairCode,
  setPagesAddress,
} from "./adopt.server";

/**
 * Adopting a firewall and agents the console did not create (docs/plans/byoc.md). Owners and
 * admins; the state read is for every member, so the pages know what to show.
 */

function need(role: string | null | undefined, permission: "manageFirewall" | "manageAgents") {
  if (!hasPermission((role ?? "") as MemberRole, permission)) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can do this." });
}

/** `AdoptRefused` carries a sentence for the person; anything else is not shown. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AdoptRefused) throw new ORPCError(error.code, { message: error.message, cause: error });
    throw error;
  }
}

const state = authedProcedure.handler(async ({ context }) => readAdoptionState(context.session.organizationId, context.session.memberRole));

/**
 * Off unless this console adopts machines (`BYOC_ENABLED`, `lib/byoc.ts`): every procedure that
 * starts or changes an adoption. Reading the state, removing a firewall and the agents' own calls
 * stay open, so an organization adopted while it was on keeps working when it is turned off.
 */
function needEnabled() {
  if (!byocEnabled()) throw new ORPCError("FORBIDDEN", { message: "This console does not add machines you run." });
}

const firewallCode = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole, "manageFirewall");
  needEnabled();
  return guarded(() => createFirewallAdoptCode(context.session.organizationId, context.session.userId));
});

const confirmFirewall = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole, "manageFirewall");
  needEnabled();
  await guarded(() => confirmAdoptedFirewall(context.session.organizationId, context.session.userId));
  return { ok: true as const };
});

const rejectFirewall = authedProcedure.handler(async ({ context }) => {
  need(context.session.memberRole, "manageFirewall");
  await guarded(() => rejectAdoptedFirewall(context.session.organizationId));
  return { ok: true as const };
});

const pagesAddress = authedProcedure.input(pagesAddressSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole, "manageFirewall");
  needEnabled();
  return guarded(() => setPagesAddress(context.session.organizationId, input.name, context.session.userId));
});

const addAgent = authedProcedure.input(adoptAgentSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole, "manageAgents");
  needEnabled();
  await billing.assertNotStopped(context.session.organizationId);
  // The plan's limit, as for an agent ControlClaw creates: an adopted agent takes one of the
  // included places (the trial's one too, owner 2026-12-02), and past them is a line of its own on a
  // paying plan only (docs/plans/byoc.md §12).
  const quota = await runGetAgentQuota(context.session.organizationId);
  if (!quota.canCreate) {
    throw new ORPCError("FORBIDDEN", {
      message: quota.holdMessage ?? (quota.reason === "no_subscription" ? "No plan yet. Pick a plan before adding an agent." : `Your ${quota.planLabel} plan includes ${quota.included} agent${quota.included === 1 ? "" : "s"}.`),
    });
  }
  return guarded(() => createAdoptedAgent(context.session.organizationId, context.session.userId, { name: input.name, slug: input.slug }));
});

const pairCode = authedProcedure.input(pairCodeSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole, "manageAgents");
  needEnabled();
  return guarded(() => readAgentPairCode(context.session.organizationId, input.vmId, input.commandId));
});

const renewPairCode = authedProcedure.input(agentIdSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole, "manageAgents");
  needEnabled();
  return guarded(() => renewAgentPairCode(context.session.organizationId, input.vmId, context.session.userId));
});

const removeFirewall = authedProcedure.input(removeFirewallSchema).handler(async ({ input, context }) => {
  need(context.session.memberRole, "manageFirewall");
  if (input.withAgents) need(context.session.memberRole, "manageAgents");
  return guarded(() => removeAdoptedFirewall(context.session.organizationId, context.session.userId, { withAgents: input.withAgents }));
});

const approvePaired = authedProcedure.input(approvePairedSchema).handler(async ({ context }) => {
  need(context.session.memberRole, "manageAgents");
  needEnabled();
  await billing.assertNotStopped(context.session.organizationId);
  return guarded(() => approvePairedAgents(context.session.organizationId));
});

export const adoptRouter = { state, firewallCode, confirmFirewall, rejectFirewall, removeFirewall, pagesAddress, addAgent, approvePaired, pairCode, renewPairCode };
