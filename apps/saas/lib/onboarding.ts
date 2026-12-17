import "server-only";
import { db } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { eq } from "drizzle-orm";

/**
 * Onboarding draft state held on `organization.metadata` (a free-form JSON text column) until
 * payment is confirmed. The agent/VM is only provisioned once the Stripe webhook flips the flow
 * to `paid` and the provisioning job completes (`completed`). See docs / onboarding flow.
 *
 *   pending       → org created at signup, nothing chosen yet
 *   configured    → agent name/template/channels chosen (step 2)
 *   plan_selected → plan chosen, Stripe Checkout opened (step 3)
 *   paid          → checkout.session.completed received; provisioning requested
 *   completed     → agent provisioned; onboarding done (owner no longer redirected)
 */
export type OnboardingStatus = "pending" | "configured" | "plan_selected" | "paid" | "completed";

export type OnboardingAgentDraft = {
  name: string;
  slug: string;
  template: string;
  /** One line about the agent, and who chose its template (their confirmation of its settings steps). */
  note?: string;
  timeZone?: string;
  configuredByUserId?: string;
  channels: string[];
  /**
   * Machine size and Hetzner location chosen in step 2, or absent when the person left "Size and
   * location" collapsed. `provisionOnboardingAgent` passes them straight through, and absent there
   * means the same thing it means everywhere else: the recommended size, in the default region.
   */
  size?: string;
  location?: string;
};

export type OnboardingPlanDraft = {
  name: string;
  priceId: string;
  interval: "monthly" | "yearly";
  quantity: number;
};

export type OnboardingState = {
  status: OnboardingStatus;
  agent?: OnboardingAgentDraft;
  plan?: OnboardingPlanDraft;
  /** Set once the agent VM is provisioned. */
  vmId?: string;
  /** ISO-8601 timestamp set when onboarding completes. */
  completedAt?: string;
  /**
   * Paid, but the agent was refused for want of a recovery key. Set when that is noticed, cleared
   * once provisioning has been started again (`onboarding.resumeProvisioning`), so a resume that
   * failed after the key was saved still brings the person back to the step that retries it.
   */
  resumeAfterRecoveryKey?: boolean;
  /**
   * Set at sign-up: the owner gets the welcome email ("<agent> is ready") once the agent onboarding
   * created is running. Organizations made before this flag existed got their welcome at sign-up,
   * so they have no flag and get nothing more.
   */
  welcomePending?: boolean;
  /** ISO-8601 timestamp: the welcome email was claimed and sent. Never cleared, so it goes once. */
  welcomeSentAt?: string;
};

type OrgMetadata = {
  onboarding?: OnboardingState;
  [key: string]: unknown;
};

function parseMetadata(raw: string | null | undefined): OrgMetadata {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as OrgMetadata) : {};
  } catch {
    return {};
  }
}

export async function getOnboardingState(organizationId: string): Promise<OnboardingState | null> {
  const org = await db.query.organization.findFirst({
    where: eq(organization.id, organizationId),
    columns: { metadata: true },
  });
  if (!org) return null;
  return parseMetadata(org.metadata).onboarding ?? null;
}

/**
 * Read the org's `metadata.onboarding` with the row locked, and write back what `change` returns
 * (null writes nothing). Every writer goes through here, so two of them at once (the welcome claim
 * and an onboarding step) cannot drop each other's fields. Other metadata keys are kept.
 */
async function updateOnboardingState(
  organizationId: string,
  change: (current: OnboardingState | null) => OnboardingState | null,
): Promise<OnboardingState | null> {
  return db.transaction(async (tx) => {
    const [org] = await tx.select({ metadata: organization.metadata }).from(organization).where(eq(organization.id, organizationId)).for("update");
    const metadata = parseMetadata(org?.metadata);
    const next = change(metadata.onboarding ?? null);
    if (!next) return null;
    metadata.onboarding = next;
    await tx.update(organization).set({ metadata: JSON.stringify(metadata) }).where(eq(organization.id, organizationId));
    return next;
  });
}

/**
 * Shallow-merge the provided fields onto the org's onboarding draft (callers pass complete
 * `agent`/`plan` objects).
 */
export async function setOnboardingState(organizationId: string, partial: Partial<OnboardingState>): Promise<OnboardingState> {
  return (await updateOnboardingState(organizationId, (current) => ({ ...(current ?? { status: "pending" }), ...partial })))!;
}

/** The welcome email is still due for the agent `vmId`: the flag from sign-up is set, it has not gone, and `vmId` is the onboarding agent. */
export function welcomeDueFor(state: OnboardingState | null | undefined, vmId: string): boolean {
  return !!state?.welcomePending && !state.welcomeSentAt && state.vmId === vmId;
}

/**
 * Claim the welcome email for the agent `vmId`: true at most once per organization. The caller
 * sends after a true. A send that then fails is not retried: a second welcome is worse than a
 * missing one.
 */
export async function claimWelcomeEmail(organizationId: string, vmId: string): Promise<boolean> {
  const claimed = await updateOnboardingState(organizationId, (current) =>
    current && welcomeDueFor(current, vmId) ? { ...current, welcomePending: false, welcomeSentAt: new Date().toISOString() } : null,
  );
  return claimed !== null;
}

export function isOnboardingComplete(state: OnboardingState | null | undefined): boolean {
  return state?.status === "completed";
}

/**
 * Back to the plan step, for an organization whose subscription ended before its first agent was made
 * (a reused trial card canceled, or never confirmed). Only from `paid` with no agent: an organization
 * that has its agent keeps its place. True when it moved.
 */
export async function returnToPlanStep(organizationId: string): Promise<boolean> {
  const next = await updateOnboardingState(organizationId, (current) => (current?.status === "paid" && !current.vmId ? { ...current, status: "plan_selected" } : null));
  return !!next;
}
