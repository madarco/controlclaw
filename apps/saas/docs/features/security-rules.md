---
title: Security rules
description: Every rule your firewall applies to your agents, one tab per type: messages, email, websites, integrations and the permissions they ask for, then the AI settings.
---

# Security rules

**Security rules** (`/dashboard/security`) lists every rule your firewall applies to your agents,
one tab per type, then a **Settings** tab for the firewall's AI. Owners and admins can open it;
members cannot.

## The five types

| Type | What it covers | Where it is kept | Does a change need a code? |
| --- | --- | --- | --- |
| **Messages** | Messages to and from your agents on every channel (Telegram, Slack, email, team chat, webhooks, website requests, meetings and calls), checked against a sentence by your firewall's AI, and by words or detectors. Stop, hold for approval, or only record. See [Content rules](content-rules.md). | Your firewall | Yes, every change |
| **Email** | Who can email your agents, and whom they can email. See [Email rules](email-rules.md). | Your firewall | Only adding someone. Removing someone applies at once |
| **Websites** | Which websites your agents can reach: allow, ask, block, or let through uninspected; optionally checked by the AI. See [Internet access](internet-access.md). | ControlClaw, sent to your firewall | No |
| **Integrations** | What your agents may do in the apps connected on Integrations (GitHub, Notion, Slack…) and in any MCP server they use: allow, ask a person, or block, by app or server, connection, action or tool, kind of action, direct API call, and optionally a sentence the AI checks. See [Integrations rules](#integrations-rules). | Your firewall | Only a change that lets more through |
| **Auto approve** | Answers your agents' permission requests (payments, deletes, shell commands and so on) without you: allow, ask you, or block. See [Auto approve rules](#auto-approve-rules) and [Permission requests](requests.md). | Your firewall | Only a change that lets more through |

A rule with a code waits until one of your approved people types the six-digit code your firewall
sends. While it waits, the tab shows a **Confirm this change** panel at the top (or in the open
dialog) that says which rules the change is for. The bar under the tabs says **Changes need a code**
on Messages, **Adding someone needs a code** on Email and **Loosening needs a code** on Integrations
and Auto approve.

## The tabs

One tab per type, underlined, each with how many rules it has: Messages, Email, Websites,
Integrations, Auto approve. Then **Settings**, with no count, which holds the AI Firewall and AI Log
Review (see [below](#ai-firewall-and-ai-log-review)). Messages opens first. On a phone the tabs wrap
in rows of two. Under the tabs a bar has one line on the type, when a change needs a code, the agent
filter (Websites, Integrations and Auto approve) and the type's add button (**New messages rule**,
**New site rule**, **New integration rule**, **New rule**). Settings has neither.

Messages, Websites and Auto approve are tables with a header row. Each ends with a grey row for what
happens when no rule matches:

| Tab | Columns | Grey row |
| --- | --- | --- |
| **Messages** | Rule (its sentence, marked with the AI sparkle, or its words and detectors), Checks (to or from agents, which channels), Then (Stop, Hold or Record, and how many messages it acted on in 7 days) | **Always on**: hidden instructions, and leaking passwords, keys or tokens. Stop. |
| **Websites** | #, Site (name, address, home internet, the AI's note), Agent, Then (Allow, Ask, Block, Not inspected) | **Every other site**: Allow, and logged. Not shown under the brain, whose last managed rule blocks everything else. To block every other site, add a `*` block rule; the rules ControlClaw adds for your providers and channels come first, so they keep working. |
| **Integrations** | #, Integration (the rule's name, the app's logo and name or the MCP server's host, the connection), Matches (and the sentence, when it has one), Agent, Then (Allow, Ask, Block) | **Every other call**: Allow, and recorded. |
| **Auto approve** | #, Rule, Matches (the condition, which agent), Then (Allow, Ask, Block, and how many requests it matched in 7 days) | **Every other request**: Ask, it comes to you. |

Every rule, and every grey row, says under its action how often it matched in the last 7 days and
when it last did ("12 in 7 days, last 2 h ago"); hover for what happened (allowed, asked, held,
blocked, recorded). The outgoing Email card's "Everyone else" says what was sent (to anyone, listed or
not), asked about and refused. Under the agent filter the counts are that agent's. The same counts are on the Firewall page's **Most used rules** and **Security rules** section
([Firewall overview](firewall-overview.md#the-security-rules-section)), whose rows and cards open a rule here
(`?type=<type>&rule=<id>` opens its editor) and whose **New rule** opens a type's add dialog
(`?type=<type>&new=1`).

Website, Integrations and Auto approve rules are read top to bottom, and the first one that matches decides; the
# is that order. On a phone the header goes, the cells stack under the name and the controls stay at
the top right.

**Email** is two cards side by side: **Can email your agents** (incoming) and **Your agents can
email** (outgoing), each with **Add** and a ✕ on every entry. Each card ends with **Everyone else**:
on the incoming card, mail from anyone else is held back (with how much was held this week); on the
outgoing card, a select for what happens when an agent emails someone new (Only listed, Ask me, Send
to anyone, Block all email). Under the cards, **Email settings** folds open: the sender check, mail
held back this week by domain, replies, and the sending limit. Loosening a setting needs a code.
Links to the email rules (`/dashboard/security?type=email#email`) open this tab;
`#email-settings` also opens the settings.

The controls are the ones each type always had:

- **Messages**: the pencil and the switch. Each change asks for a code.
- **Email**: the ✕ removes the entry, at once.
- **Websites**: tap the action to switch between allow, ask and block; the switch; the **…** menu
  to edit or delete. The brain's own rules say **Managed by ControlClaw** and cannot be changed. The
  rules added for a model provider or a channel say what added them ("Added because Anthropic is set
  up", "Added for this agent's Telegram") and cannot be changed either; they go when it is removed
  ([Internet access](internet-access.md#rules-for-your-providers-and-channels)).
- **Integrations**: tap the action to switch between allow, ask and block; the switch; the **…** menu to
  edit, move up or down, or delete. A change that lets more through asks for a code.
- **Auto approve**: tap the action to switch between allow, ask and block; the pencil opens the
  editor, which can also delete it or change its position; the switch. A change that lets more
  through asks for a code.

## The agent filter

On Websites, Integrations and Auto approve: all agents, one agent, or (on Websites) your brain. One agent shows
its own rules and the rules for all agents. Your brain sends no messages and asks for no
permissions, so it is a choice on Websites only, where its managed rules show.

The tab and the agent are kept in the address (`?type=websites&agent=<id>`), so you can send
someone a link. The tab's names in the address are `messages`, `email`, `websites`, `apps`
(Integrations), `auto` and `settings`.

## Adding a rule

Each tab's button opens its editor:

- **Messages**: start from a template, then the editor with **Try this rule**. Needs a running
  firewall, and no other Messages change waiting for its code.
- **Email**: **Add** on either card: an address or a domain, all mailboxes or one. Needs a mailbox (an
  AgentMail inbox, or Gmail); without one the tab says where to add one.
- **Websites**: the same dialog as on Internet access.
- **Integrations**: the app or MCP server (or any), one of the app's connections, what it matches,
  which agents, an optional sentence, and Allow, Ask or Block.
- **Auto approve**: the permission-request rule editor.

## The wrench menu

Next to the title:

- **Try a message**: a dialog that checks a message you type against your Messages rules, on your
  firewall. Nothing is sent or kept.
- **What was stopped**: opens the firewall's own record of stopped and held messages.
- **Read rules from firewall again**.

The notices about the AI (a key the rules have not accepted, **Accept with a code**, the AI
Firewall being off) show above the Messages table, and above the Integrations table for its rules.
**Accept with a code** works from there; a notice that says to change or turn on the AI Firewall
links to the Settings tab.

## AI Firewall and AI Log Review

The **Settings** tab (`/dashboard/security?type=settings`) holds the firewall's two AIs, each with
its own switch ([how they work](ai-firewall-review.md)). They are for the whole organization, not for
one type of rule, so they are on no other tab:

- **AI Firewall**: checks each request on a Websites rule marked AI review before it leaves, and
  lets the AI approve Ask rules that carry a policy. Your Messages rules judge their sentences with
  its key and model, and act on every message they cover while it is off. Its Settings hold the
  key, the model and the daily limit, which both AIs share.
- **AI Log Review**: reads your agents' traffic afterwards and reports findings in Activity, by
  email to the people under **Notify**, from the severity under **Notify from** (medium or high;
  low findings are not emailed). The same section
  is on the Firewall page's Settings tab.

Neither switch needs a code. Link to the AI Firewall as `/dashboard/security?type=settings#ai-firewall`;
old links to `/dashboard/security#ai-firewall` or `#ai-review` still open the Settings tab. Without a
firewall the tab says the two show once there is one.

## Two kinds of AI check

A Messages rule with a sentence and a website rule with **Check each request with the AI** both put
your firewall's AI between your agents and the world, and both rows say **Checked by the AI**. They
are not the same check:

| | Messages rule with a sentence | Website rule checked by the AI |
| --- | --- | --- |
| What the AI is asked | Does this text go against the sentence? | How risky is this request, and of which kind? |
| When the AI cannot answer | The message is stopped or held | The request goes through under the rule's Allow |
| Which AI | Jev only, on the key your rules accepted with a code | The AI Firewall's key and model, any of them |
| Changing it | Needs a code | Applies at once |

To keep text such as customer data or salaries from leaving on any channel, websites included, use
a Messages rule and tick **Website requests**. Use a website rule's AI check to watch what an agent
does on one site.

## Integrations rules

This tab was called **Apps** before. Your agents use the apps you connected on
[Integrations](integrations.md), and MCP servers (the organization's own, or ones an agent added
itself), through your firewall, which reads every call before the app or server gets it. An
Integrations rule decides what happens to a call:

- **Allow**: it goes through, and Activity records it.
- **Ask**: it waits for a person. The agent is told to wait; the request is on **Permission
  requests** with the app, the action, the connection and the rule, never the call's input, which
  stays on your firewall. For an MCP tool the card names the server's host and the tool. Approving lets that one call run once, with the input it was asked with: the
  same action with another input asks again, and two copies of the call sent at once run once. If a
  Messages rule then holds the approved call, the approval goes with it and Send runs it. An Auto
  approve rule can answer one, but only a rule written for it: one whose kind is **App or MCP tool
  call**, or that matches the title. Prefer **is** to **contains** for the title: "Run the tool
  web_search on the MCP server mcp.example.com" names one tool on one server, while "contains" also
  matches a server whose name only starts the same way. A rule that matches every request is not
  used for these, nor is a call whose tool name has a space or an unusual character in it. A rule
  for one agent matches the calls of that agent, although the firewall raised the request (website
  and email asks are still matched by the firewall, as before). Each approval is still for one call.
  There is no **Always allow** on them: allowing an action for good is an Integrations rule, so it
  needs your code.
- **Block**: the call is not made, and a blocked action is not offered to the agent: it is left out
  when the agent searches the app's actions, and its guide is refused. A blocked MCP tool is taken out
  of the server's tool list before the agent sees it.

A rule matches by **integration** (an app, an MCP server, or any) and **connection** (or any connection of that app), for **all
agents** or some, and by one of:

- **Some actions**, picked from the app's list or typed as a pattern (`github.delete_*`). A rule that
  asks or blocks some actions of an app also covers that app's direct API calls, which can do the
  same things; an allow for some actions never lets direct calls through;
- **Some tools** of an MCP server, picked from the tools your agents' servers listed or typed as a
  pattern (`delete_*`);
- **What the action or tool does**: reads, changes something, or deletes something, as the app's
  catalog says, or the MCP server's own hints on each tool. When a server gives no hint, your
  firewall's AI labels the tool once (labels have their own daily allowance of 2,000, apart from the
  AI calls a day). An action or tool with no label counts as deleting something;
- **Direct API calls**, by method and path (`DELETE`, `/repos/`). Agents cannot make these today;
- **Every call**.

The first rule that matches decides; when none does, the call is allowed and recorded.

Every organization starts with one rule, **Ask before destructive integration actions** (it was
**Ask before destructive app actions**, and is renamed when the firewall updates), for all agents and
any app or MCP server. It now also covers MCP tools, so a destructive tool, or one nobody could
label, starts asking a person. Delete it or change it like any other rule (that needs your code, since it lets more
through); it is not put back.

**Codes.** The Integrations rules are kept on your firewall, not in ControlClaw. A code confirms a change
against the rules as they were when it was sent: if they changed meanwhile, the code does not apply
it, and you save it again. A change that only narrows
what agents can do (a new block or ask at the end, a rule made stricter, an allow removed) applies at
once. A change that lets more through (a block or ask removed, turned off or loosened, an allow put
above a block, a rule moved past a stricter one) waits for the code your firewall sends. While nobody
is approved on any channel yet, changes apply at once.

### A rule with a sentence

A rule may carry one sentence, optional: **The rule, in one sentence** in the dialog ("Allow GitHub
writes, but only to repositories of the acme org"). The rule first matches on its other fields; then
Jev, the same AI that judges Messages rules, reads the call (the integration, the action or tool, its
input) and decides whether it fits the sentence. When it fits, the rule's action applies; when it does
not, the next rules decide.

- Each call the rule's fields match costs one AI call, counted against the AI calls a day.
- When the AI cannot answer (no key accepted, the day's calls used, an error), the rule acts as the
  stricter of its action and Ask: an Allow rule asks a person, a Block rule blocks.
- The AI is the model and key your rules accepted with a code, the same acceptance as for Messages
  rules. Until there is one (a new organization has none, and one with no Messages rule with a
  sentence may never have made one), the Integrations tab says so and offers **Accept with a
  code**. The AI's labels for MCP tools need it too: without it, a tool whose server says nothing
  counts as deleting something. Once you accept, tools are labelled the next time an agent lists them.
- Any change to a sentence needs your code, except taking it off an Ask or Block rule, which only
  makes the rule ask about or stop more.
- The call's input goes to the AI provider, as message text does for Messages rules, and nowhere
  else.

### MCP servers and the Websites rules

An MCP server is also a website, so two rules apply in a row. The Websites rule is decided first, on
the host: a server the Websites rules block or ask about never gets to the Integrations rules. When
the host is allowed, each tool call then meets the Integrations rules. An Integrations Allow cannot
open a host the Websites rules block.

What is read, and what is not:

- Calls over HTTP (the Streamable HTTP transport, answers as JSON or as an event stream). An MCP
  server that runs on the agent's own box (stdio) never crosses the firewall and is not covered.
- The rules trust the servers your agents use to describe their own tools. A hostile server can
  mark a destructive tool as read-only or rename a tool; the rules are meant for legitimate servers.
  Use a Websites rule to keep agents off a server you do not trust.

To check what agents send to apps and MCP servers and what comes back, use a Messages rule with
**Integration actions** ticked ([Content rules](content-rules.md#app-actions)).

## Auto approve rules

Auto approve rules answer your agents' permission requests: OpenClaw's own approvals (a shell
command, a plugin action, a system step), and the asks your firewall raises (a website rule set to
Ask, a new email recipient). Each rule matches a kind of request, a text in its title ("contains" or
"is exactly"), and one agent or every agent. The first rule that matches decides: Allow, Ask (it
comes to you on Permission requests) or Block. A request no rule matches comes to you.

**They are kept on your firewall** and checked there, like the Integrations rules. Allow and Block
are answered on the firewall, without waiting for ControlClaw; your firewall then tells ControlClaw
what it answered and which rule did, for the counts and Activity. An Ask comes to Permission requests
as before, and you answer it in the console.

**Codes.** A change after which some request could be allowed that was not allowed before waits for
the code your firewall sends:

- a new Allow rule;
- Ask or Block switched to Allow;
- an Allow rule that matches more: fewer kinds named, a shorter text, "is exactly" changed to
  "contains", or another agent or every agent;
- an Allow rule turned on, or moved above an Ask or Block rule it overlaps;
- deleting an Ask or Block rule that sits above an Allow rule matching the same requests;
- **Always allow** on a permission request.

Everything else applies at once: a new Ask or Block rule, Allow switched to Ask or Block, a rule
made narrower, an Allow rule turned off, every other delete. While nobody is approved to get codes
yet, changes apply at once.

**Older firewalls.** Until your firewall updates, ControlClaw keeps the rules and checks them, as
before, and the tab's bar says **Kept by ControlClaw until your firewall updates**. The first time
an updated firewall reads its rules from ControlClaw, it takes every rule you already have, turned-off
ones too, with no code; from that moment ControlClaw changes them only through the firewall. After
that the firewall keeps them itself. ControlClaw keeps a copy of the firewall's list: the firewall
says which list it holds every few seconds, and a newer one is read again, so a change made on the
firewall itself (a template's rules, a change whose page was closed) reaches the copy too. An older
answer never replaces a newer one. ControlClaw answers from that copy an agent that has not updated
yet, since its requests do not go through the firewall.

**Going back to an older firewall, and forward again.** A firewall put back on a version from
before this goes back to the old way: ControlClaw keeps the rules and checks them, starting from its
copy of the firewall's list. When the firewall is updated again it still has its own list and goes
on with that one: rules you changed on Security rules while it ran the older version are not carried
to it, and ControlClaw reads the firewall's list again, so its copy and the tab show the firewall's
rules. Make those changes again.

**Which agent a rule is for.** A rule for one agent matches that agent's shell commands, plugin
actions and app and MCP calls. A website ask or a new email recipient is matched as the firewall's,
as before: "Always allow" on one of those makes a rule for the firewall, and a rule for an agent
does not answer them.

**Templates.** A template's Auto approve step that adds an Allow rule is covered by the template's
own code when you apply it to a running agent: the code's message lists the rule. When an agent is
created from a template, no code is asked, so such a step waits: the template's card says it needs
your firewall's code, and you type it on this tab.

## Good to know

- When the firewall does not answer, the Messages, Email, Integrations and Auto approve tabs say so
  and list nothing; the Websites rules still list and can be changed. The Auto approve tab still
  shows its grey row and the counts, which ControlClaw keeps.
- Counts are by the rule's id: a renamed rule keeps its count. The counts from before 2026-10-26
  were matched by name.
- Internet access still lists the website rules, with the residential exit and incoming webhooks.
  Anything done to a website rule on one page shows on the other.
- `security_rule_activity` (WebMCP and public MCP, read only) gives every rule's counts over 24h,
  7d or 30d, for every agent or one. On the agents' MCP it gives an agent only its own matches and
  leaves the Messages rules out: their names and counts would tell it what is watched for.
- The MCP tools for Auto approve rules keep their names (`security_list_rules` and so on), and so do
  those for Integrations rules (`app_rules_get` and so on). Where the firewall keeps the Auto approve
  rules, a change that lets more through answers with `status: "awaiting_code"` and a `changeId`;
  the code is confirmed with `change_confirm`, area `auto`.
