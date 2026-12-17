import { devTemplatesAllowed, isDevTemplate } from "@/app/(templates)/lib/system-templates";
import { billingRules } from "@/lib/billing/rules";
import { billing } from "@/lib/billing/server";
import { authedProcedure, publicProcedure } from "@/lib/orpc";
import { getOnboardingState, setOnboardingState } from "@/lib/onboarding";
import { saveAgentConfigSchema, savePlanSelectionSchema, PROVISIONING_STEPS, type OnboardingProvisioningProgress } from "./onboarding.schema";
import { db } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { and, eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { hasPermission } from "@/lib/permissions";
import { agentProvisionRequested } from "@/lib/inngest/client";
import { jobs } from "@/lib/jobs";
import { emit } from "@/lib/events";
import { recoveryKeyRequirement } from "@/app/(vm)/lib/disk-encryption";
import { agentSecuredDefault, ProvisioningError } from "@/app/(vm)/lib/provisioning";
import { provisionOnboardingAgent } from "@/app/(vm)/lib/onboarding-provision";
import { organization, user } from "@/lib/db/schema/auth";
import { AGENT_NAME_MODEL, suggestAgentName as suggestFirstAgentName, type AgentNameSuggestion } from "@/app/(agents)/lib/agent-name-suggest";
import { unavailableAgentSlugs } from "@/app/(agents)/lib/agent-slug-availability.server";
import { recordSignupStep } from "@/lib/admin/server";

/** Read the current onboarding draft for the active org (used to resume the wizard). */
const getState = authedProcedure.handler(async ({ context }) => {
  return getOnboardingState(context.session.organizationId);
});

/** Live Stripe prices for the plans shown in the onboarding plan step. */
const getPlans = authedProcedure.handler(async () => {
  return billing.planPrices(["Starter", "Team"]);
});

/** Whether the plan step ends in Stripe Checkout (false while `ONBOARDING_SKIP_PAYMENT` is on). Public: the wizard reads it before sign-up to size its step rail. */
const getPaymentMode = publicProcedure.handler(async () => {
  return { paymentRequired: billing.onboardingPaymentRequired() };
});

/**
 * Whether this organization would get the free trial at Checkout (docs/features/billing.md), so the
 * Configure agent step can open on it. False with payments off: no Checkout, no trial.
 */
const getTrialOffer = authedProcedure.handler(async ({ context }) => {
  if (!billing.onboardingPaymentRequired()) return { offered: false };
  return { offered: await billing.trialOffered(context.session.organizationId, context.session.userId) };
});

/** Step 2 — persist the chosen agent name/template/channels as a draft. */
const saveAgentConfig = authedProcedure.input(saveAgentConfigSchema).handler(async ({ input, context }) => {
  if (!hasPermission(context.session.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN");
  if (isDevTemplate(input.template) && !devTemplatesAllowed()) throw new ORPCError("BAD_REQUEST", { message: "That template isn’t available." });
  const saved = await setOnboardingState(context.session.organizationId, {
    status: "configured",
    // Who chose the template: pressing through onboarding is their confirmation of its settings steps.
    agent: { name: input.name, slug: input.slug, template: input.template, note: input.note || undefined, timeZone: input.timeZone, configuredByUserId: context.session.userId, channels: input.channels, size: input.size, location: input.location },
  });
  // The funnel (docs/features/signup-funnel.md): the choices, not the name or the note.
  await recordSignupStep("agent_configured", {
    userId: context.session.userId,
    organizationId: context.session.organizationId,
    detail: { template: input.template, size: input.size ?? null, location: input.location ?? null },
  });
  return saved;
});

/**
 * Step 2's starting name and subdomain (docs/features/onboarding.md): a small model suggests a few
 * from the person's name and email, and the first one no agent has is returned. On a model error or
 * timeout it is the person's name, as the form had before; `null` when there is nothing to offer.
 * The page shows its own prefill meanwhile and keeps whatever the person typed.
 *
 * The name and email go to the model through our AI Gateway and are not logged here. Only while
 * the first agent is not configured yet, so a finished organization cannot spend gateway credit
 * through it.
 */
const suggestAgentName = authedProcedure.handler(async ({ context }): Promise<AgentNameSuggestion | null> => {
  if (!hasPermission(context.session.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN");
  const orgId = context.session.organizationId;
  const [state, person, org] = await Promise.all([
    getOnboardingState(orgId),
    db.query.user.findFirst({ where: eq(user.id, context.session.userId), columns: { name: true, email: true } }),
    db.query.organization.findFirst({ where: eq(organization.id, orgId), columns: { name: true } }),
  ]);
  if (!state || state.status === "completed" || state.agent || !person) return null;
  try {
    return await suggestFirstAgentName(
      { personName: person.name ?? "", email: person.email, organizationName: org?.name },
      { model: AGENT_NAME_MODEL, unavailable: (slugs) => unavailableAgentSlugs(slugs) },
    );
  } catch {
    // The availability check failed: the page keeps its own prefill.
    return null;
  }
});

/** Step 3 — persist the chosen plan. The Stripe price id is resolved server-side (never trusted from the client). */
const savePlanSelection = authedProcedure.input(savePlanSelectionSchema).handler(async ({ input, context }) => {
  if (!hasPermission(context.session.memberRole, "manageBilling")) throw new ORPCError("FORBIDDEN");
  const plan = billingRules.planChoice(input.name);
  const priceId = input.interval === "yearly" && plan.annualDiscountPriceId ? plan.annualDiscountPriceId : plan.priceId;
  const quantity = billingRules.resolvePlanQuantity(input.name, input.quantity ?? 1);

  const saved = await setOnboardingState(context.session.organizationId, {
    status: "plan_selected",
    plan: { name: input.name, priceId, interval: input.interval, quantity },
  });
  const trial = billing.onboardingPaymentRequired() ? await billing.trialOffered(context.session.organizationId, context.session.userId).catch(() => null) : false;
  await recordSignupStep("plan_selected", {
    userId: context.session.userId,
    organizationId: context.session.organizationId,
    detail: { plan: input.name, interval: input.interval, quantity, trialOffered: trial },
  });
  return saved;
});

/**
 * Real progress of the agent being provisioned after onboarding, mapped onto the six checklist
 * steps of the provisioning screen. Signals, in order: the VM row exists, the server is created,
 * the org's proxy box is up (secured agents only), the box's own setup (cloud-init/Ansible) has
 * finished, and the box has registered and reported ready (`status = running`). The current
 * Ansible task is passed through as `detail` so the screen shows what is actually happening.
 */
const getProvisioningProgress = authedProcedure.handler(async ({ context }): Promise<OnboardingProvisioningProgress> => {
  const orgId = context.session.organizationId;
  const state = await getOnboardingState(orgId);
  if (!state || !state.vmId) {
    // The free trial's card check (docs/features/billing.md "The free trial"): nothing is created
    // until the Stripe webhook has checked the card, nor for a refused trial until its first invoice
    // is paid. Read before the payment itself has landed too (`plan_selected`): the Checkout return can
    // beat the webhook.
    if (state && (state.status === "paid" || state.status === "plan_selected")) {
      const { hold } = await billing.planState(orgId);
      if (hold?.kind === "card_check") return { phase: "checking_card", done: 1, detail: null, error: null };
      // A card that already had a trial: nothing is charged until the person answers.
      if (hold?.kind === "confirm_payment") return { phase: "confirm_payment", done: 1, detail: null, error: null };
      if (hold?.kind === "payment_due") return { phase: "payment_due", done: 1, detail: null, error: null, payment: { reason: hold.reason, failed: hold.failed } };
    }
    // An org that paid before onboarding asked for a recovery key: its agent was refused and will
    // stay refused until it has one, so waiting here would be waiting for ever.
    // Remembered on the draft, so that if the key is then saved but restarting provisioning fails,
    // the next visit still lands on the step that retries it rather than on a screen that waits.
    if (state?.status === "paid") {
      if (state.resumeAfterRecoveryKey) return { phase: "needs_recovery_key", done: 1, detail: null, error: null };
      const need = await recoveryKeyRequirement(orgId, { secured: agentSecuredDefault() });
      if (need.state === "needed" || need.state === "needed_via_backups") {
        await setOnboardingState(orgId, { resumeAfterRecoveryKey: true });
        return { phase: "needs_recovery_key", done: 1, detail: null, error: null };
      }
    }
    return { phase: "waiting", done: 1, detail: null, error: null };
  }
  const [agent, proxy] = await Promise.all([
    db.query.vm.findFirst({
      where: and(eq(vm.id, state.vmId), eq(vm.organizationId, orgId)),
      columns: { status: true, secured: true, provision: true, errorMessage: true },
    }),
    db.query.vm.findFirst({
      where: and(eq(vm.organizationId, orgId), eq(vm.role, "mitm")),
      columns: { status: true },
    }),
  ]);
  if (!agent) {
    return { phase: "failed", done: 1, detail: null, error: "ControlClaw couldn’t create your agent. Contact support." };
  }
  const setup = agent.provision;
  if (agent.status === "running") {
    return { phase: "ready", done: PROVISIONING_STEPS, detail: null, error: null };
  }
  if (agent.status === "error" || setup?.stage === "failed") {
    return {
      phase: "failed",
      done: 2,
      detail: setup?.task ?? null,
      error: agent.errorMessage || "Your agent’s setup failed. Rebuild it from the console.",
    };
  }

  let done = 1; // account & workspace
  if (agent.status !== "creating") done = 2; // server created
  const proxyUp = !agent.secured || proxy?.status === "running";
  if (done >= 2 && proxyUp) done = 3; // firewall in front of it
  if (done >= 3 && setup?.stage === "done") done = 5; // box setup finished; waiting for it to report ready
  const detail =
    setup?.stage === "done"
      ? "Starting OpenClaw and running health checks"
      : setup?.task
        ? `Installing: ${setup.task.replace(/^controlclaw : /, "")}`
        : agent.status === "creating"
          ? "Creating the server"
          : "Booting the server";
  return { phase: "provisioning", done, detail, error: null };
});

/**
 * Create the onboarding agent again, for an org that has paid but has no agent because it had no
 * recovery key when the payment landed (every org that signed up between T-58 and the recovery-key
 * step). The wizard calls this right after the key is saved. Does nothing once there is an agent.
 *
 * Two calls close together (a double click, a second tab) are collapsed: the Inngest event carries
 * an id per org and minute, which Inngest de-duplicates, and the agent's hostname is unique anyway,
 * so a second job that got through would fail on the name rather than make a second box.
 */
const resumeProvisioning = authedProcedure.handler(async ({ context }): Promise<{ ok: true }> => {
  const orgId = context.session.organizationId;
  if (!hasPermission(context.session.memberRole, "manageAgents")) {
    throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can create agents" });
  }
  const state = await getOnboardingState(orgId);
  if (!state || state.status !== "paid" || state.vmId) return { ok: true };
  const need = await recoveryKeyRequirement(orgId, { secured: agentSecuredDefault() });
  if (need.state === "needed" || need.state === "needed_via_backups") {
    throw new ORPCError("BAD_REQUEST", { message: "Save your recovery key first." });
  }
  if (billing.onboardingPaymentRequired()) {
    // The same job the payment webhook starts; it skips an org that is already provisioned.
    try {
      await jobs.send(
        agentProvisionRequested.create(
          { organizationId: orgId },
          { id: `onboarding-resume-${orgId}-${Math.floor(Date.now() / 60_000)}` },
        ),
      );
    } catch (error) {
      throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Couldn’t start creating your agent. Try again.", cause: error });
    }
    await setOnboardingState(orgId, { resumeAfterRecoveryKey: false });
    return { ok: true };
  }
  try {
    const result = await provisionOnboardingAgent(orgId);
    if ("vmId" in result && result.vmId) {
      await emit({
        type: "vm.create",
        organizationId: orgId,
        actorUserId: context.session.userId,
        payload: { vmId: result.vmId, name: state.agent?.slug ?? null, displayName: state.agent?.name ?? null, onboarding: true },
      });
    }
    await setOnboardingState(orgId, { resumeAfterRecoveryKey: false });
  } catch (error) {
    // As the no-payment path does: back to the plan step, where "Create my agent" retries. Not if a
    // concurrent call finished the job meanwhile, which this one's failure must not undo.
    const now = await getOnboardingState(orgId);
    if (now?.status !== "completed") await setOnboardingState(orgId, { status: "plan_selected", resumeAfterRecoveryKey: false });
    const message = error instanceof ProvisioningError ? error.message : "Couldn’t create your agent. Try again.";
    throw new ORPCError("INTERNAL_SERVER_ERROR", { message, cause: error });
  }
  return { ok: true };
});

/**
 * The amount of the open first invoice, for the provisioning screen's "Pay" button when the free
 * trial was refused. Read once when that screen appears (it asks Stripe). The button itself goes
 * through `/api/payments/first-invoice`. Null when nothing is open.
 */
const firstInvoice = authedProcedure.handler(async ({ context }): Promise<{ amountDueCents: number; currency: string } | null> => {
  if (!hasPermission(context.session.memberRole, "manageBilling")) throw new ORPCError("FORBIDDEN");
  const invoice = await billing.firstInvoice(context.session.organizationId).catch((error) => {
    console.error("[onboarding] could not read the first invoice", error);
    return null;
  });
  return invoice ? { amountDueCents: invoice.amountDueCents, currency: invoice.currency } : null;
});

export const onboardingRouter = { getState, getPlans, getPaymentMode, getTrialOffer, suggestAgentName, saveAgentConfig, savePlanSelection, getProvisioningProgress, resumeProvisioning, firstInvoice };
