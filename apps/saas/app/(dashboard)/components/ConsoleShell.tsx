import { ConsoleWebMcp } from "./ConsoleWebMcp";
import { cn } from "@/lib/utils";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import type { FirewallUsage } from "@/app/(metering)/lib/metering.schema";
import type { IncludedAiMeter } from "@/app/(llm)/lib/included-ai";
import type { OrganizationSummary } from "@/app/(iam)/lib/organizations.schema";
import type { FirewallState } from "@/app/(mitm)/lib/firewall-state.schema";
import { killHeadline, type KillSwitchView } from "@/app/(kill)/lib/kill-switch.schema";
import { KillSwitchBanner } from "@/app/(kill)/components/KillSwitchBanner";
import { PlanBanner } from "@/lib/billing/banner";
import { ConfirmAddressNotice } from "@/app/(iam)/components/ConfirmAddressNotice";
import type { PlanBannerView } from "@/lib/billing/types";
import { ConsoleHeader } from "./ConsoleHeader";
import { ConsoleCrumbProvider } from "./ConsoleCrumb";
import type { NavAlerts } from "./console-nav";
import { ConsoleSidebar } from "./ConsoleSidebar";
import { ConsoleTour } from "@/app/(tour)/components/ConsoleTour";
import { PageHelpProvider } from "@/app/(tour)/components/PageHelp";
import { UpdateStatusProvider, type UpdateStatusView } from "@/app/(vm)/components/UpdateStatus";
import { SelfHostedDevBanner } from "./SelfHostedDevBanner";
import { SelfHostedProvider } from "@/lib/self-hosted-context";

interface ConsoleShellProps {
  /** `admin` renders the system admin panel in the same frame; the org props are then unused. */
  variant?: "console" | "admin";
  isSysadmin?: boolean;
  organizations: OrganizationSummary[];
  activeOrganizationId: string;
  orgPlan?: string;
  /** False when the active organization has no live plan: the switcher offers "Pick a plan". */
  orgHasPlan?: boolean;
  /** Resolved server-side so permission-gated nav items don't flash in after hydration. */
  memberRole?: MemberRole;
  pendingRequests?: number;
  /** The sidebar's attention dots. */
  navAlerts?: NavAlerts;
  firewallUsage?: FirewallUsage;
  /** The included AI used against what the plan includes; null when the agents run on their own keys. */
  aiUsage?: IncludedAiMeter | null;
  firewallState?: FirewallState;
  killSwitch?: KillSwitchView;
  /** The line about paid time ending or having ended (`plan-banner.ts`); null when there is nothing to say. */
  planBanner?: PlanBannerView | null;
  /** The signed-in account's address when it was never confirmed: the banner row offers the link. */
  unconfirmedEmail?: string | null;
  /** A self-hosted console for development (`SELF_HOSTED_DEV`): every page says so. */
  selfHostedDev?: boolean;
  /** A self-hosted console (`SELF_HOSTED`): one organization, no included AI, no billing links. */
  selfHosted?: boolean;
  /** A self-hosted console with no email set up: invitation links are in its log. */
  linksInLog?: boolean;
  /** This console creates agents in Docker (`dockerAgentsEnabled()`): the sidebar shows Private cloud. */
  dockerAgents?: boolean;
  /** Index to start the console tour at, or `null` when the user has already seen it. */
  tourStep?: number | null;
  /** A fixed update status for `/demo` pages, instead of the live plan read. */
  updateStatusDemo?: UpdateStatusView;
  children: React.ReactNode;
}

export function ConsoleShell({
  variant = "console",
  isSysadmin,
  organizations,
  activeOrganizationId,
  orgPlan,
  orgHasPlan,
  memberRole,
  pendingRequests,
  navAlerts,
  firewallUsage,
  aiUsage,
  firewallState,
  killSwitch,
  planBanner = null,
  unconfirmedEmail = null,
  selfHostedDev = false,
  selfHosted = false,
  linksInLog = false,
  dockerAgents = false,
  tourStep = null,
  updateStatusDemo,
  children,
}: ConsoleShellProps) {
  // The banner is a row of its own so it pushes the console down rather than floating over the
  // header's own controls on a phone. Whether there is one is decided HERE rather than by asking
  // whether the element exists: `<KillSwitchBanner>` renders null when nothing is stopped, and an
  // element that renders null is still truthy — so every console page was getting a third grid row
  // it never used.
  const showKillBanner = killSwitch !== undefined && killHeadline(killSwitch) !== null;
  // One banner row at most: the emergency stop is the more urgent of the two. A self-hosted dev
  // console's notice shares that row, under whichever of them is showing.
  // The confirm-your-address notice comes last: only when neither of them is showing.
  const showAddress = !showKillBanner && !planBanner && !!unconfirmedEmail;
  const showBanner = showKillBanner || !!planBanner || selfHostedDev || showAddress;
  const banner = showKillBanner ? (
    <KillSwitchBanner view={killSwitch!} />
  ) : planBanner ? (
    <PlanBanner view={planBanner} />
  ) : showAddress ? (
    <ConfirmAddressNotice email={unconfirmedEmail!} bar />
  ) : null;
  // Update everything does both halves, so it is offered to whoever may do both.
  const canUpdateAll =
    variant === "console" && !!memberRole && hasPermission(memberRole, "manageAgents") && hasPermission(memberRole, "manageFirewall");
  return (
    <SelfHostedProvider selfHosted={selfHosted} linksInLog={linksInLog} dockerAgents={dockerAgents}>
    <UpdateStatusProvider enabled={canUpdateAll} demo={updateStatusDemo}>
      <ConsoleCrumbProvider>
        <PageHelpProvider memberRole={variant === "console" ? memberRole : null}>
        {/* `relative` here and on <main> is load-bearing. An absolutely positioned element with no
            positioned ancestor (an `sr-only` label, say) is laid out against the viewport, and
            `overflow` only clips descendants whose containing block is inside the clipping box. Such
            an element far down a page then made the document itself taller than the screen, so the
            wheel over the sidebar scrolled the whole console up over blank space. */}
        <div className={cn("relative grid h-screen w-full overflow-hidden bg-bg-2",showBanner ? "grid-rows-[auto_58px_1fr]" : "grid-rows-[58px_1fr]")}>
          {selfHostedDev ? (
            <div>
              {banner}
              <SelfHostedDevBanner />
            </div>
          ) : banner}
          <ConsoleHeader
            variant={variant}
            isSysadmin={isSysadmin}
            organizations={organizations}
            activeOrganizationId={activeOrganizationId}
            orgPlan={orgPlan}
            orgHasPlan={orgHasPlan}
            memberRole={memberRole}
            pendingRequests={pendingRequests}
            navAlerts={navAlerts}
            firewallUsage={firewallUsage}
            aiUsage={aiUsage}
            firewallState={firewallState}
            killSwitch={killSwitch}
          />
          <div className="grid min-h-0 grid-cols-1 md:grid-cols-[248px_1fr]">
            <ConsoleSidebar
              variant={variant}
              organizations={organizations}
              activeOrganizationId={activeOrganizationId}
              orgPlan={orgPlan}
              orgHasPlan={orgHasPlan}
              memberRole={memberRole}
              pendingRequests={pendingRequests}
              navAlerts={navAlerts}
              firewallUsage={firewallUsage}
              aiUsage={aiUsage}
              firewallState={firewallState}
            />
            <main className="relative min-w-0 overflow-y-auto border border-line bg-surface shadow-sm md:mr-2 md:mb-2 md:rounded-tl-2xl">
              {variant === "console" && memberRole ? <ConsoleWebMcp memberRole={memberRole} activeOrganizationId={activeOrganizationId}>{children}</ConsoleWebMcp> : children}
            </main>
          </div>
          {tourStep !== null ? <ConsoleTour initialStep={tourStep} /> : null}
        </div>
        </PageHelpProvider>
      </ConsoleCrumbProvider>
    </UpdateStatusProvider>
    </SelfHostedProvider>
  );
}
