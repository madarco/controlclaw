"use client";

import Link from "next/link";
import { billingFlags } from "@/lib/billing/flags";
import {
  Building2,
  ChevronDown,
  CreditCard,
  LayoutDashboard,
  LogOut,
  ShieldHalf,
  ShieldUser,
  User,
  UserCog,
  Users,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { hasPermission, signOut, useSession } from "@/lib/auth.client";
import type { MemberRole } from "@/lib/permissions";
import { initialsFrom, personLabel, personName } from "@/lib/person-name";

/**
 * The console's account control: top-right of every /dashboard and /settings page. Since the
 * redesign it also carries the account-level pages — Account, Organization, Staff, Teams and Billing — which
 * used to be a sidebar group; the sidebar is now only the things you run.
 */
export function UserMenu({
  variant = "console",
  isSysadmin = false,
  memberRole,
}: {
  /** Where the menu is shown; in the admin panel it links back to the console. */
  variant?: "console" | "admin";
  /** System owners and admins get a link to the admin panel. */
  isSysadmin?: boolean;
  /** Resolved on the server; the client session is only a fallback. */
  memberRole?: MemberRole;
}) {
  const { data: session } = useSession();
  const role = memberRole ?? session?.memberRole;
  const can = (permission: Parameters<typeof hasPermission>[1]) => !!role && hasPermission(role, permission);
  const email = session?.user?.email ?? null;
  // Not `user.name ?? null`: a magic-link sign-up never asks for a name, so it is the empty
  // string, and `??` waves that straight through into the greeting and the avatar.
  const name = personName(session?.user?.name, email);
  const image = session?.user?.image ?? undefined;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="user-menu"
          aria-label="Account menu"
          className="flex items-center gap-2 rounded-[10px] px-1 py-1 text-[13px] text-ink-2 hover:bg-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
        >
          <span className="hidden items-baseline gap-1.5 sm:flex">
            Welcome{" "}
            <span className="max-w-[160px] truncate font-semibold text-ink">{personLabel(name, email, "there")}</span>
          </span>
          <Avatar
            className="h-8 w-8 text-white"
            style={{
              background: "linear-gradient(135deg, oklch(0.62 0.16 265), oklch(0.4 0.17 265))",
            }}
          >
            <AvatarImage src={image} alt={personLabel(name, email, "your account")} />
            <AvatarFallback className="bg-transparent text-[11.5px] font-semibold tracking-[0.02em] text-white">
              {initialsFrom(name, email)}
            </AvatarFallback>
          </Avatar>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-2/60" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-60" data-testid="user-menu-content">
        <div className="px-2 py-1.5">
          <div className="truncate text-[13px] font-semibold text-ink">{personLabel(name, email, "Your account")}</div>
          {email ? <div className="truncate text-[12px] text-ink-2">{email}</div> : null}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings/profile" data-testid="user-menu-account" className="cursor-pointer">
            <User className="mr-2 h-4 w-4" />
            Account
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/settings/security" data-testid="user-menu-security" className="cursor-pointer">
            <ShieldUser className="mr-2 h-4 w-4" />
            Security
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href="/settings/organization" data-testid="user-menu-organization" className="cursor-pointer">
            <Building2 className="mr-2 h-4 w-4" />
            Organization
          </Link>
        </DropdownMenuItem>
        {can("viewMembersPage") ? (
          <DropdownMenuItem asChild>
            <Link href="/settings/members" data-testid="user-menu-org" className="cursor-pointer">
              <UserCog className="mr-2 h-4 w-4" />
              Staff
            </Link>
          </DropdownMenuItem>
        ) : null}
        {can("viewTeamsPage") ? (
          <DropdownMenuItem asChild>
            <Link href="/settings/teams" data-testid="user-menu-teams" className="cursor-pointer">
              <Users className="mr-2 h-4 w-4" />
              Teams
            </Link>
          </DropdownMenuItem>
        ) : null}
        {billingFlags.enabled && can("viewBillingPage") ? (
          <DropdownMenuItem asChild>
            <Link href="/settings/billing" data-testid="user-menu-billing" className="cursor-pointer">
              <CreditCard className="mr-2 h-4 w-4" />
              Billing &amp; plan
            </Link>
          </DropdownMenuItem>
        ) : null}
        {isSysadmin ? (
          <DropdownMenuItem asChild>
            {variant === "admin" ? (
              <Link href="/dashboard" data-testid="user-menu-console" className="cursor-pointer">
                <LayoutDashboard className="mr-2 h-4 w-4" />
                Back to console
              </Link>
            ) : (
              <Link href="/admin" data-testid="user-menu-admin" className="cursor-pointer">
                <ShieldHalf className="mr-2 h-4 w-4" />
                System admin
              </Link>
            )}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="user-menu-logout"
          className="cursor-pointer"
          onSelect={() => {
            void signOut("/login");
          }}
        >
          <LogOut className="mr-2 h-4 w-4" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
