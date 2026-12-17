import "server-only";
import { billing } from "@/lib/billing/server";
import * as React from "react";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { member, user } from "@/lib/db/schema/auth";
import { readyPoolPair } from "@/lib/db/schema/ready-pool";
import { vm } from "@/lib/db/schema/vm";
import { sendEmail } from "@/lib/email";
import { WelcomeTemplate, type WelcomeTemplateProps } from "@/lib/emails/welcome";
import { recordSignupStep } from "@/lib/admin/server";
import { claimWelcomeEmail, getOnboardingState, welcomeDueFor } from "@/lib/onboarding";
import { emailBaseUrl, orgLink } from "@/lib/org-link";

/** "22 November 2026": the day a trial ends, in the time zone chosen in onboarding (UTC without one). */
export function formatTrialEnd(at: Date, timeZone?: string): string {
  const options = { day: "numeric", month: "long", year: "numeric" } as const;
  try {
    return at.toLocaleDateString("en-GB", { ...options, timeZone: timeZone || "UTC" });
  } catch {
    return at.toLocaleDateString("en-GB", { ...options, timeZone: "UTC" });
  }
}

/**
 * The day the free trial ends, when the email should say it: the plan is in its 14-day trial (free
 * months also show as `trialing` in Stripe, and `billing.planState` tells them apart), and it is not set
 * to cancel, so the card really is charged after it.
 */
async function trialEnd(organizationId: string, now: Date): Promise<Date | null> {
  const [plan, sub] = await Promise.all([billing.planState(organizationId, now), billing.currentSubscription(organizationId)]);
  if (!plan.trialing || !sub?.trialEnd || sub.trialEnd <= now || sub.cancelAtPeriodEnd) return null;
  return sub.trialEnd;
}

/**
 * Who gets the welcome and what it says: the owner who signed up (the first owner of the
 * organization), the agent's name, the link to it, and the trial's end when there is one.
 * Null when there is no owner to send to.
 */
export async function composeWelcomeEmail(
  organizationId: string,
  vmId: string,
  now = new Date(),
): Promise<{ to: string; subject: string; props: WelcomeTemplateProps } | null> {
  const [owner, agent, ends, state] = await Promise.all([
    db
      .select({ email: user.email, name: user.name })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, organizationId), eq(member.role, "owner")))
      .orderBy(asc(member.createdAt))
      .limit(1)
      .then((rows) => rows[0]),
    db.query.vm.findFirst({ where: eq(vm.id, vmId), columns: { name: true }, with: { config: { columns: { metadata: true } } } }),
    trialEnd(organizationId, now),
    getOnboardingState(organizationId),
  ]);
  if (!owner?.email) return null;

  const agentName = agent?.config?.metadata?.displayName || agent?.name || "Your agent";
  // Absolute always: a relative href in an email is a dead link.
  const link = orgLink(emailBaseUrl() || "https://controlclaw.com", organizationId, `/dashboard/agents/${vmId}`);
  return {
    to: owner.email,
    subject: `Welcome to ControlClaw: ${agentName} is ready`,
    props: {
      name: owner.name && owner.name !== owner.email ? owner.name : undefined,
      agentName,
      link,
      trialEndsOn: ends ? formatTrialEnd(ends, state?.agent?.timeZone) : undefined,
    },
  };
}

/**
 * Send the welcome email when the agent onboarding created is running (docs/email.md). Called from
 * the places that can see that happen first: the box's ready report (`finishVmReady`), a ready-pool
 * pair becoming active (`advancePoolClaim`), and the end of `provisionOnboardingAgent`, for a pool
 * box that was running before onboarding recorded its id. `claimWelcomeEmail` makes it once per
 * organization whichever runs first or however often. Never throws: the agent is up either way.
 */
export async function sendWelcomeWhenAgentReady(organizationId: string, vmId: string): Promise<boolean> {
  try {
    // Cheap reads first, so the ready report of every other box costs one select.
    if (!welcomeDueFor(await getOnboardingState(organizationId), vmId)) return false;
    const box = await db.query.vm.findFirst({ where: and(eq(vm.id, vmId), eq(vm.organizationId, organizationId)), columns: { status: true, role: true } });
    if (box?.status !== "running" || box.role !== "openclaw") return false;
    // A pool box is `running` before its pair is confirmed, and a failed handoff rebuilds it. Its
    // welcome waits for the pair to be active (`advancePoolClaim` calls this again then).
    const handoff = await db.query.readyPoolPair.findFirst({
      where: and(eq(readyPoolPair.agentVmId, vmId), inArray(readyPoolPair.state, ["claimed", "retiring", "fallback"])),
      columns: { id: true },
    });
    if (handoff) return false;

    const email = await composeWelcomeEmail(organizationId, vmId);
    if (!email) {
      console.warn("[welcome] no owner to send the welcome email to", { organizationId, vmId });
      return false;
    }
    if (!(await claimWelcomeEmail(organizationId, vmId))) return false;
    // The funnel's last step (docs/features/signup-funnel.md): once per organization, like the claim.
    await recordSignupStep("agent_ready", { organizationId, detail: { vmId } });
    await sendEmail(email.to, email.subject, React.createElement(WelcomeTemplate, email.props));
    return true;
  } catch (error) {
    console.error("[welcome] could not send the welcome email", { organizationId, vmId, error });
    return false;
  }
}
