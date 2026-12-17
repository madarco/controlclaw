# The Firewall page and its Overview

The Firewall page (`/dashboard/firewall`, owners and admins) has a hero and three tabs.

- **Hero**: "Protecting N agents" with a pulsing shield while the proxy is up and reporting, or the
  firewall's state when it is not (starting, stopped, failed, not responding, updating). Under it:
  when it last checked in and its region. Restart, Hard reboot, Logs, Update and Stop are on the
  right, as before. Notices about the box itself (a command in progress, an update, a store it
  cannot read, the setup log, a kept idle firewall) stay above the tabs.
- **Overview**: the numbers below.
- **Settings**: AI review, Agents can edit ControlClaw settings (three radio cards), Doctor,
  Support access, Encrypted disk, Advanced, Automatic updates.
- **Confirmation codes**: who gets the codes.

The tab is in the URL fragment (`#settings`, `#codes`). Links written before the tabs existed
still work: `#ai-review`, `#agent-settings`, `#automatic-updates`, `#doctor` and `#disk` open
Settings, `#code-recipients` opens Confirmation codes, and the page scrolls to the section.

## What the Overview shows

Metadata only: hosts, methods, counts, durations, verdicts. Never paths, bodies or headers.

The Overview reads, top to bottom: the four cards, the traffic chart, **Live requests** beside
**Most used rules**, AI Log Review, **Where traffic goes** beside **By agent**, the **Security rules**
section, and **Protected services**.

| Card | What it counts |
| --- | --- |
| Requests / min | Requests in the last full minute. The line is each hour's average per minute over 24 hours. The badge compares today so far with yesterday up to the same time. |
| Blocked today | Requests the firewall blocked since midnight (the reader's own time zone), with one bar per hour over 24 hours. Badge as above; an increase is red. |
| Typical response time | The **median** time of allowed requests over the last 24 hours. It leaves out tunnels (the firewall did not see inside them) and requests over 25 s: Telegram's `getUpdates` holds a connection for about 30 s, and on an agent with Telegram half the requests are such long-polls. The line is each hour's median. |
| This month | Requests since the 1st (UTC), and the day it resets. The plan's allowance and a bar will come with the pricing decision. |

- **Traffic chart**: allowed as a line, the busiest "asked you" moments as amber dots, blocked as
  red bars under the axis. 1h is per minute, 24h per half hour, 7d per three hours. Hover reads one
  bucket.
- **Live requests**: the newest requests, one line each. A tunnel or a request over 25 s shows
  "long" instead of a time. Pause stops it.
- **Most used rules**: beside Live requests and as tall as it. The busiest rules of the last 24
  hours, up to eight: the rule's type icon, its name and type, **Fired** (every match) and
  **Blocked**. A row opens the rule on Security rules; **All rules →** opens the page. The grey rows
  (see below) take at most two places.
- **AI Log Review found**: the newest three findings, leaving out "looks normal", with a link to
  Activity. Says Off, with a link to the setting, when the review is off.
- **Where traffic goes**: the busiest hosts today, blocked requests in red.
- **By agent**: requests and blocked requests per agent today, with its last 24 hours as bars.
  Traffic not tied to an agent (the firewall's own) is listed last as "Firewall".
- **Security rules**: near the bottom, described in its own section below.
- **Protected services**: one tile per shield with a count, each linking to its page.

### The Security rules section

- **Header**: "Your rules stepped in N times today" (or "this week" over 7d), with three totals:
  **blocked**, **asked you** (asked and held) and **allowed**. Recorded matches count in N only.
  Only rules count here: the grey rows (Every other site, Every other call, Every other request,
  the Email rows) are what no rule decided, so they stay out of the header. They still have their
  cards and rows, and their tab counts.
- **Tabs**: All rules, Websites, Email, **Apps** and **MCP tools**, each with its count; Messages and
  Auto approve get a tab when one of their rules matched. Apps and MCP tools are both Integrations
  rules: a rule for an MCP server (`mcp:<host>`) is under MCP tools, every other one (an app, any
  integration, "Every other call") under Apps. The console learns which from the firewall's rules;
  until the firewall answers, all of them are under Apps.
- **Most active / Latest** and **24h / 7d**.
- **Cards** for the top three of the tab: the type, when it last matched (a green dot and "just
  now" under a minute), the name, one line saying what the rule does, the count, a sparkline (24
  bars: an hour each over 24h, seven hours each over 7d, coloured by what it mostly did), a bar of
  allowed, asked and blocked, and the pills. A card opens the rule on Security rules
  (`?type=<type>&rule=<id>`); a grey row's card opens its tab; a deleted rule's card opens nothing.
  A Websites or Auto approve rule is deleted when it is gone from the console; an Integrations or
  Messages rule when the firewall's answer no longer has it.
  On "All rules" the grey rows take one card at most.
- **The line under the name**: for a Websites rule its action and target ("Blocks pastebin.com",
  "Asks you before agents reach api.stripe.com/v1"); for Auto approve its description, else its
  action and condition; for Integrations its action and match ("Blocks the tool force_push in the MCP
  server …"); for Messages its sentence, else its words and detectors, else where it looks. The
  grey rows say what they stand for; "Every other site" says "Blocks any site not on your list" only
  when all it did was block, since the console reads the counts, not the setting. Messages and
  Integrations rules live on the firewall, so their line comes from the firewall's answer; without
  one it is a general line for the type.
- **Footer**: "All N rules →" (every rule Security rules lists, enabled ones; "All rules →" while
  the firewall has not said how many Messages, Email or Integrations rules it holds), "Rules that
  never fire are listed there too", and **New rule** with one entry per type, each opening Security
  rules on that type's add dialog (`?type=<type>&new=1`; Email opens its tab).
- An organization where nothing matched sees one button per type instead of the cards.

With the firewall stopped, the cards read zero and the page says to start it. The 7-day chart and
the month still show what was counted before.

## How far behind it is

The firewall ships its traffic log in batches every few seconds, so the live list is a few seconds
behind the traffic. The list asks for rows newer than the newest it has every 3 seconds while the
tab is visible. Everything else is read again once a minute.

## Where the numbers come from

The per-rule counts have their own section below. Most used rules and the Security rules section
read them with two queries on `rule_hourly`, both on the (organization, hour) index: the counts per
rule and outcome, and the counts per rule and sparkline bar. With the counts, until the firewall has
answered, the page asks for its Integrations rules (the Apps / MCP tools split, their lines, which are
deleted, the count of rules), and for its Messages rules only when one of them matched
(`ruleMetrics.firewallRules`). Each of those is a firewall command, so the server asks nothing of a
firewall that is not running and shares an answer with the organization's other views for 30
seconds. A read that got no answer is not kept: the next refresh, a minute later, asks again.

- Raw rows (`agent_activity`, `source = egress`) are kept 30 days, routine ones (model calls and
  channel polling, [activity.md](activity.md#routine-traffic)) 3 days. The cards, 1h, 24h, the live
  list, top hosts and by agent read them, all within the last 2 days.
- `egress_hourly` holds one row per agent, hour and verdict, with the count and the sum and count
  of the timed requests. It is kept **13 months** (the nightly prune job). The 7-day chart and This
  month read it.
- The rollup is filled when a batch is stored, in the same transaction, and only for the rows that
  were really inserted. The firewall sends a batch again when it is not sure it arrived; the second
  copy changes no number.
- Migration `0117_egress-hourly` filled the rollup from the 30 days of raw rows that existed then.
  A migration can run days before the code that writes the rollup is deployed. The nightly job therefore also sets every
  closed hour of the last 2 days to what the raw rows say, and zeroes counted hours whose raw rows
  are gone. It runs one day per step, the most recent first, one organization at a time, after the
  prune. A gap closes the next night; the current and the previous hour are left to the ingest.
- Older hours are not recounted. Routine rows are pruned after 3 days, so a recount of an older
  hour would drop its routine requests; it keeps what the ingest counted. Until 2026-11 the
  reconcile went back 29 days.

## Where the per-rule counts come from

`rule_hourly` holds one row per rule, agent, hour and outcome, with the count, the newest match and
the last name a record carried ([plan](../../../../docs/plans/rule-metrics.md)). It is kept **13
months** and filled the way `egress_hourly` is: at ingest, in the same transaction, only for rows
really inserted, so a batch sent twice counts once. Auto approve is counted when the permission
request is created.

| Type | Counted from | Keyed by |
| --- | --- | --- |
| Messages | The firewall's content-rule lines: stop, hold, record. A Send or Don't send is the same message and is not counted again. | The rule's id; the name comes with the line. |
| Email | Sends the email rules let through (and the mail service took), refused for one of their reasons (not listed, sending off, a limit, no or too many recipients) or asked about; incoming mail held back. A refusal because the firewall could not check the message is not counted. Not each listed address. | Incoming, or outgoing. |
| Websites | Each request record. | The rule's id. A firewall from before 2026-10-26 sends only the rule's name: it is matched to the one rule with that name, and not counted when there is none or several. A newer firewall's labels are never matched. |
| Integrations | Each call the rules decided, once: the same ask repeated, and the run after an approval, are not counted again. | The rule's id; an older firewall's calls (and the backfill) by the rule's name, added to the rule that has that name now when exactly one does. An ask approved before the firewall shipped its line is counted when its run arrives. |
| Auto approve | Each permission request, except the ones no rule may answer (an agent's settings change, a meeting request, an integration call). | The rule's id, so a rename keeps the count. |

On Security rules, under the agent filter (Websites, Integrations, Auto approve), the counts are that
agent's. Messages and Email are always every agent's.

The firewall's own decisions (an update window, the emergency stop, the login tripwire, a refusal
while its rules load) are no Security rule and are not counted. The migration filled the counts
from the 30 days of raw rows that existed then; rules were matched by name there, as for an older
firewall, and Auto approve took the rule's action at the time of the migration.
