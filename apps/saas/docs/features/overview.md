# The Overview and the Agents list

Console v3, unit 7 (`docs/plans/console-v3.md`). The Overview is the console's first page
(`/dashboard`); the Agents list is `/dashboard/agents`. Both show each agent as the same card.

## The Overview

- **Header.** "N agents running", and in red how many need help (setup failed, unreachable, or the
  kill switch could not stop them). For owners and admins, also how many agents still have a
  required setup step left that was not skipped in this browser.
- **Setup wizard.** Under the header, for owners and admins: the next setup step of the newest
  running agent that still has a required step left. See [Setup wizard](#setup-wizard).
- **Notices.** The firewall-forgotten notice and the attention lines (a failed agent, the health
  check's unreachable agents, the firewall's disk locked, the firewall off, Google signing out
  every 7 days) stay above everything. The firewall's locked disk used to be a pill on the
  Shortcuts card; it is a notice of its own now, with Unlock.
- **Three cards.** *Requests today* and *Blocked today*: today so far against yesterday up to the
  same time, and the last 24 hours (hover for an hour): a line for requests, one bar per hour for
  blocked, since most hours have none. *AI usage this month*: the
  included AI tokens used against what the plan includes, with the reset date. On a plan whose
  tokens are given once (Solo) there is no reset date, and the card has an Add LLM subscription
  link to AI models in its place. It says "Off" when included AI is not on, and "Used up" or
  "Paused" when it cannot answer. A new organization's included AI turns on by itself when its firewall first
  reports, so until then the card shows it at zero rather than "Off" (`startsAutomatically` on the
  included AI view). The gateway reports a monthly total per key, not an hourly count, so this card
  has a bar instead of a line.
- **Agents.** The newest six as cards, then "View all N agents". Owners and admins get the
  dashed New agent tile.
- **The rail** (right, or on top on a phone). *Waiting for you*: the newest permission request
  with Approve and Deny, and how many wait. An agent's own ask (a settings change, a new agent, a
  skill) shows Review instead, because what approving does is explained on the full card on
  Permission requests. Members see the request and "Waiting on an owner or admin". The card
  follows the same live stream as the Permission requests page. *Recent activity*: the last four
  things that happened. Under the rail, a line on the firewall in whichever state it is in (on,
  starting, not on, or, for a new organization, "The firewall comes with your first agent"), with
  Manage. On a phone the rail comes after the agents.

The Shortcuts card, the four-number stat grid and the full-width activity card are gone.

## Setup wizard

One card that shows only the next thing to set up on an agent, not a list. It is on the Overview
(the banner) and at the top of the agent's Home tab (a smaller version, for that agent).

- **The steps.** The agent's template to-dos (the same list as the Template tab and the
  provisioning screen), plus three checks the console makes for every running agent: an AI model
  that works, a channel, and Google (optional). The model step is done while a primary model
  answers or one is still being sent to the agent. It says "Fix the AI model", with the problem's
  sentence, while a refused key, no credit or a failed sign-in is open on the problems list. When
  the template has its own channel or Google item, the console's check is left out, so a step is
  never shown twice. A template's Google item can be required; the console's is optional.
- **Order and counter.** Required steps first, then optional ones (labelled Optional). The counter
  is the position of the step shown in the whole list ("4/7"), and the ticks under it show which
  steps are done.
- **Buttons.** The main button opens the page where the step is done (Open Channels, Open Meetings,
  Open Email rules…). A to-do with no page of its own, such as a restart that failed after the
  template was applied, opens the agent's Template tab. *Mark as done* is offered to owners and
  admins on the to-dos the console cannot check (a secret, files, an email rule), and marks them
  the same way the Template tab does. *Skip for now* moves to the next step.
- **Skips** are kept in a cookie per agent (`cc_setup_skip_<vmId>`), in that browser. *Skip for
  now* on a required step hides it for a week. An optional step's button says *Skip*, and hides it
  for good (the cookie lasts a year), so an agent that does not need Google is not asked again.
  A cookie, not `localStorage`, so the page leaves skipped steps out of the first paint. Other
  people and other browsers still see them.
- **When it shows.** On the Overview, only for agents with a required step left. If several have
  one, the newest is shown, and when every step left on it was skipped, the next agent. Once only
  optional steps are left, the banner goes. On the agent's Home tab it stays while any step,
  optional too, is not done and not skipped. Members see neither, as they cannot do the steps.
  Stopped, starting and failed agents are left out: their card already says what is going on.
- **Not in it.** The template's "An owner has to confirm" items: reading them needs the firewall,
  and the Template tab has their buttons. The provisioning screen and the template card keep their
  full to-do list.

## The agent card

- **Screen tile.** A small picture of the agent's screen (320 pixels across), read again every
  30 seconds while the card is on screen. Pressing it opens the agent's chat (the OpenClaw
  dashboard) in a new tab, the same as the Chat button. While the chat cannot open (the agent is
  stopped or stopped by the kill switch, its address is still getting a certificate, or, on the
  Agents list, which checks the OpenClaw process, OpenClaw is not running) the tile does nothing
  and its tooltip says why. To see the agent's browser live, use the Watch button under
  the card, or Watch screen in the card's menu: it opens the browser in a tab of its own, through
  the one-shot link the Screen button has always used. Nothing in the console frames the agent's
  browser: the box answers `X-Frame-Options: DENY` on purpose (agent-browser.md). The agent takes
  at most one picture every 30 seconds, only while someone is looking, and the picture passes
  through ControlClaw without being stored (docs/plans/screen-thumbnail.md). An agent too old to
  send one, or whose screen is not running, shows a drawn browser window instead. A stopped,
  starting or broken agent's tile says so. On the agent's Home tab the same tile opens Watch
  instead (agent-stats.md).
- **Traffic.** Over the tile's foot: today's requests and blocked requests, and the last 24 hours
  as two lines (blocked in red, drawn on a third of the scale so a handful shows).
- **Status** under the name: Working, In a meeting, On a call, Idle, Stopped, Setting up, Starting,
  Needs help, OpenClaw stopped, Stopped by kill switch, Could not be stopped. In a meeting and On a
  call come from the meetings and calls the agent reports as going. Working is a run somebody asked
  for that has not finished and showed a step in the last hour (heartbeats and scheduled jobs do not
  count). The line under it is the run's title, or "Working on a request · 4 min so far" until the
  title arrives (the agent sends it when it ships the run, within seconds). An idle agent's line says
  what it answers with and where people reach it, or what setup is doing. All of it comes from the
  console's own rows; the card asks the agent nothing for it.
- **Badges:** approvals waiting, newer software, disk locked or not paired.
- **Needs help** adds a red border and a Fix button that opens the agent's Doctor tab.
- **Tools:** CPU and memory rings (read from the agent while the card is on screen, once a minute;
  nothing is stored), Watch, Chat, Meeting controls (owners and admins) and Files. Each opens the
  agent's own page in a new tab, as the agent's page does.

## The Agents list

A **Cards / List** switch in the header. The choice is kept in the browser (`cc-agents-view` in
localStorage). The list has Agent, Status (with "N approvals", which opens Permission requests),
Last action, and a menu (Open settings, Open chat, Watch screen). Clicking a row opens the agent's
settings page. There is no spend column (owner decision). Below 768 px the last action
moves under the name. Bulk create, the batch list and the provisioning, update and disk badges
are unchanged.

**Last action** is the agent's newest tool call, with the host of a request it made within a
minute ("browser · www.skyscanner.net · 2m ago"), or its newest request when that is newer. Two
kinds of row are left out: the generic `tool_call` rows (every tool call also ships as itself) and
requests that held the connection over 25 s, which are long-polls such as Telegram's
`getUpdates`. Without that, every agent with Telegram would read "POST · api.telegram.org".

## Where the numbers come from

- Requests and blocked requests, the organization's and each agent's, come from the hourly rollup
  `egress_hourly` (firewall-overview-charts.md, migration 0117), never from the raw `agent_activity` rows:
  those would mean reading every request of two days on each page load. The rollup counts whole UTC
  hours, so "yesterday to the same time" includes the hour now falls in on both days. "Today" is the
  UTC day on both pages, so an agent's card shows the same numbers on each.
- The last action is read from `agent_activity`, two backward walks per agent on the index
  (organization_id, vm_id, source, occurred_at): tool calls of the last 7 days, requests of the
  last 24 hours. Requests look back less far because long-polls are left out by a filter the index
  does not hold.
- The Agents list reads `agents.live` once a minute while the tab is visible.

## Files

| File | What it is |
| --- | --- |
| `app/(dashboard)/dashboard/page.tsx` | The Overview |
| `app/(agents)/components/AgentLiveCard.tsx` | The agent card (replaces `AgentCard` and `OverviewAgentCard`) |
| `app/(agents)/components/AgentsTable.tsx`, `AgentsListView.tsx` | The list and the Cards / List switch |
| `app/(agents)/lib/agent-live.ts`, `agent-live.server.ts` | Status, the rollup fold, the last action, and their queries |
| `app/(dashboard)/components/OverviewRail.tsx`, `AiUsageCard.tsx` | The rail and the AI usage card |
| `app/(agents)/components/SetupWizard.tsx` | The setup wizard, banner and compact |
| `app/(agents)/lib/setup-wizard.ts`, `setup-wizard.server.ts` | The steps, the next step and the skip cookie; the facts for every running agent, one read per table |
| `app/demo/setup-wizard` | The setup wizard in every state |
| `app/(requests)/components/CompactPermissionCard.tsx` | The rail's request card |
| `app/demo/console-v3-overview` | Every state on fake data, with a First run section (agent starting, included AI on, Solo's tokens given once) |
