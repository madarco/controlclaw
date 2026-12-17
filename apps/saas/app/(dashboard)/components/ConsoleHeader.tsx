"use client";

import { WebMcpPanel } from "@/components/webmcp/WebMcpPanel";
import { useState } from "react";
import Link from "next/link";
import { Bell, Menu } from "lucide-react";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import type { MemberRole } from "@/lib/permissions";
import type { FirewallUsage } from "@/app/(metering)/lib/metering.schema";
import type { IncludedAiMeter } from "@/app/(llm)/lib/included-ai";
import type { OrganizationSummary } from "@/app/(iam)/lib/organizations.schema";
import type { FirewallState } from "@/app/(mitm)/lib/firewall-state.schema";
import type { KillSwitchView } from "@/app/(kill)/lib/kill-switch.schema";
import { KillSwitchButton } from "@/app/(kill)/components/KillSwitchButton";
import { ConsoleUpdateButton } from "@/app/(vm)/components/UpdateStatus";
import { ConsoleBrandMark } from "./ConsoleBrandMark";
import { ConsoleSearch } from "./ConsoleSearch";
import { ConsoleSidebarNav } from "./ConsoleSidebar";
import { UserMenu } from "./UserMenu";
import { findActiveNavItem, type NavAlerts } from "./console-nav";
import { useConsoleCrumb } from "./ConsoleCrumb";
import { useConsolePathname } from "./ConsolePathname";
import { AdminSidebarNav } from "@/lib/admin/ui";
import { ADMIN_NAV } from "@/lib/admin/ui";

interface ConsoleHeaderProps {
  /** `admin` is the system admin panel: its own nav and breadcrumb, no search or notifications. */
  variant?: "console" | "admin";
  /** Shows the "System admin" entry in the user menu. */
  isSysadmin?: boolean;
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
  killSwitch?: KillSwitchView;
}

export function ConsoleHeader({
  variant = "console",
  isSysadmin = false,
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
}: ConsoleHeaderProps) {
  const pathname = useConsolePathname();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const isAdmin = variant === "admin";
  const home = isAdmin ? { href: "/admin", label: "System admin" } : { href: "/dashboard", label: "Console" };
  const activeItem = findActiveNavItem(pathname ?? home.href, isAdmin ? ADMIN_NAV : undefined);
  const isHome = activeItem.href === home.href;
  // The page's own name under its nav item ("Agents › marcobot15"); the admin panel sets none.
  const crumb = useConsoleCrumb();

  return (
    <header className="grid h-[58px] grid-cols-[auto_1fr_auto] items-center bg-bg-2 md:grid-cols-[248px_minmax(0,1fr)_auto]">
      {/* Brand column — sits over the sidebar on desktop. */}
      <div className="flex h-full items-center gap-2 px-3 md:px-[18px] md:gap-[9px]">
        <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
          <SheetTrigger asChild>
            <button
              type="button"
              aria-label="Open navigation"
              className="md:hidden inline-flex h-8 w-8 items-center justify-center rounded-md text-ink-2 hover:bg-bg hover:text-ink"
            >
              <Menu className="h-4 w-4" />
            </button>
          </SheetTrigger>
          <SheetContent side="left" className="w-72 p-0 bg-bg-2">
            <SheetTitle className="sr-only">{isAdmin ? "System admin navigation" : "Console navigation"}</SheetTitle>
            {isAdmin ? (
              <AdminSidebarNav onNavigate={() => setMobileNavOpen(false)} />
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
                onNavigate={() => setMobileNavOpen(false)}
              />
            )}
          </SheetContent>
        </Sheet>

        <Link href={home.href} aria-label={`ControlClaw ${home.label}`} className="flex items-center gap-[9px]">
          <ConsoleBrandMark size={26} />
          <span className="hidden sm:inline text-[15px] font-semibold tracking-[-0.01em] text-ink">
            ControlClaw <span className="font-medium text-ink-2">{isAdmin ? "Admin" : "Console"}</span>
          </span>
        </Link>
      </div>

      {/* Center — breadcrumb. It gives way first: it truncates rather than pushing the right-hand
          controls off the edge. */}
      <nav className="hidden md:flex min-w-0 items-center gap-[7px] overflow-hidden whitespace-nowrap px-[18px] text-[13px] text-ink-2">
        {isHome && !crumb ? (
          <span className="text-ink font-medium">{home.label}</span>
        ) : (
          <>
            <Link href={home.href} className="hover:text-ink">
              {home.label}
            </Link>
            <span className="text-line-2">›</span>
            {crumb ? (
              <>
                <Link href={activeItem.href} className="shrink-0 hover:text-ink">
                  {activeItem.label}
                </Link>
                <span className="text-line-2">›</span>
                {crumb.href ? (
                  <Link href={crumb.href} className="truncate font-medium text-ink" data-testid="console-crumb">
                    {crumb.label}
                  </Link>
                ) : (
                  <span className="truncate font-medium text-ink" data-testid="console-crumb">
                    {crumb.label}
                  </span>
                )}
              </>
            ) : (
              <span className="truncate text-ink font-medium">{activeItem.label}</span>
            )}
          </>
        )}
      </nav>

      {/* Right column — search, bell, user menu. */}
      <div className="ml-auto flex items-center gap-2 px-3 md:gap-[14px] md:px-[18px]">
        {isAdmin ? null : (
          <>
            <ConsoleSearch />
            <WebMcpPanel />
            {/* Only when something can be updated; the reader's permissions decide whether it is
                ever read (`ConsoleShell`). */}
            <ConsoleUpdateButton />
            {killSwitch ? <KillSwitchButton view={killSwitch} canManage={killSwitch.canManage} /> : null}
            <Link
              href="/dashboard/requests"
              aria-label="Notifications"
              className="relative inline-grid h-[34px] w-[34px] place-items-center rounded-[9px] border border-line bg-surface text-ink-2 hover:bg-bg-2 hover:text-ink"
            >
              <Bell className="h-4 w-4" />
              {pendingRequests && pendingRequests > 0 ? (
                <span className="absolute top-[7px] right-[8px] h-[7px] w-[7px] rounded-full bg-ask ring-[1.5px] ring-surface" />
              ) : null}
            </Link>
          </>
        )}
        <UserMenu variant={variant} isSysadmin={isSysadmin || isAdmin} memberRole={memberRole} />
      </div>
    </header>
  );
}
