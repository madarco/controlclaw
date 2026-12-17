import { count, eq } from "drizzle-orm";
import { dockerAgentsEnabled } from "@/lib/docker-agents";
import { billing } from "@/lib/billing/server";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { member, organization, user } from "@/lib/db/schema/auth";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { pendingWhere } from "@/app/(requests)/lib/requests.rpc";
import { runGetFirewallUsage } from "@/app/(metering)/lib/metering.rpc";
import { runGetIncludedAi } from "@/app/(llm)/lib/included-ai.server";
import { includedAiMeter } from "@/app/(llm)/lib/included-ai";
import { getOrgFirewallState } from "@/app/(mitm)/lib/firewall-state.server";
import { runGetKillSwitch } from "@/app/(kill)/lib/kill-switch.server";
import { toMemberRole } from "@/lib/permissions";
import { getSystemRoleOf } from "@/lib/system-role.server";
import { getUserPreferences } from "@/lib/user-preferences";
import type { OrganizationSummary } from "@/app/(iam)/lib/organizations.schema";
import { resolvePlanSlug } from "@/app/(agents)/lib/agent-quota";
import { agentDomainSuffix } from "@/app/(agents)/lib/agent-domain";
import { AgentDomainProvider } from "@/app/(agents)/components/AgentDomainProvider";
import { isSelfHosted, isSelfHostedDev } from "@/lib/runtime-env";
import { emailGoesToLog } from "@/lib/email";
import { planLabel } from "@/app/(iam)/lib/organization-settings.server";
import { twoFactorGateRedirect } from "@/app/(iam)/lib/two-factor-gate";
import { loadNavAlerts } from "../lib/nav-alerts.server";
import { ConsoleShell } from "./ConsoleShell";
import { resumeTourStep } from "@/app/(tour)/lib/tour-steps";

/**
 * Loads everything the console chrome needs (the user's organizations, the active one's plan,
 * pending requests, firewall) and renders it. Shared by /dashboard and /settings so both run on
 * the same shell.
 */
export async function ConsoleLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();

  // The organization may insist on a second factor. This is the one place both /dashboard and
  // /settings pass through, so the check lives here rather than on every page.
  const twoFactorSetup = await twoFactorGateRedirect({
    userId: session.userId,
    organizationId: session.organizationId,
  });
  if (twoFactorSetup) redirect(twoFactorSetup);

  const [orgs, pendingRow, systemRole, preferences] = await Promise.all([
    // Every organization the user belongs to — the sidebar switcher lists them, and the active one
    // is the session's. One query instead of one for the name and one for the list.
    db
      .select({ id: organization.id, name: organization.name, slug: organization.slug, role: member.role })
      .from(member)
      .innerJoin(organization, eq(member.organizationId, organization.id))
      .where(eq(member.userId, session.userId))
      .orderBy(organization.name),
    // Same predicate as the queue and the overview's "Waiting for you", so the sidebar badge and
    // the number next to it never disagree: an expired request is not waiting on anyone.
    db.select({ value: count() }).from(permissionRequest).where(pendingWhere(session.organizationId)),
    getSystemRoleOf(session.userId),
    getUserPreferences(session.userId),
  ]);

  // No row, or a canceled one, is "no plan yet": an org made from the switcher has none until
  // someone picks a plan. Free months count as a plan, and a subscription from the other Stripe
  // mode does not: `billing.planState` decides, as it does for the agent quota.
  // Both at once: the banner waits for the plan's hold only after its own reads.
  const statePending = billing.planState(session.organizationId);
  const [planState, planBanner] = await Promise.all([statePending, billing.planBanner(session.organizationId, statePending.then((s) => s.hold), new Date())]);
  const livePlan = planState.plan;

  // The guided tour runs once, for the owner who just came out of onboarding and still has a box
  // being built. `null` means: do not mount it.
  // Not on a self-hosted console: its owner came from the setup page, with no agent being built and
  // no included AI tokens for the tour to show (docs/features/self-hosted.md).
  const tourStep =
    session.memberRole === "owner" && !preferences.tour?.completedAt && !isSelfHosted() ? resumeTourStep(preferences.tour?.step) : null;

  const [firewallUsage, includedAi, firewallState, killSwitch, navAlerts] = await Promise.all([
    runGetFirewallUsage(session.organizationId),
    // The sidebar's usage card shows the included AI when the organization's agents run on it.
    runGetIncludedAi(session.organizationId, session.memberRole ?? "", new Date(), { modelPrices: false }).catch((error) => {
      console.error("[console] included AI could not be read", error);
      return null;
    }),
    getOrgFirewallState(session.organizationId),
    // In the chrome, not on a page: the emergency stop has to be two taps away from wherever
    // somebody happens to be, and its banner has to be over every page rather than one of them.
    runGetKillSwitch(session.organizationId, session.memberRole ?? ""),
    loadNavAlerts(session.organizationId),
  ]);

  const organizations: OrganizationSummary[] = orgs.map((o) => ({
    id: o.id,
    name: o.name,
    slug: o.slug,
    role: toMemberRole(o.role),
    plan: o.id === session.organizationId ? resolvePlanSlug(livePlan) : null,
    active: o.id === session.organizationId,
  }));

  const me = await db.query.user.findFirst({ where: eq(user.id, session.userId), columns: { email: true, emailVerified: true } });

  return (
    <AgentDomainProvider suffix={agentDomainSuffix()}>
    <ConsoleShell
      isSysadmin={systemRole !== null}
      organizations={organizations}
      activeOrganizationId={session.organizationId}
      // `subscription.plan` is a Stripe price id in production: show the plan's name (T-75).
      orgPlan={planLabel(livePlan)}
      orgHasPlan={livePlan !== null}
      memberRole={session.memberRole ?? undefined}
      pendingRequests={pendingRow[0]?.value ?? 0}
      navAlerts={navAlerts}
      firewallUsage={firewallUsage}
      aiUsage={includedAiMeter(includedAi)}
      firewallState={firewallState}
      killSwitch={killSwitch}
      planBanner={planBanner}
      unconfirmedEmail={me && !me.emailVerified ? me.email : null}
      selfHostedDev={isSelfHostedDev()}
      selfHosted={isSelfHosted()}
      dockerAgents={dockerAgentsEnabled()}
      linksInLog={emailGoesToLog()}
      tourStep={tourStep}
    >
      {children}
    </ConsoleShell>
    </AgentDomainProvider>
  );
}
