/**
 * What a person does in the console when an agent cannot do it itself, or should not
 * (docs/plans/mcp-parity.md, "The `controlclaw` skill"). `scripts/gen-controlclaw-skill.ts` writes
 * it into the built-in skill's `references/console-links.md`, so an agent can tell the person where
 * to go and what to press. Its test checks that every path is a console page and that every `ask`
 * is a tool the agent MCP offers.
 *
 * Paths start at the console's address (whoami's consoleUrl). `{agentId}` is the agent's id.
 */
import { billingFlags } from "@/lib/billing/flags";
export type PersonAction = {
  id: string;
  section: (typeof SECTIONS)[number];
  /** What the person wants done, as they would say it. */
  title: string;
  path: string;
  /** One to five short steps, in the console's own words. */
  steps: string[];
  /** The agent MCP tool that asks for this (or does it) instead, when there is one. */
  ask?: string;
  /** The person types a key, token or password: never through the agent. */
  secret?: true;
  /** The path opens a tab of the agent's page that is there only when it applies: its label. */
  tabShownWhenSetUp?: string;
};

export const SECTIONS = ["Security rules", "Models, channels and apps", "This agent", "The organization"] as const;

export const PERSON_ACTIONS: PersonAction[] = [
  // Security rules
  {
    id: "email-recipient",
    section: "Security rules",
    title: "Let an agent email someone new without asking each time",
    path: "/dashboard/security?type=email",
    steps: ["On the card **Your agents can email**, press **Add**.", "Type the address or the domain, pick the mailbox (or all of them), and save.", "Type the confirmation code your firewall sends you."],
    ask: "request_email_add_recipient",
  },
  {
    id: "email-sender",
    section: "Security rules",
    title: "Let someone email an agent",
    path: "/dashboard/security?type=email",
    steps: ["On the card **Can email your agents**, press **Add**.", "Type the address or the domain, pick the mailbox (or all of them), and save.", "Type the confirmation code your firewall sends you."],
    ask: "request_email_add_sender",
  },
  {
    id: "email-settings",
    section: "Security rules",
    title: "Change the email settings (sender check, replies, sending limit)",
    path: "/dashboard/security?type=email#email-settings",
    steps: ["Open **Email settings** under the two cards.", "Change the setting. Loosening one needs the confirmation code your firewall sends."],
  },
  {
    id: "website-rule",
    section: "Security rules",
    title: "Allow, ask about or block a website",
    path: "/dashboard/security?type=websites",
    steps: ["Press **New site rule**.", "Type the site, pick Allow, Ask or Block, and which agent it is for.", "Save. Rules are read top to bottom; the first match decides."],
    ask: "request_egress_rule_create",
  },
  {
    id: "app-rule",
    section: "Security rules",
    title: "Allow, ask about or block what agents do in an app or MCP server (GitHub, Notion, Slack…)",
    path: "/dashboard/security?type=apps",
    steps: ["Press **New integration rule**.", "Pick the app or MCP server, what it matches (some actions, or what they do), which agents, and Allow, Ask or Block.", "Save. A rule that lets more through needs the confirmation code your firewall sends."],
    ask: "request_app_rules_set_for_agent",
  },
  {
    id: "messages-rule",
    section: "Security rules",
    title: "Add or change a rule for messages (stop, hold or record what agents send or receive)",
    path: "/dashboard/security?type=messages",
    steps: ["Press **New messages rule** and start from a template, or press the pencil on a rule.", "Write the rule as a sentence, and press **Try this rule** with an example.", "Save, then type the confirmation code your firewall sends. Every change needs one."],
  },
  {
    id: "auto-approve-rule",
    section: "Security rules",
    title: "Answer an agent's permission requests automatically",
    path: "/dashboard/security?type=auto",
    steps: ["Press **New rule**.", "Say what it matches and for which agent, and pick Allow, Ask or Block.", "Save."],
  },
  {
    id: "requests",
    section: "Security rules",
    title: "Approve or deny what an agent asked for",
    path: "/dashboard/requests",
    steps: ["Find the card for the request.", "Press **Approve** or **Deny**. If it then needs a confirmation code, type the one your firewall sends."],
  },
  {
    id: "website-login",
    section: "Security rules",
    title: "Save a website login (username and password) an agent may use",
    path: "/settings/secrets#logins-heading",
    steps: ["Under **Website logins**, press **Add login**. A page on your firewall opens.", "Fill in the name, the sites, the sign-in page, the username and password, and which agents may use it.", "Save. The agent types a stand-in; the firewall puts the password in only on those sites."],
    secret: true,
  },
  {
    id: "secret",
    section: "Security rules",
    title: "Give an agent an API key or token",
    path: "/settings/secrets",
    steps: ["Press **Add secret**: a variable name, the value, and the hosts it may be sent to.", "Pick the agents that get it. They restart to pick it up."],
    secret: true,
  },
  // Models, channels and apps
  {
    id: "model-key",
    section: "Models, channels and apps",
    title: "Add a model provider key, or sign in with ChatGPT or a Claude subscription",
    path: "/settings/ai-models",
    steps: ["On the provider's card, press **Add key** (or **Sign in with ChatGPT**).", "Paste the key, or follow the sign-in.", "Type the confirmation code your firewall sends, if it asks."],
    secret: true,
  },
  {
    id: "model-sign-in-again",
    section: "Models, channels and apps",
    title: "Sign in to ChatGPT again, or replace a model key that stopped working",
    path: "/dashboard/agents/{agentId}#model",
    steps: [
      "On the agent's **Model** tab, press **Check** to see whether the sign-in or key works now.",
      "If it was refused, press **Sign in again** (ChatGPT) or **Replace key**, and follow the dialog.",
      "Type the confirmation code your firewall sends, if it asks.",
    ],
    secret: true,
  },
  {
    id: "agent-model",
    section: "Models, channels and apps",
    title: "Change the model an agent uses",
    path: "/dashboard/agents/{agentId}#model",
    steps: ["On **Main model** or **Fallback model**, pick the provider and the model.", "Press **Apply**, and type the confirmation code if your firewall sends one."],
  },
  {
    id: "channel",
    section: "Models, channels and apps",
    title: "Connect Telegram, Slack or WhatsApp",
    path: "/dashboard/inbound",
    steps: ["Press **Add channel**, pick the agent and follow the dialog (a bot token for Telegram, two tokens for Slack, a QR code for WhatsApp).", "The dialog then shows the bot's link: message it, and it answers with a pairing code.", "Press **Approve** on your request in the same dialog."],
    secret: true,
  },
  {
    id: "channel-approve",
    section: "Models, channels and apps",
    title: "Let someone talk to an agent on a channel",
    path: "/dashboard/agents/{agentId}#channels",
    steps: ["Under **Who can talk to it**, find the person with their pairing code.", "Press **Approve**."],
    ask: "request_channels_approve_pairing",
  },
  {
    id: "app",
    section: "Models, channels and apps",
    title: "Connect an app (GitHub, Notion, a CRM and so on)",
    path: "/dashboard/integrations",
    steps: ["Under **Add an app**, find it and follow the dialog (a key, or a sign-in).", "Pick which agents may use it."],
    ask: "request_integrations_assign",
    secret: true,
  },
  {
    id: "google",
    section: "Models, channels and apps",
    title: "Connect the organization's Google account (Gmail, Calendar, Drive and so on)",
    path: "/dashboard/integrations/google",
    steps: [
      "Step 1 needs an OAuth client from your own Google Cloud project. Under **Let an AI agent do it for you**, press **Copy prompt** and paste it into Claude, ChatGPT or another desktop agent that can drive your browser; it makes the client JSON. Or follow **Do it yourself: step-by-step guide**.",
      "Drop the client JSON on step 1.",
      "Press **Sign in with Google**, tick the services, and pick the agents that may use it.",
    ],
    secret: true,
  },
  {
    id: "mailbox",
    section: "Models, channels and apps",
    title: "Give an agent its own email address (AgentMail)",
    path: "/dashboard/integrations/agentmail",
    steps: ["Choose the agent and its email username.", "The first time, confirm an owner email you can read, then press **Give this agent an email**.", "Type the claim code AgentMail sends to that email.", "Then set who may email it, and whom it may email, under Security rules → Email."],
  },
  {
    id: "drive",
    section: "Models, channels and apps",
    title: "Give an agent a Google Drive folder",
    path: "/dashboard/integrations/drive-folders",
    steps: ["Press **Connect Drive folders** (the Google account needs Drive ticked).", "Copy the folder's link from Drive and press **Add folder**.", "Attach it to the agent."],
    ask: "request_drive_assign",
  },
  {
    id: "phone",
    section: "Models, channels and apps",
    title: "Give an agent a phone number",
    path: "/dashboard/integrations/phone",
    steps: ["Connect Twilio with its Account SID and Auth Token.", "Pick a number, the agent, and the callers allowed to reach it.", "Type the confirmation code your firewall sends."],
    secret: true,
  },
  // This agent
  {
    id: "kill-switch-release",
    section: "This agent",
    title: "Release an agent's emergency stop",
    path: "/dashboard/agents/{agentId}",
    steps: ["Press **Emergency stop** at the top of the console.", "Choose **Lift the emergency stop** for the agent, and type the confirmation code your firewall sends."],
  },
  {
    id: "update",
    section: "This agent",
    title: "Update an agent to the current release",
    path: "/dashboard/agents/{agentId}",
    steps: ["Press **Update** on the agent's page.", "Type the confirmation code your firewall sends. The agent restarts while it updates."],
    ask: "request_agent_update_start",
  },
  {
    id: "doctor",
    section: "This agent",
    title: "Repair an agent that is broken",
    path: "/dashboard/agents/{agentId}#doctor",
    steps: ["Run the health check, and use its fixes.", "If that is not enough, start a Doctor session and type the confirmation code."],
  },
  {
    id: "meetings",
    section: "This agent",
    title: "Turn meetings on, or change the meeting instructions",
    path: "/dashboard/agents/{agentId}#meetings",
    steps: ["Turn on **Meetings are on**, or edit the instructions.", "Press **Save** and type the confirmation code if it asks."],
    ask: "request_meetings_save",
  },
  {
    id: "skills",
    section: "This agent",
    title: "Install one of the organization's skills on an agent",
    path: "/dashboard/skills",
    steps: ["Open the skill and press **Install on agents**.", "Pick the agent and type the confirmation code your firewall sends."],
    ask: "request_skill_install",
  },
  {
    id: "skill-new",
    section: "This agent",
    title: "Add a new skill to the organization",
    path: "/dashboard/skills/new",
    steps: ["Write it, upload a zip, or import one from ClawHub or GitHub (**Import**).", "Save, then install it on the agents that need it."],
  },
  {
    id: "template",
    section: "This agent",
    title: "Apply a template to an agent",
    path: "/dashboard/agents/{agentId}#template",
    tabShownWhenSetUp: "Template",
    steps: ["Pick the template and read what it would change.", "Press **Apply this template** and type the confirmation code."],
    ask: "request_template_apply",
  },
  {
    id: "resize",
    section: "This agent",
    title: "Give an agent a bigger server",
    path: "/dashboard/agents/{agentId}",
    steps: ["On the agent's page, press **Change size** and pick the size. The bill can change, and the agent restarts."],
    ask: "request_agents_resize",
  },
  {
    id: "tailscale",
    section: "This agent",
    title: "Put an agent on your Tailscale network (ssh to it)",
    path: "/dashboard/agents/{agentId}#tailscale",
    tabShownWhenSetUp: "Tailscale + SSH",
    steps: ["Paste a Tailscale auth key (`tskey-auth-…`) under **Auth key** and join.", "Type the confirmation code your firewall sends."],
    secret: true,
  },
  {
    id: "mac",
    section: "This agent",
    title: "Pair the OpenClaw Mac app with an agent",
    path: "/dashboard/agents/{agentId}#mac",
    tabShownWhenSetUp: "Mac app",
    steps: ["Start pairing from the Mac app.", "Approve the device here and type the confirmation code."],
    ask: "request_mac_device_approve",
  },
  {
    id: "support",
    section: "This agent",
    title: "Let ControlClaw support onto an agent's box",
    path: "/dashboard/agents/{agentId}#support",
    tabShownWhenSetUp: "Support access",
    steps: ["Under **Let ControlClaw support in**, say what is wrong and for how long, and open it.", "Close it when they are done."],
  },
  {
    id: "disk",
    section: "This agent",
    title: "Unlock an agent's disk",
    path: "/dashboard/agents/{agentId}#disk",
    steps: ["Press **Unlock** on the agent's page, in your browser. Nothing else works until it is unlocked."],
  },
  {
    id: "backups",
    section: "This agent",
    title: "Restore an agent from a backup",
    path: "/settings/backups",
    steps: ["Find the backup and press **Restore**. What the agent has now is replaced."],
  },
  {
    id: "delete",
    section: "This agent",
    title: "Delete an agent",
    path: "/dashboard/agents/{agentId}#danger",
    steps: ["Under **Danger zone**, press **Delete this agent**. This cannot be undone."],
  },
  // The organization
  {
    id: "agent-tools",
    section: "The organization",
    title: "Turn on ControlClaw tools for agents",
    path: "/dashboard/firewall#agent-settings",
    steps: ["Under **Agents can edit ControlClaw settings**, choose read only, or read and ask for changes.", "Save, and type the confirmation code if it asks."],
  },
  {
    id: "brain",
    section: "The organization",
    title: "Give an agent the organization's brain",
    path: "/dashboard/brain",
    steps: ["Create the brain if there is none.", "Connect the agent and type the confirmation code."],
    ask: "request_brain_connect",
  },
  {
    id: "ai-topup",
    section: "The organization",
    title: "Top up AI credit when the included AI tokens run short",
    path: "/dashboard/ai-usage",
    steps: ["Under **Monthly need**, the Included AI tokens card says when they run out and how much the month needs.", "Press **Top up AI credit** and pick $10, $25 or $50 (an owner or admin).", "Pay on the checkout page. Agents that had run out answer again within a minute."],
  },
  {
    id: "team-chat",
    section: "The organization",
    title: "Turn on Team chat",
    path: "/dashboard/team-chat",
    steps: ["Turn it on and type the confirmation code. Every agent joins it."],
  },
  {
    id: "new-agent",
    section: "The organization",
    title: "Create a new agent",
    path: "/dashboard/agents",
    steps: ["Press **New agent**, pick a template, a size and a place, and press **Create agent**.", "It is ready in a few minutes."],
    ask: "request_agent_create",
  },
  {
    id: "notes",
    section: "The organization",
    title: "Write shared notes for the agents",
    path: "/dashboard/notes/new",
    steps: ["Write or upload the notes and save them."],
  },
  {
    id: "members",
    section: "The organization",
    title: "Invite a person to the organization",
    path: "/settings/members",
    steps: ["Press **Invite member**, type their email and pick their role."],
  },
  // Billing is the cloud's: a build with no billing has no page for it (docs/plans/oss-fleet-seam.md).
  ...(billingFlags.enabled
    ? [
        {
          id: "billing",
          section: "The organization",
          title: "Change the plan",
          path: "/settings/billing/plan",
          steps: ["Pick a plan and pay."],
        } satisfies PersonAction,
      ]
    : []),
];
