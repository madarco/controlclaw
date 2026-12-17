# ControlClaw MCP server

ControlClaw runs an MCP server, so an app like Claude can use the console for you. You add one URL
to the app, sign in to ControlClaw, and the app can read your agents, firewall rules, requests and
settings in one organization, and change them if you allow it.

The plan for the whole feature, including agents using it, is in
[`docs/plans/controlplane-mcp.md`](../../../../docs/plans/controlplane-mcp.md).

## Connecting an app

The server URL is `https://controlclaw.com/api/mcp`. **Devices → Apps** (`/dashboard/devices#apps`)
shows it with a Copy button and a link to the public guide, `/docs/mcp`
(`content/docs/mcp.mdx`).

- **Claude (claude.ai, Claude Desktop, mobile):** Settings → Connectors → Add custom connector, and
  paste the URL. Leave the client ID and secret empty.
- **Claude Code:** `claude mcp add --transport http controlclaw https://controlclaw.com/api/mcp`, then
  `/mcp` to sign in.
- **Other MCP clients:** add it as a remote (Streamable HTTP) server with OAuth.

The app opens a ControlClaw page in your browser:

1. **Sign in**, the same way you sign in to the console. If you use two-step sign-in or a passkey, it
   asks for that too.
2. **Choose an organization**, if you belong to more than one. A connection works in one
   organization only. To use another, connect the app again and pick the other one.
3. **Allow.** The page shows the app's name, whether it is verified, your organization and role,
   and where the browser goes next. Reading is always included. **Change settings** is ticked for
   owners and admins when the app asks for it; untick it to keep the connection read-only. Members
   cannot grant it. A verified app says "Published by claude.ai" (or another
   domain): its identity comes from a document at that address. An app that registered itself says
   "Unverified app". Only allow it if you started the connection yourself.

**No account yet?** An agent can ask for one for a person: `POST /api/signup-requests`, or the
`signup_request` tool on a second MCP server, `/api/mcp/signup`, which needs no sign-in. The person
creates the account from the emailed link, then the app connects here as above
([`sign-up.md`](sign-up.md)). A new person can also sign in on the connect page with an email link:
that creates the account and goes straight to Allow.

## What the app can do

It acts **as you, with your role, in that organization**. Your role is checked on every call, not
when you connected, so if an owner changes your role or removes you, the app loses access straight
away.

| Role | What the app sees | What it can change (with Change settings allowed) |
| --- | --- | --- |
| Owner, Admin | Agents, firewall status and rules, the firewall's AI review settings, the exit relay, security rules, email rules and the mailboxes they apply to, content rules (and how often each matched), website logins (names, sites and agents, never a password), secrets (names and where they may go, never a value), Activity and today's and this month's usage, permission requests and how many are waiting, each agent's box (its health check, CPU, memory and disk, Home tab numbers, timeline, what it is doing and its last actions, its storage, its disk's state, its update, and Doctor's sessions, never a transcript), the plan's room, sizes and locations, updates for the whole organization and automatic updates, the Firewall page's Overview (requests, blocked, asked, response time, the newest requests; never what was sent), the firewall's update, the ControlClaw exit's allowance, each agent's Tailscale, support access and Mac app devices, the ways in agents accept messages on, the inbound webhooks (never a secret), the brain (its state, which agents use it, its Overview; never what is in it), Team chat (on or off, who is in it, how much it is used; never a message), each agent's meetings settings and instructions, and the Twilio phone (numbers, who answers which, who may call), kill switch status, model providers (names only), web search, channels and who receives codes, integrations, Google, Drive, AgentMail, backups, members and invitations, the "Agents can edit ControlClaw settings" switch, the plans and their prices, and the status of a pending change | Start, stop, restart, pause and resume agents; resize, hard reboot and delete them, and grow their storage (with `confirm: true`); update one agent or every box, and turn automatic updates on (each with the firewall's code) or off (with `confirm: true`) and set their window; start a Doctor session (with a code; it spends the key's tokens) and stop one; run a health check step; update the firewall (`confirm: true`, then a code) and hard reboot it (`confirm: true`); check the exit relay now; buy exit credit (`confirm: true` with the price; the Stripe page comes back) and turn the ControlClaw exit on (a code) or off (`confirm: true`); take an agent off the tailnet; close a support access window; approve (a code), turn away or remove a Mac app device; turn a way in on, or off (`confirm: true`); create the brain (`confirm: true`; during the free trial also `endTrial: true`, which ends the trial and charges the card on file at once), start it, stop or restart it (`confirm: true`), hard reboot or delete it (`confirm: true`), give an agent the brain (a code) or take it away; turn Team chat on (a code) or off (`confirm: true`); save an agent's meetings settings and meeting instructions (a code for turning meetings on, more access, or new instructions); change the phone: assign a number, who may call, its voice, wake words and limits (a code where it lets more in), unassign it or disconnect Twilio (`confirm: true`); register, retarget or re-check a webhook checked by OIDC (a code; one checked by HMAC is set up in the console, where its secret is shown once), turn one on, or off (`confirm: true`), and delete one (`confirm: true`); internet access rules and the AI review settings; security rules, email rules and content rules (every content-rule change needs a code); where a website login or a secret may go, and deleting one (with `confirm: true`); try a message against the content rules; answer permission requests and "Always allow" (with `confirm: true`); the emergency stop (engage and release); which model an agent uses and the default; remove a model provider or a web search key; remove a channel, approve a pairing, who receives codes; which agents use a channel, an app integration, Google or a Drive folder, and the Drive folders themselves; reconnect an app integration (the sign-in link comes back); the exit relay's settings and removing it; AgentMail inboxes; take and restore a backup (restore with `confirm: true`); start, stop or restart the firewall, and for owners delete it (with `confirm: true`); invite members (an admin or an owner with `confirm: true`) and remove them (with `confirm: true`), and for owners change roles (with `confirm: true`); rename the organization; the "Agents can edit ControlClaw settings" switch; confirm or cancel a pending change |
| Member | Agents, the skills and shared notes and which agent has which, the brain and Team chat (state and how much they are used), each agent's meetings settings, each agent's Tailscale (with its ssh line), support access windows and Mac app devices, the inbound webhooks (URLs and deliveries, never a secret), permission requests and how many are waiting, Activity, today's and this month's usage, kill switch status, backups and the "Agents can edit ControlClaw settings" switch | Nothing |

Two tools change one agent's own settings and can only narrow them: `agent_tools_set_mode` (what
the agent may do with its ControlClaw tools: follow the organization, read only, or off) and
`email_set_agent_outbound` (how freely the agent's own mailbox may send; it never loosens, so it
never needs a code). They are in the console's own tool list, and a template can use them
([`agent-templates.md`](agent-templates.md)).

It never sees secrets, API keys, key hints, channel tokens, session tokens or confirmation codes.
Names and other text people typed are passed on as untrusted content.

**What costs money or loses something waits for `confirm: true`.** Creating agents, resizing or
deleting one, restoring a backup, stopping or deleting the firewall, "Always allow", changing a
role, removing a member and raising the "Agents can edit ControlClaw settings" switch all take a
`confirm` input. Called without it, the tool changes nothing and answers with what it would do and
what it costs, for example "It is billed on top of your Team plan: about $20 more a month", or
why the plan would refuse it. The app is told to ask you first and to call again with
`confirm: true` only after you say yes. Lowering a setting needs no confirm.

`confirm: true` guards against mistakes, not against a hostile app: an app can send it on its first
call. Every code an app passes on goes through `change_confirm` (or the template and skill confirm tools),
so turning on **Confirmation codes in the console only** hides all of them at once, content rules,
website logins and secrets included. With it on, changing a content rule and changing where a
website login or a secret may go, and the email rules' widening changes, are also done in the
console (`content_rules_change`, `logins_change`, `secrets_update`, `email_add_sender`,
`email_add_recipient`, `email_set_inbound_auth`, `email_set_outbound` are not offered): those pages ask for the code of a change they
started themselves, and cannot pick up one an app started. What protects the firewall from an app, or from someone who took over the control plane, is
the confirmation code your firewall sends to your phone for every change that could be used
against your agents. A restore that needs your recovery key is also done in the console: the app
cannot pass the key on.

**Agents and templates** (owners and admins, with Change settings allowed):

- `templates_list`, `templates_get`: ControlClaw's templates and your organization's own, with
  their steps and what a person still does afterwards. No file contents.
- `agents_create`: one agent, from a template or without one. `agents_create_several`: up to 25
  from one template, one after the other; `agent_batch_get` says how far it got. Each agent is
  billed, and your plan's limit on agents applies as it does in the console. Both take
  `confirm: true`; the first call says what the new agents add to the bill. The app gives a name,
  a subdomain, the template and an optional note, and nothing else: the agent gets the
  recommended size in your organization's region, no channel, and none of your organization's
  skills. Size, location, channels and starting from a backup are chosen in the console.
- `agent_template_get`: which template an agent has and how applying it went.
- Applying a template to an agent that already runs takes three calls and a person:
  `template_preview` asks the agent what would change, `template_apply` has your firewall send you
  the confirmation code, and `template_apply_confirm` passes on the code you read to the app.
  `template_cancel` drops what is waiting. The app never sees a code it was not given, and the
  message on your channel says what is applied
  ([`agent-templates.md`](agent-templates.md#the-confirmation-code)).

**Skills and shared notes** (every role reads; owners and admins change, with Change settings
allowed):

- `skills_list`, `skill_get`, `notes_list`, `notes_get`: ControlClaw's skills, your organization's
  own and its sets of shared notes, each with its version, its files by name and size, and how
  many of them can be run. Never what is in a file, and never a value a skill's setup sets.
- `skill_agents_get`: for one skill or one set, which agents have the current version, an older
  one (with its number) or none, and whether each can take it now. `agent_skills_get` asks one
  running agent what it has, and says which skills and sets were changed on that agent or are
  missing.
- Installing takes three calls and a person, like applying a template. `skill_install` names the
  skill or set and the running agents (an agent with an older version is updated).
  `skill_agents_get` shows the agents getting ready and then that your firewall has sent you the
  confirmation code: one code for all the agents. `skill_install_confirm` passes on the code you
  read to the app. `skill_install_cancel` drops it. The firewall checks the code and counts the
  wrong tries, the same five the console's own dialog has
  ([`skills.md`](skills.md)).
- `skill_remove` takes a skill or a set off agents, with no code. A skill an agent changed is left
  there unless the app says otherwise.
- `skill_set_for_new_agents` puts one on the list every new agent starts with, or takes it off.

- The directory: `skill_check`, `skill_import_lookup` (ClawHub or GitHub, every file of one
  version), `notes_check`, and `skill_delete` / `notes_delete` (`confirm: true`); asking an agent for
  one of its skills (`skill_capture_start`, `skill_capture_discard`). **Saving** a skill or a set
  (`skill_save`, `skill_import_save`, `skill_capture_save`, `notes_save`) stays in the console: a new
  version of one on the new-agents list reaches every new agent with no firewall code, and an app
  must not be able to write a file that an agent then runs. Installing on running agents needs
  your firewall's code either way.
- On one agent: `skill_agent_set_enabled`, `skill_agent_remove`, `skill_agent_restore`,
  `notes_agent_remove`, `notes_agent_restore`.

**Your organization's templates** (owners and admins): `templates_org_list`, `templates_org_get` (its
files by name, never what is in them), `templates_org_check`, rename, `templates_org_delete`
(`confirm: true`); saving one stays in the console, for the same reason as a skill (every agent
created from it runs it, with no code); Save as template (`template_capture_*`), testing an agent after a template
(`template_check_*`, with your firewall's code and the key's tokens), Doctor's proposals
(`template_proposals_list`, `template_proposal_get`, `template_proposal_delete`), and after an apply:
`template_rerun` (`confirm: true` for "confirm", which lets its setting steps run as you), `template_mark_todo`, `template_recheck_preview`, `template_code_cancel`, and the
permission a template's ControlClaw-setting steps need (`template_settings_grant` with
`confirm: true`, `template_settings_revoke`). A saved template reaches a running agent only through
an apply, with your firewall's code.

**Your account and access**: your name (`profile_get`, `profile_update`), the browsers that open
your agents (`browsers_list`, `browsers_revoke`, `browsers_sign_out_all` with `confirm: true`), the
connected apps (`apps_list_mine`, this organization's only, `apps_list_org`, `apps_disconnect` with `confirm: true`), two-step
sign-in (`two_factor_overview`: the organization's requirement and who has it on, never your own factors), and the billing status (`billing_status`; never a payment method). For a refused free trial, `billing_trial_card_pay` and `billing_trial_card_cancel` answer the question the console asks ([billing.md](billing.md#when-the-trial-is-refused-asked-before-charging)); both need `confirm: true`, and the first answer gives the amount.
Two switches can only be turned on from an app: `codes_in_console_on` and `two_factor_require`.
Turning either off is done in the console, so the app they restrain cannot lift them.

The app can deny a request an agent made for new agents, for a template, or for a skill or shared
notes, but not approve it: a person approves that on Permission requests in the console, looking
at the card. That is the one rule for all of these asks. It stops a call that comes in over the
MCP server and nothing else: an assistant that works in your own signed-in browser acts as you.

Things the app cannot do, on purpose:

- **Type a secret.** Adding a model key, a web search key, a bot token, an app's key or OAuth
  client secret, a Google OAuth client, a Drive service account, the exit relay's password, an
  AgentMail API key or a secret's value stays in the console: typing it into a chat sends it to
  the model provider. Removing any of them works from the app.
- **Add a website login or type its password.** That happens on your firewall's own page, opened
  from Settings → Secrets; `logins_page` says where. The password never passes through ControlClaw
  or the app. For the same reason no tool returns the signed link that opens a firewall page: the
  tools return the console page, and you press the button there.
- **Connect Twilio.** It takes the auth token; everything else about the phone works from the app.
- **Join a tailnet, open support access, or recover the firewall.** Joining takes your Tailscale auth
  key; opening support access lets a ControlClaw engineer onto a box, which a person should read
  first; recovering the firewall uses the recovery key, which stays in your browser.
- **Make or hold a recovery key.** Turning on backups makes the key in your browser and its
  private half must stay with you.
- **List, switch or create organizations.** A connection is for one organization; the others are
  not its business.
- Change the plan or pay, sign in, and type the code AgentMail emails you. (It can read the plans, their prices and the billing status.)
- Turn off two-step sign-in or "Confirmation codes in the console only", or read backup codes.

Which tools are console-only, and why, is one list in the code (`CONSOLE_ONLY` in
`lib/tools/__tests__/catalog.test.ts`); a new console tool is on the MCP server unless it is added
there with its reason. The plan for the rest is [`docs/plans/mcp-parity.md`](../../../../docs/plans/mcp-parity.md).

An app may call the server 60 times a minute per connection, and try a confirmation code 10 times a
minute. `content_rules_try`, which asks the AI review's model, is held to 5 a minute. Past that it is told to wait a minute.

## Confirmation codes

Some changes (releasing the emergency stop, model keys, channels, Google and other app connections)
need the 6-digit code your firewall sends to you on your chat channel, the same as in the console.
Over MCP it works like this:

1. The app asks for the change and gets a change id back.
2. Your firewall sends you the code, with a line it wrote saying what the code confirms. The app
   can see which channel it went to (for example `telegram:Marco`), never the code.
3. You tell the app the code, and it passes it on. Your firewall checks it.

ControlClaw never has the code, so the app cannot get it from us or skip it. Two things to know:

- **The code you give the app goes to its model provider.** It works once, for that one change, and
  for 10 minutes, so that costs little.
- **An app that can also read the chat the codes arrive in** (for example, if you connected your
  Telegram or email to Claude too) could read the code and confirm without you. If that is a
  possibility, turn on **Confirmation codes in the console only** on Devices → Apps (owners and
  admins). With it on, apps cannot pass codes on: they tell you which console page to
  open, and you type the code there.

## Seeing what the app did

Every tool call is a row on **Activity → MCP**: who, which app, which tool, whether it worked and
how long it took. The arguments and the answer are never stored. A change an app made also has its
usual row under **Decisions**, ending in "(through Claude)" or the app's name. Connecting and
disconnecting an app, and the codes switch, are rows under Decisions too.

## Disconnecting

**Devices → Apps** (Console → Configure → Devices) lists your connections, in every organization,
with when each was connected and last used. **Disconnect** stops the app at its next request; to use
it again, connect it again.

Owners and admins also see **everyone else's** connections to the organization and can disconnect
them, for example when someone leaves. Members see only their own: the Devices page is open to every
role, and a member sees just the Apps section on it (Browsers stays owners and admins).

This used to be a page of its own, Settings → Connected apps. `/settings/connected-apps` redirects
to `/dashboard/devices#apps`.

## Agents

Your agents can read their ControlClaw settings too, and ask for changes, through their firewall.
Choose on the **Firewall** page, under **Agents can edit ControlClaw settings**
(`/dashboard/firewall#agent-settings`). Owners and admins change it; members cannot open the
Firewall page. An agent changes almost nothing itself: every change it asks for waits for an owner
or admin on Permission requests. The exceptions are a few changes on itself that only narrow what it
has; see [Changes an agent makes on itself](#changes-an-agent-makes-on-itself).

- **Off**: agents get nothing.
- **Read**: an agent can read its own settings and its peers' (models by provider and name,
  channels, connected apps, Drive folders, web search, the emergency stop, Team chat, internet
  access and security rules; and `email_rules`, the email rules of its own mailboxes, its AgentMail
  inbox and the organization's Gmail if it was given the Google account: who may email it, whom it
  may email, its limits, as the firewall last reported them); and `my_status`, how it is doing, as its
  Home tab shows it: today's numbers in its own time zone, its last actions, its latest CPU and memory
  sample; read from what the console stores, so the box is not asked); and `model_check`, which has
  its firewall try the sign-in or key its own main model (or fallback) uses and says what the provider
  answered (asked again within a minute, it gets the same answer and the provider is not asked).
  Never keys, tokens, secrets, who gets codes, people, billing or traffic.
- **Read and ask**: it can also ask for a change to its own internet access rules. Every request is
  a card on [Permission requests](requests.md#settings-changes-an-agent-asked-for) that an owner or
  admin approves or denies; nothing changes until then.

Whatever the switch says, `off` included, an agent can also report a bug in ControlClaw to our
team and follow it up (`support_report_bug`, `support_list_reports`, `support_get_report`,
`support_reply`). Owners and admins read what their agents reported on each agent's Doctor tab and
with `bug_reports_list`. See [`bug-reports.md`](bug-reports.md).

### Changes an agent makes on itself

In **Read and ask** mode, an agent can make these changes on itself at once, without a card:

| Tool | What it does |
| --- | --- |
| `agents_stop`, `agents_restart`, `agents_pause` | Stops, restarts or powers off itself. A person starts or resumes it from the console |
| `kill_switch_engage` | Engages its own emergency stop. Releasing it needs a person and the firewall's code |
| `backups_create` | Takes an encrypted backup of itself |
| `request_egress_rule_create` with `effect: block`, a stricter update, removing an allow rule | Narrows its own internet access |
| `skill_agent_set_enabled` with `enabled: false` | Switches one of its own skills off; switching one on is a card |
| `email_remove_sender`, `email_remove_recipient` | Removes an address from its own mailbox's senders, or from the people it may email without asking (only an entry for its own mailbox, never one for every mailbox). A Gmail given to several agents is not one agent's own: there the same call files a card |

They run with the role of the person who last set the switch to **Read and ask**, the way a
template's setting steps run as the person who confirmed them. Activity and the decision log say
the agent made the change. If nobody set the switch (a new organization starts on it, with no person
behind it), or it was saved before direct changes existed (save it again to allow them), or that
person has lost the role or cannot reach that agent, or the switch was lowered since, the same call
files a card instead. So does a rule change that would give the agent more.

### Console changes an agent asks for

In **Read and ask** mode, an agent can also ask for these, for itself or for another agent of your
organization. Each is a card on Permission requests; approving runs the console's own tool, with the
input on the card, as the person who approved:

| Tool | On |
| --- | --- |
| `request_agents_stop`, `request_agents_restart`, `request_agents_pause` | another agent |
| `request_agents_start`, `request_agents_resume` | another agent |
| `request_agents_resize` | itself or another agent. The card says what the new size costs, from the same preview a connected app reads before `confirm: true` |
| `request_kill_switch_engage`, `request_backups_create` | another agent |
| `request_mac_device_approve`, `request_mac_device_reject`, `request_mac_device_remove` | itself: approve, turn away or remove a Mac app device. Your firewall asks for a code for every device change, so even narrowing ones are cards |
| `request_brain_connect`, `request_brain_disconnect` | itself: use the organization's brain (read and write, or read only), or stop using it. Your firewall sends you the code |
| `request_template_rerun` | itself: run its template's steps again |
| `request_meetings_save` | itself: its meetings settings or meeting instructions. The card shows every setting it would send and the instructions as the agent's own words; asked for alone, instructions go with the settings that stand now, and are refused while a settings change of yours waits for its code. Members see that the agent asked, not the instructions. After you approve, your firewall sends you the code, typed on the agent's page |
| `request_tailscale_leave` | itself: leave the tailnet. The firewall asks for a code even to leave |
| `request_webhooks_register` | itself: a webhook that delivers to it, checked by OIDC. The card says in words who signs its deliveries and which port and path they reach. Your firewall sends you the code |
| `request_agents_hard_reboot`, `request_agent_storage_grow`, `request_agent_update_start` | itself or another agent. The card says what a hard reboot cuts off; an update asks you for the firewall's code after you approve |
| `request_email_add_sender`, `request_email_add_recipient` | its own mailbox: let an address or domain email it, or let it email one without asking. The card names the mailbox and the address; your firewall sends you the code, typed on Security rules → Email |
| `request_integrations_assign`, `request_drive_assign` | itself: give it, or take away, one of the organization's app integrations or Drive folders |

If the change waits for a confirmation code (giving the agent an app integration or a Drive folder),
your firewall sends it to you after you approve, and you type it on the Integrations or Drive
folders page, which picks the waiting change up. The agent never sees it. `agent_settings` now also
lists the organization's app integrations and Drive folders (`organizationApps`,
`organizationDriveFolders`: each one's label, app or access, and id) and the agent's own, so it can
ask for one by id; never a key. The card shows the app's name and account, or the folder's name and
whether it is read only or read and write, not the id. Approve is refused to anyone who could not make the change
in the console themselves.

Which tools an agent may use without asking is one list in the code (`AGENT_DIRECT` in
`lib/tools/__tests__/catalog.test.ts`); adding one is a decision, and the test says so. Another test keeps every direct tool out of the areas where the firewall asks for a code for every change (Mac devices, Tailscale, webhooks and others): a direct call there would send you a code you did not expect. An agent never
gets: resolving a request, releasing an emergency stop, deleting an agent, members and roles, or the
"Agents can edit ControlClaw settings" switch itself.

### Agents and templates

An agent can also read the templates and ask for agents.

In **Read** mode it can list the templates (`templates_list`, `template_get`: names, steps and
to-do items, no file contents) and read which template an agent of your organization has and how
applying it went (`template_state`).

In **Read and ask** mode it can ask for three things. Each is a card on Permission requests, and
nothing happens until an owner or admin approves it:

| The agent asks | What approving does |
| --- | --- |
| `request_agent_create`: one agent from a template | Creates it, as the person who approved, in the time zone the agent named or else yours. The card says what it adds to the bill, and your plan's limit applies |
| `request_agents_create`: 2 to 25 agents from one template | Starts creating them one after the other. While another batch is running, Approve answers with that and the card stays |
| `request_template_apply`: a template for itself or another agent of your organization | Asks that agent for a preview. Nothing is changed. You then press Apply on that agent's Template card, which asks for the confirmation code |

What the card shows comes from two places, and it says which is which:

- **From ControlClaw**: the template's name, its steps, what a person still does afterwards, and
  for one of your organization's templates everything it runs or writes. Also each row as it is
  checked now (a name that is taken says so), and how many agents your plan still has room for.
- **Written by the agent**: the names, the notes and the reason. They are shown as plain text,
  and the characters that turn text around, with the zero-width space, are removed when the agent asks (joiners and emoji selectors are kept: Persian, Hindi and emoji need them). The agent's
  name for a new agent is in the card, not in its title. A note can end up in the new agent's
  instructions, so read it.

The card also says what approving costs and replaces:

- For new agents: how many are within the agents your plan's price includes and how many are
  billed on top, with the amount a month at the monthly price.
- For a template: if a preview is waiting on that agent, approving replaces it. If a confirmation
  code is waiting too, the code that was sent stops working.

Approve is off until the card has read all of this from ControlClaw. If it could not be read, the
card says so with **Try again**, and Approve stays off; Deny works either way.

If the template was changed or deleted after the agent asked, the card says so and approving does
nothing: the agent has to ask again. The agent reads the outcome with `request_status`, and how
far a batch it asked for has got with `batch_state`.

An agent cannot create or apply anything by itself, cannot ask for a second apply to the same
agent while one is waiting, and cannot see a batch it did not ask for.

### Agents, skills and shared notes

An agent can read your organization's skills and shared notes and ask for one.

In **Read** mode it can list them (`skills_list`: ControlClaw's skills, your organization's and
the sets of notes, with versions and how many files each has), read one (`skill_get`: its files by
name and size, never what is in them) and read which agents have which version (`skill_agents`).

In **Read and ask** mode it can ask for two things, for itself or for other agents of your
organization. Each is a card on Permission requests, and nothing happens until an owner or admin
approves it:

| The agent asks | What approving does |
| --- | --- |
| `request_skill_install`: a skill or a set of notes, on up to 20 agents | Starts the same install the skill's page starts, as the person who approved. The agents get ready, your firewall sends **you** the confirmation code, and you type it on the skill's or set's page. Nothing is installed before that |
| `request_skill_remove`: take a skill or a set off agents | Removes it at once. No code: it only takes something away. A skill an agent changed is left where it is |

**An agent never handles a confirmation code.** None of its tools takes one, an ask that carries a
`code` is refused, and what it reads back after an approval says nothing about the code or where it
was sent. If an agent's reason quotes a code, those are only words on the card.

The card shows, from ControlClaw: the skill's or set's name, its version, how many files it has and
how many of them can be run, the ControlClaw settings a skill's setup would change, each agent with
what it has now, and which agents approving would not reach (one that has this version already, is
not running, or runs software too old for it is left out). It also says what approving does about
the code. Written by the agent, and labelled so: its reason. The title is built from ControlClaw's
names.

If the skill or set was changed or deleted after the agent asked, the card says so and approving
does nothing: the agent has to ask again. One request about a skill or set waits at a time.

The limits are the ones every agent request has: 5 waiting for one agent, 20 for the organization,
10 new ones an hour for one agent, and the same request is refused for a day after a deny.

New organizations start on **Read and ask**; organizations that existed before this start **Off**.
Turning it on needs no code: it does not let an agent reach anything new on the internet.

An agent proves who it is through its firewall, not with a token of its own: the firewall knows
which of your agents a request comes from by its private address, and signs the request for it. So
there is nothing on the agent's machine that could be copied and used elsewhere.

**One agent can be narrowed.** On an agent's page, Home tab, the folded **Edit ControlClaw settings** row: follow
the organization, read only, or off. It never gives an agent more than the organization's setting.

**Updates.** An agent gets the tools in its OpenClaw settings once it runs this version, and the
firewall gets its gate (and the port it listens on) the same way: an existing agent or firewall
needs **Update** once. The Firewall page section and the agent's own card say which one is still
missing. The update re-runs the whole setup on the box, so nothing else needs doing.

Agent calls are on **Activity → MCP** like any other, and the firewall's side of each call is on
**Activity → Network**.

### The `controlclaw` skill

Every agent has a built-in skill, `controlclaw`, that tells it how ControlClaw works for it:

- What the firewall's answers mean: a blocked site, a request waiting for your approval (`cc-perm`),
  a message a content rule stopped or held.
- That a confirmation code goes only to you, and that it must never ask for one.
- Which ControlClaw tools it has, and which changes it can only ask for.
- For everything it cannot do itself, the steps for you and a link to the console page. Examples are
  allowing an email recipient, adding a website login or a model key, and connecting Google with
  **Copy prompt**. It never asks you to paste a key or a password to it.

The links use the console's address from `whoami` (`consoleUrl`). The tool list and the links are
generated from the agent tools and the console's pages, so they stay in step with this release. An
agent gets a new version of the skill when you update it.

## Gotchas

- **One connection, one organization.** Switching organization in the console does not move a
  connection.
- **Your firewall's code message does not name the app yet.** The control plane sends the app's
  name with the change; the line "Asked through the app (MCP): Claude" appears at the end of the message once your firewall is updated
  to a version that prints it.
- **"Unverified" is not a warning about the app's code.** It means ControlClaw cannot tell who
  published it. Claude's own apps are verified.
- **The app is told about role changes on its next tool list.** If your role goes down, a tool the
  app still remembers is refused when it calls it.
- **Removing someone from the organization** cuts their connections to it at once, even though
  their app may hold a token for a few more minutes.

## How it works

- The server is `app/(mcp)/api/mcp/route.ts`, built on `@modelcontextprotocol/server` 2.x:
  stateless, POST only, one fresh server per request. Clients on the 2025 protocol are answered
  without sessions too.
- Sign-in is better-auth's OAuth 2.1 server (`@better-auth/mcp`, `@better-auth/cimd`, `jwt`).
  Clients register with a Client ID Metadata Document (Claude) or Dynamic Client Registration
  (others). PKCE is required. Access tokens are 10-minute JWTs for the resource `/api/mcp`, with the
  organization in `org_id`; refresh tokens rotate and last 30 days.
- Discovery: `/.well-known/oauth-protected-resource/api/mcp` and
  `/.well-known/oauth-authorization-server/api/auth` (plus the OpenID configuration next to it).
- A tool runs inside an MCP call context (`lib/mcp/call-context.ts`), which is how the decision
  log gets `via: "mcp"` and a firewall command gets `requestedVia`. Rate limits count the
  `mcp_call` rows already written (`lib/mcp/rate-limit.ts`).
- The agent endpoint is `app/(mcp)/api/mcp/agent/route.ts`. The firewall's gate signs each call
  with the firewall's own key (`purpose: "agent-mcp"`, the agent's id and the body's sha256);
  `lib/mcp/agent-auth.ts` checks it against the firewall's registered key. Reads are
  `lib/mcp/agent-reads.server.ts`; requests and applying them are
  `lib/mcp/agent-requests.server.ts`, and the card's diff comes from `app/(mcp)/lib/settings-change.ts`.
- Skills and shared notes: the app's tools are `app/(skills)/lib/skills.tools.ts`, each output built
  field by field so that a field added to a page's view stays out of a tool. The agent's reads, asks,
  card data and approval are `lib/mcp/skill-asks.server.ts` (`app/(mcp)/lib/skill-asks.ts` for the
  proposal and the schemas, which are strict so that an unknown field such as `code` is refused).
  Approving calls `startSkillInstall` or `removeSkillFromAgents` (`skill-apply.server.ts`) as the
  approver; nothing on the firewall or the agent is different from an install started on the page.
  The tools that pass a code on share one count (`CONFIRM_TOOLS`, `lib/mcp/rate-limit.ts`), and none
  of them is offered when the organization takes codes in the console only.
- Every call verifies the token against the keys in our database (`lib/mcp/verify-token.ts`), then
  checks that the consent still exists and that the person is still a member
  (`lib/mcp/caller.ts`). The tools are the same definitions WebMCP uses (`lib/tools/catalog.ts`),
  run through a server-side oRPC client whose context is that person, so every procedure does its
  usual checks.
- The pages are `/oauth/login` (sends you to `/login` and back), `/oauth/organization` and
  `/oauth/consent`. The Apps section is `app/(mcp)/components/ConnectedAppsPanel.tsx`, loaded by
  `runGetConnectedAppsView` in `app/(mcp)/lib/connections.server.ts`. Demos: `/demo/mcp-consent`,
  `/demo/connected-apps`, and the whole Devices page per role on `/demo/devices`.
- Tests: `app/(mcp)/lib/mcp.e2e.test.ts` (DB), `app/(mcp)/lib/skill-asks.e2e.test.ts` (DB) and
  `app/(mcp)/lib/__tests__/oauth-flow.test.ts`. Demo of the skill card: `/demo/skill-asks`.
