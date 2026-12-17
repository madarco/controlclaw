import {
  Activity,
  Archive,
  Bot,
  Building2,
  ChartColumn,
  CreditCard,
  Globe,
  KeyRound,
  LayoutDashboard,
  LayoutTemplate,
  MessageSquare,
  MessagesSquare,
  MonitorSmartphone,
  Plug,
  Shield,
  ShieldCheck,
  ShieldUser,
  Sparkles,
  User,
  UserCheck,
  UserCog,
  Users,
  Brain,
  Server,
} from "lucide-react";
import { hasPermission, type MemberRole, type Permission } from "@/lib/permissions";
import { billingFlags } from "@/lib/billing/flags";

/** Pages whose nav item can carry a dot: something there needs someone's attention. */
export type NavAlertKey = "agents" | "integrations";
/** `err` is red (an agent failed), `warn` amber (a connection to fix). */
export type NavAlertTone = "err" | "warn";
export type NavAlerts = Partial<Record<NavAlertKey, NavAlertTone>>;

export type ConsoleNavItem = {
  label: string;
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Key used for the count map passed from layout. */
  countKey?: "requests";
  /** Key into the alert map passed from the layout (`loadNavAlerts`). */
  alertKey?: NavAlertKey;
  /** When set, the item is only rendered for roles holding this permission. */
  permission?: Permission;
  /** Active only on its own path, not on the pages below it (the Overview items). */
  exact?: boolean;
  /** Other paths this item is also active on: pages that are reached through it and have no entry of their own. */
  alsoActiveOn?: string[];
  /** For a role without `permission`, the item links here instead. Without it, the item is hidden for that role. */
  hrefWithoutPermission?: string;
  /** Makes the link a console-tour anchor (`data-tour`). */
  tourId?: string;
};

export const CONSOLE_PRIMARY: ConsoleNavItem[] = [
  { label: "Overview", href: "/dashboard", icon: LayoutDashboard, exact: true },
  { label: "Agents", href: "/dashboard/agents", icon: Bot, alertKey: "agents" },
  { label: "Firewall", href: "/dashboard/firewall", icon: ShieldCheck, permission: "manageFirewall" },
  { label: "Brain", href: "/dashboard/brain", icon: Brain, permission: "viewAgents" },
  { label: "Team chat", href: "/dashboard/team-chat", icon: MessagesSquare, permission: "openTeamChat" },
];

export const CONSOLE_MONITOR: ConsoleNavItem[] = [
  { label: "Activity", href: "/dashboard/activity", icon: Activity },
  { label: "AI usage", href: "/dashboard/ai-usage", icon: ChartColumn, permission: "viewAgents" },
  { label: "Permission requests", href: "/dashboard/requests", icon: UserCheck, countKey: "requests", tourId: "nav-requests" },
];

export const CONSOLE_CONFIGURE: ConsoleNavItem[] = [
  { label: "Channels", href: "/dashboard/inbound", icon: MessageSquare, permission: "manageInboundChannels", tourId: "nav-channels" },
  { label: "Integrations", href: "/dashboard/integrations", icon: Plug, permission: "manageIntegrations", alertKey: "integrations" },
  { label: "Security rules", href: "/dashboard/security", icon: Shield, permission: "manageSecurityRules" },
  // Every role: members see only their own apps there (Browsers is owners and admins).
  { label: "Devices", href: "/dashboard/devices", icon: MonitorSmartphone },
  { label: "Internet access", href: "/dashboard/internet", icon: Globe, permission: "manageEgressRules" },
  { label: "AI models", href: "/settings/ai-models", icon: Sparkles, permission: "manageLlm", tourId: "nav-model-providers" },
  // Templates, Skills and Shared notes are one entry; the three pages share a tab strip
  // (`TemplatesTabs`). Templates is for owners and admins (`mayApply`); every role reads the other
  // two, so a member's link opens Skills.
  {
    label: "Templates",
    href: "/dashboard/templates",
    icon: LayoutTemplate,
    permission: "manageSecurityRules",
    hrefWithoutPermission: "/dashboard/skills",
    alsoActiveOn: ["/dashboard/skills", "/dashboard/notes"],
  },
  { label: "Secrets", href: "/settings/secrets", icon: KeyRound, permission: "manageSecretsPage" },
  { label: "Backups", href: "/settings/backups", icon: Archive, permission: "viewBackups" },
];

/**
 * A self-hosted console's Docker servers, Private cloud (docs/features/private-cloud.md): the sidebar adds it there
 * only, in the top group under Firewall.
 */
export const CONSOLE_PRIVATE_CLOUD: ConsoleNavItem = { label: "Private cloud", href: "/settings/private-cloud", icon: Server, permission: "manageFirewall" };

/** The top group, with Private cloud under Firewall when this console creates agents in Docker. */
export function primaryItems(dockerAgents: boolean): ConsoleNavItem[] {
  if (!dockerAgents) return CONSOLE_PRIMARY;
  const at = CONSOLE_PRIMARY.findIndex((i) => i.href === "/dashboard/firewall") + 1;
  return [...CONSOLE_PRIMARY.slice(0, at), CONSOLE_PRIVATE_CLOUD, ...CONSOLE_PRIMARY.slice(at)];
}

/**
 * Account-level pages. They are no longer a sidebar group: the redesign keeps the sidebar to the
 * things you run, and puts these behind the avatar. They stay in this list so `CONSOLE_NAV_ALL`
 * can still give the header breadcrumb a label for them.
 */
export const CONSOLE_SETTINGS: ConsoleNavItem[] = [
  { label: "Account", href: "/settings/profile", icon: User },
  { label: "Security", href: "/settings/security", icon: ShieldUser },
  { label: "Organization", href: "/settings/organization", icon: Building2 },
  { label: "Staff", href: "/settings/members", icon: UserCog, permission: "viewMembersPage" },
  { label: "Teams", href: "/settings/teams", icon: Users, permission: "viewTeamsPage" },
  // Billing is the cloud's: a build with no billing has no page for it (docs/plans/oss-fleet-seam.md).
  ...(billingFlags.enabled ? [{ label: "Billing & plan", href: "/settings/billing", icon: CreditCard, permission: "viewBillingPage" } satisfies ConsoleNavItem] : []),
];

export const CONSOLE_NAV_ALL = [
  ...CONSOLE_PRIMARY,
  ...CONSOLE_MONITOR,
  ...CONSOLE_CONFIGURE,
  ...CONSOLE_SETTINGS,
  CONSOLE_PRIVATE_CLOUD,
];

/**
 * The items a role may see. A member gets the read-only console — overview, agents, activity and
 * requests — and none of the pages they could not act on.
 */
export function navItemsFor(items: ConsoleNavItem[], role: MemberRole | null | undefined): ConsoleNavItem[] {
  return items.flatMap((item) => {
    if (!item.permission || (!!role && hasPermission(role, item.permission))) return [item];
    return item.hrefWithoutPermission ? [{ ...item, href: item.hrefWithoutPermission }] : [];
  });
}

/**
 * Find the active top-level nav item for a given pathname. Falls back to the first item (the
 * Overview). Takes the item list so the admin panel can reuse it with its own nav.
 */
export function findActiveNavItem(pathname: string, items: ConsoleNavItem[] = CONSOLE_NAV_ALL): ConsoleNavItem {
  for (const item of items) {
    if (item.exact) continue;
    if (isNavActive(pathname, item)) return item;
  }
  return items[0];
}

export function isNavActive(pathname: string, item: Pick<ConsoleNavItem, "href" | "exact" | "alsoActiveOn">) {
  if (item.exact) return pathname === item.href;
  return [item.href, ...(item.alsoActiveOn ?? [])].some((href) => pathname === href || pathname.startsWith(href + "/"));
}
