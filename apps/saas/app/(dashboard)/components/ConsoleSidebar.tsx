"use client";

import Link from "next/link";
import { ShieldAlert, ShieldCheck, Zap } from "lucide-react";
import { cn } from "@/lib/utils";
import { hasPermission, useSession } from "@/lib/auth.client";
import type { MemberRole } from "@/lib/permissions";
import { OrgSwitcher } from "@/app/(iam)/components/OrgSwitcher";
import { billingFlags } from "@/lib/billing/flags";
import { AdminSidebarNav } from "@/lib/admin/ui";
import type { OrganizationSummary } from "@/app/(iam)/lib/organizations.schema";
import type { FirewallUsage } from "@/app/(metering)/lib/metering.schema";
import { formatTokens, INCLUDED_AI_WARN_PERCENT, type IncludedAiMeter } from "@/app/(llm)/lib/included-ai";
import { UsageBar } from "./console-ui";
import { useConsolePathname } from "./ConsolePathname";
import type { FirewallState } from "@/app/(mitm)/lib/firewall-state.schema";
import {
  CONSOLE_MONITOR,
  CONSOLE_CONFIGURE,
  primaryItems as primaryNavItems,
  isNavActive,
  navItemsFor,
  type ConsoleNavItem,
  type NavAlerts,
  type NavAlertTone,
} from "./console-nav";
import { countLabel } from "../lib/format";
import { useDockerAgents } from "@/lib/self-hosted-context";

interface NavItemRenderProps {
  item: ConsoleNavItem;
  pathname: string;
  count?: number;
  /** A dot after the label: something on that page needs attention. */
  alert?: NavAlertTone;
  onNavigate?: () => void;
}

const ALERT_LABEL: Record<NavAlertTone, string> = { err: "needs attention", warn: "has something to fix" };

export function ConsoleNavLink({ item, pathname, count, alert, onNavigate }: NavItemRenderProps) {
  const Icon = item.icon;
  const active = isNavActive(pathname, item);
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      data-tour={item.tourId}
      className={cn(
        "group relative flex items-center gap-[11px] rounded-lg px-[10px] py-2 text-[13.5px]",
        active
          ? "bg-surface font-semibold text-ink shadow-sm"
          : "text-ink-2 hover:bg-bg",
      )}
    >
      <Icon
        className={cn(
          "h-4 w-4 shrink-0",
          active ? "text-brand" : "text-ink-2",
        )}
      />
      <span className="truncate">{item.label}</span>
      {alert ? (
        <span
          role="img"
          aria-label={ALERT_LABEL[alert]}
          data-testid={`nav-alert-${item.alertKey}`}
          className={cn(
            "h-[7px] w-[7px] shrink-0 rounded-full ring-2 ring-bg-2",
            alert === "err" ? "bg-block" : "bg-ask",
            count && count > 0 ? "" : "ml-auto",
          )}
        />
      ) : null}
      {count && count > 0 ? (
        <span className="ml-auto inline-grid min-w-[18px] h-[18px] px-[5px] place-items-center rounded-full border border-ask-border bg-ask-soft text-[11px] font-semibold text-ask-fg">
          {count}
        </span>
      ) : null}
    </Link>
  );
}

interface ConsoleSidebarNavProps {
  /** Every organization the user belongs to — the switcher lists them. */
  organizations: OrganizationSummary[];
  activeOrganizationId: string;
  orgPlan?: string;
  /** False when the active organization has no live plan: the switcher offers "Pick a plan". */
  orgHasPlan?: boolean;
  /** Role resolved on the server; the client session is only a fallback. */
  memberRole?: MemberRole;
  pendingRequests?: number;
  navAlerts?: NavAlerts;
  firewallUsage?: FirewallUsage;
  /** The included AI used against what the plan includes; null when the agents run on their own keys. */
  aiUsage?: IncludedAiMeter | null;
  firewallState?: FirewallState;
  /** Called when any nav link is clicked — used by the mobile Sheet to close itself on navigation. */
  onNavigate?: () => void;
}

function countFor(item: ConsoleNavItem, counts: { requests?: number }): number | undefined {
  if (item.countKey === "requests") return counts.requests;
  return undefined;
}

/** Shared nav body used by both the desktop sidebar and the mobile Sheet. */
export function ConsoleSidebarNav({
  organizations,
  activeOrganizationId,
  orgPlan,
  orgHasPlan,
  memberRole,
  pendingRequests,
  navAlerts = {},
  firewallUsage,
  aiUsage,
  firewallState = "active",
  onNavigate,
}: ConsoleSidebarNavProps) {
  const pathname = useConsolePathname() ?? "/dashboard";
  const { data: session } = useSession();
  const counts = { requests: pendingRequests };
  // Prefer the server-resolved role: filtering on the client session alone would render the
  // Configure group empty on the first paint and pop the items in after hydration.
  const role = memberRole ?? session?.memberRole;
  const canManageFirewall = !!role && hasPermission(role, "manageFirewall");
  // Private cloud is a self-hosted console's only (docs/features/private-cloud.md), under Firewall.
  const dockerAgents = useDockerAgents();
  const primaryItems = navItemsFor(primaryNavItems(dockerAgents), role);
  const monitorItems = navItemsFor(CONSOLE_MONITOR, role);
  const configureItems = navItemsFor(CONSOLE_CONFIGURE, role);

  return (
    <div className="flex h-full min-h-0 flex-col px-3 pb-4">
      <OrgSwitcher
        organizations={organizations}
        activeOrganizationId={activeOrganizationId}
        activePlan={orgPlan}
        // Only owners and admins can open the plan page; a member just reads "No plan yet".
        pickPlanHref={billingFlags.enabled && orgHasPlan === false && !!role && hasPermission(role, "manageBilling") ? billingFlags.upgradeHref : undefined}
      />

      <nav className="min-h-[160px] flex-1 overflow-y-auto">
        <div className="flex flex-col gap-0.5">
          {primaryItems.map((item) => (
            <ConsoleNavLink
              key={item.href}
              item={item}
              pathname={pathname}
              count={countFor(item, counts)}
              alert={item.alertKey ? navAlerts[item.alertKey] : undefined}
              onNavigate={onNavigate}
            />
          ))}
        </div>

        <SectionLabel>Monitor</SectionLabel>
        <div className="flex flex-col gap-0.5">
          {monitorItems.map((item) => (
            <ConsoleNavLink
              key={item.href}
              item={item}
              pathname={pathname}
              count={countFor(item, counts)}
              alert={item.alertKey ? navAlerts[item.alertKey] : undefined}
              onNavigate={onNavigate}
            />
          ))}
        </div>

        {configureItems.length > 0 ? <SectionLabel>Configure</SectionLabel> : null}
        <div className="flex flex-col gap-0.5">
          {configureItems.map((item) => (
            <ConsoleNavLink
              key={item.href}
              item={item}
              pathname={pathname}
              count={countFor(item, counts)}
              alert={item.alertKey ? navAlerts[item.alertKey] : undefined}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      </nav>

      <div data-tour="firewall">
        {firewallState === "active" ? (
          // A member reads the usage but has no firewall page to go to, so the card is not a link
          // for them (see requirePagePermission on /dashboard/firewall).
          <FirewallUsageCard href={canManageFirewall ? "/dashboard/firewall" : undefined} onNavigate={onNavigate}>
            <div className="flex items-center gap-[7px] text-[12.5px] font-semibold text-ink">
              <Zap className="h-[13px] w-[13px] text-brand" />
              {aiUsage ? "Usage" : "Firewall usage"}
            </div>
            {/* The bar is the included AI, the one allowance here that runs out. The firewall's
                requests have no limit, so they are only a count. */}
            {aiUsage ? <IncludedAiLine meter={aiUsage} /> : null}
            {firewallUsage ? (
              <div className="mt-[7px] text-[11.5px] text-ink-2" data-testid="firewall-usage-requests">
                {countLabel(firewallUsage.requestsThisMonth)} {firewallUsage.requestsThisMonth === 1 ? "request" : "requests"} this month
              </div>
            ) : null}
          </FirewallUsageCard>
        ) : (
          <FirewallInactiveCard state={firewallState} onNavigate={onNavigate} canManage={canManageFirewall} />
        )}
      </div>
    </div>
  );
}

/** The included AI in the usage card: a bar that turns amber near the end, and the tokens used. */
function IncludedAiLine({ meter }: { meter: IncludedAiMeter }) {
  const nearEnd = meter.percent >= INCLUDED_AI_WARN_PERCENT;
  return (
    <>
      <UsageBar className="mt-[9px]" percent={meter.percent} warnAt={INCLUDED_AI_WARN_PERCENT} />
      <div
        className={cn("mt-[7px] text-[11.5px]", nearEnd ? "font-medium text-ask-fg" : "text-ink-2")}
        data-testid={nearEnd ? "usage-ai-near-end" : "usage-ai"}
      >
        {formatTokens(meter.usedTokens)} of {formatTokens(meter.includedTokens)} AI tokens used
      </div>
    </>
  );
}

/** The usage card: a link to the firewall page for those who can open it, a plain card otherwise. */
function FirewallUsageCard({
  href,
  onNavigate,
  children,
}: {
  href?: string;
  onNavigate?: () => void;
  children: React.ReactNode;
}) {
  const className =
    "mt-[14px] block rounded-xl border border-line bg-surface p-3 transition-colors hover:border-brand/40 hover:bg-bg-2";
  if (!href) {
    return (
      <div className={className} data-testid="firewall-widget">
        {children}
      </div>
    );
  }
  return (
    <Link href={href} onClick={onNavigate} className={className} data-testid="firewall-widget">
      {children}
    </Link>
  );
}

const INACTIVE_COPY: Record<Exclude<FirewallState, "active">, { title: string; text: string; tone: "ask" | "muted" }> = {
  starting: {
    title: "Firewall starting",
    text: "It checks traffic once your first agent is running.",
    tone: "muted",
  },
  inactive: {
    title: "Firewall off",
    text: "Your agents run without the firewall, so nothing they send is checked or logged.",
    tone: "ask",
  },
  none: {
    title: "No firewall yet",
    text: "The firewall starts with your first agent.",
    tone: "muted",
  },
};

function FirewallInactiveCard({
  state,
  onNavigate,
  canManage,
}: {
  state: Exclude<FirewallState, "active">;
  onNavigate?: () => void;
  canManage: boolean;
}) {
  const copy = INACTIVE_COPY[state];
  const Icon = copy.tone === "ask" ? ShieldAlert : ShieldCheck;
  const className = cn(
    "mt-[14px] block rounded-xl border p-3 transition-colors",
    canManage && "hover:border-brand/40",
    copy.tone === "ask" ? "border-ask-border bg-ask-soft" : "border-line bg-surface",
  );
  const Wrapper = ({ children }: { children: React.ReactNode }) =>
    canManage ? (
      <Link href="/dashboard/firewall" onClick={onNavigate} className={className} data-testid="firewall-inactive">
        {children}
      </Link>
    ) : (
      <div className={className} data-testid="firewall-inactive">
        {children}
      </div>
    );
  return (
    <Wrapper>
      <div className={cn("flex items-center gap-[7px] text-[12.5px] font-semibold", copy.tone === "ask" ? "text-ask-fg" : "text-ink")}>
        <Icon className={cn("h-[13px] w-[13px]", copy.tone === "ask" ? "text-ask-fg" : "text-ink-2")} />
        {copy.title}
      </div>
      <div className={cn("mt-[7px] text-[11.5px]", copy.tone === "ask" ? "text-ask-fg/90" : "text-ink-2")}>{copy.text}</div>
    </Wrapper>
  );
}

export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-[10px] pt-[14px] pb-[6px] text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-2/70">
      {children}
    </div>
  );
}

interface ConsoleSidebarProps {
  /** `admin` swaps the organization nav for the system admin panel's. */
  variant?: "console" | "admin";
  organizations: OrganizationSummary[];
  activeOrganizationId: string;
  orgPlan?: string;
  /** False when the active organization has no live plan: the switcher offers "Pick a plan". */
  orgHasPlan?: boolean;
  memberRole?: MemberRole;
  pendingRequests?: number;
  navAlerts?: NavAlerts;
  firewallUsage?: FirewallUsage;
  /** The included AI used against what the plan includes; null when the agents run on their own keys. */
  aiUsage?: IncludedAiMeter | null;
  firewallState?: FirewallState;
}

/** Desktop-only fixed sidebar. On <md the nav lives in the mobile Sheet inside ConsoleHeader. */
export function ConsoleSidebar({
  variant = "console",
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
}: ConsoleSidebarProps) {
  return (
    // min-h-0 caps the aside at its grid row (grid items default to min-height: auto), so the nav
    // scrolls and the firewall card stays pinned at the bottom. On a viewport too short even for
    // the nav's minimum height, the whole sidebar scrolls instead.
    <aside className="hidden md:flex min-h-0 w-[248px] shrink-0 flex-col overflow-y-auto bg-bg-2">
      {variant === "admin" ? (
        <AdminSidebarNav />
      ) : (
        <ConsoleSidebarNav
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
      )}
    </aside>
  );
}
