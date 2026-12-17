import {
  Activity,
  Bot,
  Brain,
  LayoutDashboard,
  MessageSquare,
  MessagesSquare,
  Plug,
  Shield,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { hasPermission, type MemberRole, type Permission } from "@/lib/permissions";
import type { Side } from "./tour-placement";

/**
 * The short tours behind the "?" button in a console page's header. Pure data, like
 * `tour-steps.ts`, so the demo page and the tests read the same steps as the console.
 *
 * `anchor` is matched as `[data-tour="<anchor>"]` on an element the page already renders. A step
 * whose anchor is missing (the sidebar on a phone, a list that is empty, a tab that is not open)
 * shows centred over a plain dim, so every body has to make sense without the highlight.
 *
 * Bodies say what the person can do there, in one or two short sentences, not what the section is.
 */
export type PageHelpStep = {
  id: string;
  anchor: string;
  /** Preferred side for the card; another side is used when this one has no room. */
  side: Side;
  title: string;
  body: string;
  /** Only for roles holding this permission: the step points at a control they can use. */
  onlyWith?: Permission;
  /** Only for roles without this permission: the read-only version of an `onlyWith` step. */
  onlyWithout?: Permission;
  /**
   * Only while the page reports this state with `<PageHelpState>`: a feature that is not set up yet
   * ("off", or "plan" when the plan does not include it) gets different steps from one in use ("on").
   */
  state?: string;
  /** About something only the cloud has (included AI): left out on a self-hosted console. */
  cloudOnly?: boolean;
};

export type PageHelp = {
  /** Pathname pattern. `[id]` matches any one segment. */
  route: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Who may open the page at all (its `requirePagePermission`); other roles get no help there. */
  permission?: Permission;
  steps: PageHelpStep[];
};

export const PAGE_HELP: PageHelp[] = [
  {
    route: "/dashboard",
    icon: LayoutDashboard,
    steps: [
      {
        id: "agents",
        anchor: "overview-agents",
        side: "top",
        title: "Agents",
        body: "Click a name to open an agent, or its picture to chat. The buttons under a card open its screen, chat and files.",
      },
      {
        id: "firewall",
        anchor: "firewall",
        side: "right",
        title: "Firewall",
        body: "Track this month’s requests in the sidebar. The bar turns amber at 80% of your plan’s limit.",
      },
      {
        id: "activity",
        anchor: "activity",
        side: "left",
        title: "Recent activity",
        body: "Click View all to search, filter and export what your agents did.",
      },
      {
        id: "waiting",
        anchor: "waiting",
        side: "left",
        title: "Waiting for you",
        body: "Approve or deny what your agents asked to do.",
        onlyWith: "resolvePermissionRequest",
      },
      {
        id: "waiting-read",
        anchor: "waiting",
        side: "left",
        title: "Waiting for you",
        body: "Find what your agents asked to do. An owner or admin approves or denies it.",
        onlyWithout: "resolvePermissionRequest",
      },
    ],
  },
  {
    route: "/dashboard/agents",
    icon: Bot,
    steps: [
      {
        id: "preview",
        anchor: "agent-card",
        side: "bottom",
        title: "Screen preview",
        body: "The picture shows the agent’s browser and updates every 30 seconds. Click the picture to chat with the agent.",
      },
      {
        id: "chat-screen",
        anchor: "agent-chat",
        side: "bottom",
        title: "Chat and screen",
        body: "Chat with an agent, or watch its browser live, in a new tab.",
      },
      {
        id: "bulk",
        anchor: "bulk-create",
        side: "bottom",
        title: "Bulk create",
        body: "Create one agent per team member or CSV row, all from the same template.",
        onlyWith: "manageAgents",
      },
    ],
  },
  {
    route: "/dashboard/agents/[id]",
    icon: Bot,
    steps: [
      {
        id: "home",
        anchor: "tab-home",
        side: "bottom",
        title: "Home",
        body: "Check what the agent is doing right now, what it ran in the last 12 hours, and how busy its server is.",
      },
      {
        id: "settings",
        anchor: "agent-tabs",
        side: "bottom",
        title: "Settings",
        body: "The other tabs set up this agent: its AI model, channels, skills, meetings, files and more.",
        onlyWith: "manageAgents",
      },
      {
        id: "settings-read",
        anchor: "agent-tabs",
        side: "bottom",
        title: "Settings",
        body: "The other tabs show this agent’s AI model, channels, skills, files and more.",
        onlyWithout: "manageAgents",
      },
      {
        id: "doctor",
        anchor: "tab-doctor",
        side: "bottom",
        title: "Doctor",
        body: "If the agent stops answering, open Doctor. It finds what’s wrong and can repair it.",
        onlyWith: "manageAgents",
      },
      {
        id: "doctor-read",
        anchor: "tab-doctor",
        side: "bottom",
        title: "Doctor",
        body: "If the agent stops answering, Doctor shows what’s wrong. An owner or admin can start a repair.",
        onlyWithout: "manageAgents",
      },
    ],
  },
  {
    route: "/dashboard/firewall",
    icon: ShieldCheck,
    permission: "manageFirewall",
    steps: [
      {
        id: "status",
        anchor: "firewall-hero",
        side: "bottom",
        title: "Firewall status",
        body: "Restart or update the firewall when it’s down. Until it’s back, agents can’t reach the internet.",
      },
      {
        id: "overview",
        anchor: "tab-overview",
        side: "bottom",
        title: "Overview",
        body: "Find which sites your agents reach and what got blocked. Only addresses and counts show, never request contents.",
      },
      {
        id: "settings",
        anchor: "tab-settings",
        side: "bottom",
        title: "Settings",
        body: "Turn on AI log review, or choose whether agents may change console settings.",
      },
      {
        id: "codes",
        anchor: "tab-codes",
        side: "bottom",
        title: "Confirmation codes",
        body: "Choose who gets the 6-digit codes that approve firewall changes.",
      },
    ],
  },
  {
    route: "/dashboard/security",
    icon: Shield,
    permission: "manageSecurityRules",
    steps: [
      {
        id: "types",
        anchor: "rule-types",
        side: "bottom",
        title: "Rule types",
        body: "Pick what to control: messages, email, websites, app actions or permission requests.",
      },
      {
        id: "new",
        anchor: "new-rule",
        side: "bottom",
        title: "New rule",
        body: "Add a rule to the open tab. A Messages rule is a plain sentence the firewall’s AI checks.",
      },
      {
        id: "code",
        anchor: "needs-code",
        side: "bottom",
        title: "Confirmation code",
        body: "Type in the 6-digit code to apply a change. It goes to the people on the Firewall’s Confirmation codes tab.",
      },
    ],
  },
  {
    route: "/dashboard/activity",
    icon: Activity,
    steps: [
      {
        id: "filters",
        anchor: "activity-filters",
        side: "bottom",
        title: "Filters",
        body: "Narrow the list with search, a source like Network or Tools, or only blocked events.",
      },
      {
        id: "export",
        anchor: "export-csv",
        side: "bottom",
        title: "Export CSV",
        body: "Download this page’s rows. Filter first, since the export skips other pages.",
      },
      {
        id: "requests",
        anchor: "nav-requests",
        side: "right",
        title: "Permission requests",
        body: "Approve or deny what your agents asked to do.",
        onlyWith: "resolvePermissionRequest",
      },
      {
        id: "requests-read",
        anchor: "nav-requests",
        side: "right",
        title: "Permission requests",
        body: "Find what your agents asked to do and whether someone answered.",
        onlyWithout: "resolvePermissionRequest",
      },
    ],
  },
  {
    route: "/dashboard/integrations",
    icon: Plug,
    permission: "manageIntegrations",
    steps: [
      {
        id: "official",
        anchor: "integrations-official",
        side: "top",
        title: "Official",
        body: "Connect Google, Drive folders, AgentMail or a phone number once for your whole organization.",
      },
      {
        id: "other",
        anchor: "integrations-sources",
        side: "top",
        title: "Other apps",
        body: "Add GitHub, Notion and other apps, or any remote MCP server. Logins stay on the firewall.",
      },
      {
        id: "access",
        anchor: "connector-card-agents",
        side: "top",
        title: "Give access",
        body: "Let an agent use an app. The agent gets a placeholder, never the real key.",
      },
    ],
  },
  {
    route: "/dashboard/inbound",
    icon: MessageSquare,
    permission: "manageInboundChannels",
    steps: [
      {
        id: "add",
        anchor: "channels-list",
        side: "bottom",
        title: "Channels",
        body: "Connect a Telegram bot, Slack app or WhatsApp number with Add channel. Then pick the agent that answers on it.",
      },
      {
        id: "move",
        anchor: "channels-agents",
        side: "top",
        title: "Which agent answers where",
        body: "Move a channel to another agent. People you already approved move with it.",
      },
      {
        id: "who",
        anchor: "connection-pairings",
        side: "top",
        title: "Who can talk",
        body: "Approve new people before the agent replies. They get a pairing code the first time they write.",
      },
    ],
  },
  {
    route: "/settings/ai-models",
    icon: Sparkles,
    permission: "manageLlm",
    steps: [
      {
        id: "included",
        anchor: "included-ai",
        side: "bottom",
        title: "Included AI tokens",
        body: "Turn on included tokens so agents can use your plan’s monthly allowance without a key.",
        cloudOnly: true,
      },
      {
        id: "own",
        anchor: "ai-providers",
        side: "top",
        title: "Your own key",
        body: "Add a provider key or sign in with ChatGPT for more usage. New agents start on the one marked default.",
      },
      {
        id: "agents",
        anchor: "llm-agents",
        side: "top",
        title: "Models by agent",
        body: "Check which model each agent uses, and click Change to switch it.",
      },
    ],
  },
  {
    route: "/dashboard/brain",
    icon: Brain,
    permission: "viewAgents",
    steps: [
      // No plan that allows it. The brain is a paid extra on Solo and Team, never included.
      {
        id: "plan-what",
        anchor: "brain-not-included",
        side: "bottom",
        title: "Brain",
        body: "A memory your agents share. It runs GBrain on its own server, where each agent saves notes and facts and looks them up later.",
        state: "plan",
      },
      {
        id: "plan-upgrade",
        anchor: "brain-not-included",
        side: "bottom",
        title: "Plans",
        body: "The brain is a paid extra on the Solo and Team plans, billed each month with its server. Choose a plan to add it.",
        onlyWith: "viewBillingPage",
        state: "plan",
      },
      {
        id: "plan-ask",
        anchor: "brain-not-included",
        side: "bottom",
        title: "Plans",
        body: "The brain is a paid extra on the Solo and Team plans. Ask an owner or admin to choose a plan.",
        onlyWithout: "viewBillingPage",
        state: "plan",
      },
      // Allowed on the plan, not created yet.
      {
        id: "off-what",
        anchor: "brain-create",
        side: "bottom",
        title: "Brain",
        body: "A memory your agents share. It runs GBrain on its own server, where each agent saves notes and facts and looks them up later.",
        state: "off",
      },
      {
        id: "off-privacy",
        anchor: "brain-create",
        side: "bottom",
        title: "Privacy",
        body: "Everything stays encrypted on the brain’s server. ControlClaw only sees counts.",
        state: "off",
      },
      {
        id: "off-cost",
        anchor: "brain-create",
        side: "bottom",
        title: "Cost",
        body: "The brain is a paid extra, billed each month with its server. Adding it during the free trial ends the trial.",
        state: "off",
      },
      // Created.
      {
        id: "on-agents",
        anchor: "tab-agents",
        side: "bottom",
        title: "Agents",
        body: "Choose which agents use the brain, and whether they can only search it or also save to it.",
        onlyWith: "manageAgents",
        state: "on",
      },
      {
        id: "on-agents-read",
        anchor: "tab-agents",
        side: "bottom",
        title: "Agents",
        body: "See which agents use the brain and what they searched or saved.",
        onlyWithout: "manageAgents",
        state: "on",
      },
      {
        id: "on-overview",
        anchor: "tab-overview",
        side: "bottom",
        title: "Overview",
        body: "See how often your agents search and save each day.",
        state: "on",
      },
      {
        id: "on-open",
        anchor: "brain-more",
        side: "bottom",
        title: "GBrain admin",
        body: "GBrain’s own admin page is in the … menu: its settings, and what your agents did with it.",
        onlyWith: "manageAgents",
        state: "on",
      },
      {
        id: "on-settings-read",
        anchor: "tab-settings",
        side: "bottom",
        title: "Settings",
        body: "Check the brain’s size, its backups and its encrypted disk.",
        onlyWithout: "manageAgents",
        state: "on",
      },
    ],
  },
  {
    route: "/dashboard/team-chat",
    icon: MessagesSquare,
    permission: "openTeamChat",
    steps: [
      // Off.
      {
        id: "off-what",
        anchor: "team-chat-card",
        side: "bottom",
        title: "Team chat",
        body: "A chat room on your firewall where your team and all your agents talk. Mention an agent with @ to give it a task.",
        state: "off",
      },
      {
        id: "off-privacy",
        anchor: "team-chat-card",
        side: "bottom",
        title: "Privacy",
        body: "Messages stay on your firewall. ControlClaw never sees them.",
        state: "off",
      },
      // On.
      {
        id: "on-open",
        anchor: "team-chat-open",
        side: "bottom",
        title: "Open team chat",
        body: "Chat with your team and your agents. Mention an agent with @ to give it a task.",
        state: "on",
      },
      {
        id: "on-overview",
        anchor: "tab-overview",
        side: "bottom",
        title: "Overview",
        body: "See how often agents answer when mentioned, and how fast.",
        state: "on",
      },
      {
        id: "on-channels",
        anchor: "tab-channels",
        side: "bottom",
        title: "Channels",
        body: "Create channels in the chat itself. They show up here.",
        state: "on",
      },
    ],
  },
];

/** Whether a pathname matches a route pattern, where `[id]` stands for any one segment. */
export function routeMatches(pattern: string, pathname: string): boolean {
  const want = pattern.split("/");
  const got = pathname.replace(/\/+$/, "").split("/");
  if (want.length !== got.length) return false;
  return want.every((seg, i) => (seg.startsWith("[") && seg.endsWith("]") ? got[i] !== "" : seg === got[i]));
}

/** The page's help for this pathname, if it has any. */
export function pageHelpFor(pathname: string): PageHelp | null {
  return PAGE_HELP.find((p) => routeMatches(p.route, pathname)) ?? null;
}

/** The states a page's steps are split by (`state`), empty for a page with one set of steps. */
export function pageStates(help: PageHelp): string[] {
  return [...new Set(help.steps.flatMap((s) => (s.state ? [s.state] : [])))];
}

/**
 * The steps this role sees, in the state the page reported. A role with no permissions at all (no
 * session yet) gets the steps that name no permission, which never point at a control. A step tied
 * to a state shows only while the page reports that state.
 */
export function stepsForRole(help: PageHelp, role: MemberRole | null | undefined, state?: string | null, options: { selfHosted?: boolean } = {}): PageHelpStep[] {
  const has = (p: Permission) => !!role && hasPermission(role, p);
  if (help.permission && !has(help.permission)) return [];
  return help.steps.filter(
    (s) =>
      (!s.onlyWith || has(s.onlyWith)) &&
      (!s.onlyWithout || !has(s.onlyWithout)) &&
      (!s.state || s.state === state) &&
      !(s.cloudOnly && options.selfHosted),
  );
}
