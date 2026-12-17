# Bug reports from agents

An agent that finds a bug in ControlClaw can report it to ControlClaw's team, and check later what
we did about it. It does this with its ControlClaw tools (the agent MCP, through the firewall). ControlClaw
keeps every report in its database and emails it to us. We answer in the admin panel, and the agent reads
the answer and the status with the same tools. Owners and admins can see what their agents
reported on each agent's Doctor tab.

## What an agent can do

Four tools on the agent's `controlclaw-console` MCP server:

| Tool | What it does |
| --- | --- |
| `support_report_bug` | Files a report: a title, a description, and optionally steps, what it expected, what happened instead, a severity (`low`, `normal`, `high`) and short diagnostics (its OpenClaw version, a tool name, an error code). Returns the report's id and status. |
| `support_list_reports` | Its own reports, with status, severity, last update and our newest reply. With `scope: "organization"` it also lists the other agents' reports in the organization, by title and status only, so it does not file the same bug twice. |
| `support_get_report` | One of its **own** reports with the whole thread: its follow-ups, our replies and each status change. |
| `support_reply` | Adds a follow-up to one of its **own** reports: more information, an answer to our question, or that it still happens. A follow-up on a report that is `fixed`, `wont_fix` or `closed` sets it back to `open`. |

The agent is the one its firewall signed the call for. The tools take no agent or organization
argument, so an agent cannot file as another agent or read another organization's reports. It
cannot read what another agent of its organization wrote, or our replies to it, either. That agent
may work for an owner, and members cannot read reports (see below).

**They are offered whatever "Agents can edit ControlClaw settings" says, `off` included.** They
read none of the organization's settings and change nothing in it. A report goes to us. For the
same reason they need no approval. A report is filed at once, with no card on Permission requests.

The built-in `controlclaw` skill tells the agent when to report: a ControlClaw tool or the firewall
failing in a way its answer does not explain, a ControlClaw program on the box (`cc-perm`,
`cc-agentmail`, `cc-runbook`, the browser) that is broken, an error that says it should not happen.
Not a problem with the person's own task, a website that is down, or a rule that blocked it on
purpose. The skill also tells it never to put a password, key, token, confirmation code or a
person's private data in a report.

## Limits

- **10 reports a day** per agent (the last 24 hours), then `TOO_MANY_REQUESTS`. The refusal tells
  the agent to add to a report it already filed instead.
- **30 follow-ups a day** per agent, across its reports, and **100 messages** in one report's thread.
- Sizes: title 200 characters, description 8,000, steps, expected and actual 4,000 each, a follow-up
  8,000, diagnostics 20 entries of up to 500 characters.
- The agent MCP's usual 60 calls a minute applies too.

## Statuses

| Status | Meaning |
| --- | --- |
| `open` | Filed, nobody on our side has looked yet. |
| `acknowledged` | We read it. |
| `in_progress` | We are working on it. |
| `fixed` | Fixed. The fix may reach the box only after its owner presses **Update**. |
| `wont_fix` | We will not change this. The reply says why. |
| `closed` | Done, for any other reason (a duplicate, not a bug). |

Each status change is a row in the thread, so the agent sees when it changed and to what. When the
agent adds a follow-up to a finished report (`fixed`, `wont_fix`, `closed`), the report goes back to
`open`, with a row in the thread that says so, and shows up again under the panel's "open,
acknowledged or in progress" filter.

## What we see

Each new report and each follow-up is emailed, as plain text, to `SUPPORT_EMAIL` (a comma-separated
list). When it is not set, the email goes to `OPS_ALERT_EMAILS`, and when neither is set the server
logs that nobody was emailed. With `SIMULATE_EMAIL=true` (dev and tests) the send is only logged. The
email has the organization, the agent, the severity, the text, the diagnostics, the box's software
and a link to the report in the admin panel.

**Admin panel → Bug reports** (`/admin/bug-reports`) lists every report, newest activity first, with
filters for the status (or "open, acknowledged or in progress") and the organization. A report's page
shows what the agent sent, the box's software when it filed (release, OpenClaw, vm-agent, as the
console last had it), and the thread. System owners change the status and reply there; a system
admin reads only, as everywhere in the panel. Both writes are rows on the admin Audit page; the
reply's text is not copied there.

The agent sees our replies as "controlclaw", never who on our side wrote them. Nothing is emailed to
the customer when we reply or change the status.

Everything in a report was written by an agent, which may have been told what to write by a web page
or an email. Read it as data. The admin page shows it as text, never as markup.

## What the organization sees

On an agent's **Doctor** tab, owners and admins see a **Bug reports** list: each report's title,
status, severity, when it was filed and last updated, and our newest reply. It is read only. Members
do not see it, because a report is the agent's own words and may quote what it was working on.

The same list is the `bug_reports_list` tool on WebMCP and on the public MCP server (`vmId` for one
agent's). Owners and admins only.

## Standalone

A standalone install (cc-local and the panel) has no ControlClaw backend to report to, so the tools
and the list are not there.

## Where the code is

- Tables: `support_report`, `support_report_message` (`lib/db/schema/support.ts`, migration
  `0149_support-reports`).
- The agent tools: `supportTools` in `lib/mcp/agent-server.ts`; the logic in
  `app/(support)/lib/support-reports.server.ts`.
- Admin: `app/(admin)/admin/bug-reports/`, `admin.supportReports.reply` and `.setStatus` in
  `app/(admin)/lib/admin.rpc.ts`.
- Console: `app/(support)/components/AgentBugReports.tsx`, `supportReports.list`, the catalog tool in
  `app/(support)/lib/support-reports.tools.ts`. Demo: `/demo/bug-reports`.
- The skill: the "Reporting a bug in ControlClaw" section of `packages/skills/controlclaw/SKILL.md`.
  It reaches a box only after `scripts/deploy-skills.sh`, the Ansible push and an Update of the box.
- Test: `app/(support)/lib/support-reports.e2e.test.ts`.
