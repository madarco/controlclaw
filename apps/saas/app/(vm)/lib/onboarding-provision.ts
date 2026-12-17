import "server-only";
import { billing } from "@/lib/billing/server";
import { getOnboardingState, setOnboardingState } from "@/lib/onboarding";
import { agentSecuredDefault } from "./provisioning";
import { provisionFirstAgentWithPool } from "./ready-pool.server";
import { sendWelcomeWhenAgentReady } from "./agent-ready-welcome.server";
import { isBoxSizeId, isHetznerLocation } from "./box-sizes";
import { PlacementNotAllowed, resolvePlacement } from "@/app/(agents)/lib/placement.server";
import { resolvePlanForOrg } from "@/app/(agents)/lib/agent-quota.server";
import { agentProvisionRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import { toHostname } from "@/app/(agents)/lib/agent-templates";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { member } from "@/lib/db/schema/auth";
import { isValidRole } from "@/lib/permissions";
import { confirmTemplateAtCreate, templateAppliesAtCreate } from "@/app/(templates)/lib/template-run.server";
import { admin } from "@/lib/admin/server";
import { recordSignupStep } from "@/lib/admin/server";

/** Runs one named step; the Inngest job passes `step.run` so each step is memoized across retries. */
export type StepRunner = <T>(name: string, fn: () => Promise<T>) => Promise<T>;
const runInline: StepRunner = (_name, fn) => fn();

export type OnboardingProvisionResult = { vmId: string } | { skipped: string; vmId?: string };

/**
 * Provision the agent an org drafted during onboarding and mark the flow completed. Shared by the
 * post-payment Inngest job (`provision-agent.ts`) and the no-payment path used while
 * `ONBOARDING_SKIP_PAYMENT` is on (`app/(auth)/lib/onboarding.actions.ts`). Skips when the org has
 * already been provisioned, so both callers are idempotent.
 */
export async function provisionOnboardingAgent(
  organizationId: string,
  run: StepRunner = runInline,
): Promise<OnboardingProvisionResult> {
  const state = await run("load-onboarding", () => getOnboardingState(organizationId));
  if (!state) return { skipped: "no onboarding state" };
  if (state.status === "completed" && state.vmId) {
    // A run that stopped between `mark-completed` and `welcome-email` below still sends it.
    await run("welcome-email-retry", () => sendWelcomeWhenAgentReady(organizationId, state.vmId!));
    return { skipped: "already provisioned", vmId: state.vmId };
  }
  if (!state.agent) return { skipped: "no agent draft" };

  // The free trial's card check (docs/features/billing.md "The free trial"): nothing is created while
  // the card is being checked, or while a refused trial's first invoice is unpaid. The webhook asks
  // again when the check passes or the invoice is paid (`requestOnboardingProvision`).
  const hold = await run("provision-hold", async () => (await billing.planState(organizationId)).hold);
  if (hold) return { skipped: hold.kind === "card_check" ? "card check pending" : hold.kind === "confirm_payment" ? "refused trial: payment not confirmed" : "first invoice unpaid" };

  const agent = state.agent;
  const name = toHostname(agent.slug || agent.name || "agent");

  // The draft is free-form JSON on `organization.metadata`, so both are re-validated for shape here:
  // an unreadable value falls back to the default instead of failing the provision.
  const draftSize = agent.size && isBoxSizeId(agent.size) ? agent.size : undefined;
  const draftLocation = agent.location && isHetznerLocation(agent.location) ? agent.location : undefined;

  // And then through the SAME entitlement check the console's create path uses. Onboarding is the one
  // place a size is chosen BEFORE the plan is, so the draft is inherently untrusted: somebody who
  // picked Large and then paid for a plan that does not include it must not get it for free here.
  const placement = await run("resolve-placement", async () => {
    const plan = await resolvePlanForOrg(organizationId);
    try {
      return await resolvePlacement({ organizationId, plan, size: draftSize, location: draftLocation });
    } catch (error) {
      if (error instanceof PlacementNotAllowed) {
        // Their plan does not cover what they drafted. Provision the plan's default rather than
        // stranding a paid-up organisation with no agent at all; the size is visible on the agent.
        console.warn("[onboarding] drafted size/location is not on this plan — using the default", error);
        return resolvePlacement({ organizationId, plan });
      }
      throw error;
    }
  });

  // A draft with no `configuredByUserId` was saved before this release recorded who chose the
  // template. Its template id (`support`, `blank`) was only a label then, so nothing is applied.
  const provisioned = await run("provision-vm", () =>
    provisionFirstAgentWithPool({
      organizationId,
      name,
      size: placement.size,
      location: placement.location,
      allowedSizes: placement.allowedSizes,
      secured: agentSecuredDefault(),
      config: { template: agent.template, channels: agent.channels, displayName: agent.name, templateApply: templateAppliesAtCreate(agent.template, { chosenBeforeTemplates: !agent.configuredByUserId }), ...(agent.note ? { note: agent.note } : {}), ...(agent.timeZone ? { timeZone: agent.timeZone } : {}) },
    }),
  );

  // The template's ControlClaw settings steps are confirmed by the person who chose it in step 2,
  // with the role they hold now. Best effort: it never fails the first agent.
  await run("confirm-template", async () => {
    const who = agent.configuredByUserId
      ? await db.query.member.findFirst({ where: and(eq(member.organizationId, organizationId), eq(member.userId, agent.configuredByUserId)), columns: { role: true } })
      : null;
    await confirmTemplateAtCreate({
      vmId: provisioned.id,
      templateId: agent.template,
      actor: who && agent.configuredByUserId && isValidRole(who.role) ? { userId: agent.configuredByUserId, organizationId, memberRole: who.role } : null,
    });
  });

  // Tells the ControlClaw team (docs/email.md). Never throws; the event id makes a re-run a no-op.
  await run("ops-notice", () =>
    admin.requestAgentCreatedNotice({ vmId: provisioned.id, organizationId, actorUserId: agent.configuredByUserId ?? null, size: placement.size, location: placement.location }),
  );

  await run("mark-completed", () =>
    setOnboardingState(organizationId, {
      status: "completed",
      vmId: provisioned.id,
      completedAt: new Date().toISOString(),
    }),
  );

  // The funnel (docs/features/signup-funnel.md). Whether the ready pool had a pair is read from
  // `ready_pool_event` when the admin pages are opened. Never throws.
  await run("funnel-agent-created", () =>
    recordSignupStep("agent_created", { organizationId, once: true, detail: { vmId: provisioned.id, size: placement.size, location: placement.location } }),
  );

  // The welcome email goes when the agent is running, which is normally later, from its ready
  // report. A box from the ready pool can be running already, before `mark-completed` recorded its
  // id, and then this is the call that sends it. Once per organization either way.
  await run("welcome-email", () => sendWelcomeWhenAgentReady(organizationId, provisioned.id));

  // Align the subscription quantity with the agent count (first agent = quantity 1). Best-effort.
  await run("sync-billing", async () => {
    await billing.syncAgentBilling(organizationId);
    return null;
  });

  return { vmId: provisioned.id };
}

/**
 * Ask for the onboarding agent when it is due: the organization paid (onboarding `paid`, set by
 * `checkout.session.completed`), has no agent yet, and nothing holds it back (the trial's card check
 * passed, or a refused trial's first invoice is paid). The Stripe webhook calls this after every
 * subscription and invoice event, so it does not matter which event lands first: the last one that
 * makes the organization ready sends the request. The job is a singleton per organization: a request
 * that comes while a run is going is skipped, and one that comes after finds the agent made.
 */
export async function requestOnboardingProvision(organizationId: string): Promise<"requested" | "not-due" | "held"> {
  const state = await getOnboardingState(organizationId);
  if (state?.status !== "paid" || state.vmId) return "not-due";
  const { hold, plan } = await billing.planState(organizationId);
  if (hold || !plan) return "held";
  await jobs.send(agentProvisionRequested.create({ organizationId }));
  // The funnel (docs/features/signup-funnel.md). Every webhook may ask again: kept once.
  await recordSignupStep("agent_requested", { organizationId, once: true });
  return "requested";
}
