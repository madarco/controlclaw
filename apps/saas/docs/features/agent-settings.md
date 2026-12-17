# Agent settings

Every agent has one page: `/dashboard/agents/<id>`, reached from the **Settings** button on its
card. It is where you look at an agent, change how it works, and shut it down. The agent card in
the console is now only an at-a-glance summary plus **Open**.

This page replaced `/vms`, the raw virtual-machine table that used to hold the only Delete button.
`/vms` is gone.

## What the page shows

**Header.** The agent's name, then on one line its status pill, its hostname
(`<handle>.vm.controlclaw.com`, linked) and, when there are any, a badge with the pending approvals
for this agent that links to the queue. A box created without the ControlClaw firewall is marked
**Unsecured box**, a dev-secured pair **Dev build**. While an update runs, or after one failed, a
line under the header says so on every tab. The emergency-stop notice, when the kill switch is on,
sits above everything else.

**Actions in the header.** **Watch** opens the agent's screen in a tab of its own on the box (the
`/__cc/open` flow; nothing frames it, see [`agent-browser.md`](agent-browser.md)). **Meeting**
opens Meeting controls, the agent's own Meetings page. **Files** opens the file browser. **Chat**
is the same one-shot login as the card: ControlClaw mints a link that the box exchanges for a
session, so the OpenClaw gateway token never reaches ControlClaw (see
[`agent-access.md`](agent-access.md)). On a phone the outline buttons show only their icons.

**The ⋯ menu.** Restart OpenClaw, Stop or Start OpenClaw, Hard reboot, then Logs, Call history
(when the organization's phone number is on this agent), Doctor and Backups, and Power off at the
end while the server runs.

**Tabs.** Home, Model, Channels, Doctor, Meetings, Skills, Template (when the agent has a template,
or an owner can apply one; a red dot when a step failed), Tailscale + SSH, Mac app, Files, Support
access, Danger zone. The tab is in the address (`#meetings`); `#disk` and `#software` open Home,
`#shell-access` opens Support access.

**Machine** (on Home). A row for OpenClaw itself: what the box last reported, or, while the box is
still installing, which setup step it is on, with Start or Stop and Restart. Start, Stop and Restart
act on the OpenClaw process *inside* a running box, not on the box itself, and are off while the VM
is not running. **Add storage** and **Change size** sit in the section's header. Under the row:
where it runs, its system, architecture and size, uptime, created date, address, handle and backups,
then the encrypted disk.

**Where the machine facts come from.** Nothing is asked of the box; the console reads what it already
holds (`app/(vm)/lib/machine-info.ts`). A fact it does not know has no line.

| Line | Hetzner | Docker | A machine you run |
| --- | --- | --- | --- |
| Runs on | "Hetzner cx33, Helsinki": the server type and location on the agent's row (the region, EU or US, for a box from before locations were recorded) | "Docker on build-1 (Ubuntu 24.04.1 LTS)": the Docker server's name and what `docker info` called its system at the last check. Docker Desktop says only "Docker Desktop", not which system it runs on | "A machine you run" |
| System | Ubuntu 24.04, one constant (`BOX_OS`): every box image is built from it (`scripts/box-image/Dockerfile`, the Hetzner base image) | The same | Not known |
| Architecture | From the server type: `cax` is arm64, the rest x86_64 | The Docker server's architecture at its last check (a box always takes its server's) | Not known |
| Size | The size's name, the type's vCPUs, the memory, and the disk once measured | The container's limits: memory, and the CPUs the console set from it, capped at the server's CPUs | Not known |

The same facts are `machine` in the `agents_get` tool and in the agents' `agent_settings` tool. To an
agent, a box in Docker runs on "Docker": the Docker server's name and system are left out, because
that server is root for every agent on it. A Docker box's CPUs are the `--cpus` recorded at create or
at its last memory change; an agent created before that was recorded shows the same rule worked out
again from its memory and the server's last check.

**Hard reboot.** In the ⋯ menu, and the arrow next to Restart in Machine. It reboots the whole
server at Hetzner, like pressing its power button. Use it when the box is stuck and Restart cannot
reach it: for example, the agent lost its internet connection and Restart timed out. Chats stop for
a minute or two, and nothing on the box is deleted. It asks you to confirm, but needs no
confirmation code. While the server comes back, the OpenClaw row says it is restarting. Owners and
admins only, and it shows in Activity as "Hard rebooted". It is not offered while the agent is being
set up, resized or deleted, or while its server is powered off.

**Model.** The same panel as `/dashboard/agents/<id>/model`: which of the organization's providers
this agent answers with, and which model. Providers themselves are set up once for the whole
organization under Settings → Model providers. See [`llm-providers.md`](llm-providers.md).

**Channels.** The same panel as `/dashboard/agents/<id>/channels`: Telegram, WhatsApp and Slack.
**Add channel** puts one of the organization's spare channels on this agent or sets up a new one;
**Who can talk to it** lists the people waiting to be approved. See [`channels.md`](channels.md).

**Doctor.** The health rows on top, then **Repair with**: the coding agent, what pays for it, the
model and **Start a repair** on one line. See [`agent-doctor.md`](agent-doctor.md).

**Template.** Which template the agent was set up from and how applying it went, and for owners and
admins the way to apply one. See [`agent-templates.md`](agent-templates.md).

**Meetings.** The meeting settings, grouped: one on/off card, then Voice, What people in the call
can ask, Joining and After the meeting, with the voice and joining automatically in dialogs and a
save bar that says when the change needs a confirmation code. **Meeting controls** is at the top, which opens the agent's own page where calls are joined
and notes read. The tab is `#meetings`; `/dashboard/agents/<id>/meetings` redirects to it. Its code
and data load only when the tab is opened (see below). See [`meetings.md`](meetings.md).

**Software.** Which version this agent and the organization's firewall are running — see below.

**Shell access.** How you let ControlClaw support open a shell on this box when something needs
fixing on the machine, for a window you choose and confirm with a code. There is no operator key on
any box otherwise. See [`shell-access.md`](shell-access.md).

**Danger zone.** Stop OpenClaw, and Destroy.

## Which version is my agent running

The **Software** section answers one question: is the fix I read about actually on this box?

Three lines for the agent:

- **Agent software** — the version of ControlClaw's box software the agent installed, such as
  "1.4.0", with the version of the agent daemon underneath it. This is what an update changes.
  Hover it for the build it came from. A box older than numbered releases shows "before 1.0.0"
  or the date of its build ("19 Sep build"); see
  [agent-updates.md](agent-updates.md#versions-and-what-changed).
- **OpenClaw** — the version of OpenClaw itself on the box. It moves when you update, because an
  update also picks up the current release of OpenClaw.
- **Installed on** — when the box last installed that version. On a box nobody has updated, this
  is the day it was created.

Next to it, the same for your organization's **firewall**, because everything the agent does on the
internet goes through that box, and the two are updated separately — they can be weeks apart.
**Open Firewall page** goes to where you update it. The firewall has no OpenClaw line: it does not
run one.

Everyone who can open this page can read these. There is nothing to press here — **Update** is what
changes them, and its rules are unchanged (see [agent-updates.md](agent-updates.md)).

**"Not reported."** A box created before we started tracking versions never tells us what it is
running, so the section says so and suggests updating it. One update is enough: from then on the
box reports on every start, and while its page is open it keeps the line current — so you can watch
an update land.

The box is the one saying all this, so treat it as the box's word rather than proof. That is the
honest reading of any version a machine reports about itself, and it is why nothing in ControlClaw
decides anything from these values.

## Destroying an agent

Destroy deletes the Hetzner server and everything on it: the OpenClaw gateway token, every channel
token, and any credential added on the box. It cannot be undone, so the dialog asks you to type the
agent's name before the button turns on.

When it is your **last** agent the dialog says so, because deleting the last agent also tears down
the organization's firewall box — that box exists only to serve agents. Your egress rules are kept
in the database, and the next agent you create gets a fresh firewall.

The firewall is the only place your keys and accounts are kept, so unless you tick **Keep my
firewall running** they go with it:

- model provider keys and ChatGPT or Claude sign-ins, including the key behind the firewall's AI
  review;
- the web search key;
- channel bot tokens (Telegram, Slack, WhatsApp) and who was approved to talk to each;
- app connections, the Google account and Google Drive;
- the residential exit's password;
- the secrets inbound webhooks are checked with.

The console marks each of them as not set up, so its page offers **Add** again, and the Overview
lists them once, each linked to where it is added back: "Your previous firewall was deleted on
6 Nov, with the keys and accounts stored on it. Add these again: …". The date is when the console
recorded the list (`firewall_forgotten.created_at`). The list shrinks as you add things back, and
**Got it** hides it.

The standing permission for automatic updates is kept on the firewall too. When the console has
automatic updates on, it asks the new firewall for that permission again at its first report; see
[Automatic updates](auto-updates.md#a-new-firewall).

The included AI tokens are the exception: the new firewall gets a new key on its first report,
with nothing to press, and the new agent answers on them from the start. What they had already
spent this month carries over.

Destroying an agent also re-syncs billing down to the new agent count.

## Where things live

| Path | Role |
| --- | --- |
| `app/(dashboard)/dashboard/agents/[id]/page.tsx` | The route |
| `app/(agents)/components/AgentSettingsPage.tsx` | Server page: loads every view from the database in one round |
| `app/(agents)/components/AgentSettingsPanel.tsx` | The page itself, the controls and the dialogs |
| `app/(agents)/lib/agent-settings.server.ts` | `runGetAgentSettings` — header facts, org-scoped |
| `app/(agents)/lib/agent-settings.schema.ts` | The view type and the label helpers |
| `app/(vm)/lib/software.schema.ts` | What a box reports, validated and formatted |
| `app/(vm)/lib/software.server.ts` | Storing it (only when it changed) + `getVmSoftware` |
| `app/(vm)/components/SoftwareRows.tsx` | The block, shared with the Firewall page |

The Model and Channels sections **embed** `AgentModelPanel` and `ChannelsPanel` rather than copying
them, so those two features have exactly one implementation and their own pages stay in step.

The page calls no RPCs of its own: `vm.getVm`, `vm.getVmStatus`, `vm.startVm`, `vm.stopVm`,
`vm.restartVm`, `vm.openAgent` and `vm.deleteVm` already existed.

## Why the page opens at once

Seven loaders run before the page is drawn. Four of them — Channels, Model, Software's update
check and Tailscale — used to ask the agent box itself, over the internet, and that is a read that
can take a while: 12s for the channel and model reads, 15s for the update and tailnet ones, and a
box that is asleep or mid-update waits out the whole timeout rather than answering. The page was
worth whatever the slowest of them cost, which on a quiet box was fifteen seconds of blank screen.

So the page asks the database only, and passes `readBox: false` to those four. Each panel already
re-reads its own section moments after it mounts, so the box still gets asked — just not in front
of the page. Until the answer arrives the section says `deferred` (`BoxRead` in
`app/(vm)/lib/box-read.ts`); if the box never answers it says so in a sentence with a **Try
again**, rather than spinning for good. The Channels and Model pages do the same on their own.

The Meetings tab goes further: its component is a `next/dynamic` import and its settings are read
with `meetings.get` only when the tab is first opened, with a skeleton of the same height until
then and **Try again** if the read fails. A page load that never opens the tab never reads them.

What this costs: the live half of those sections appears about a second after the rest instead of
with it. What it buys: the page, its tabs, its controls and everything the database knows are
there immediately, and an unreachable agent is a line inside one card instead of a page that will
not open.

## Gotchas

- **Two state machines.** The pill is the Hetzner server lifecycle (Provisioning → Booting → Live
  → Paused). "OpenClaw running/stopped" underneath is the process inside it. A Live box with
  OpenClaw stopped is normal and is what Start fixes.
- **The controls need a running VM.** While a box is provisioning, the buttons are off and the line
  tracks the Ansible step instead.
- **A new box lies for about a minute.** It reports `running` as soon as its agent calls `/ready`,
  which is before OpenClaw finishes installing. The page keeps re-probing, so "OpenClaw stopped"
  right after creation usually fixes itself.
- **Live reads need the firewall.** Model and Channels changes travel through the organization's
  proxy box. When it is not reporting, both sections say so and keep their buttons off; locally,
  run `npx tsx -r ./scripts/server-only-shim.cjs scripts/dev-fake-mitm-box.ts`.

## Testing it

```bash
npx tsx "app/(agents)/lib/agent-settings.test.ts"                       # label helpers
npx tsx "app/(vm)/lib/software.test.ts"                                 # version parsing + labels
npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/software.e2e.test.ts"
set -a; source .env; set +a                                            # from apps/saas
npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/agent-settings.e2e.test.ts"
pnpm test:e2e -- agent-settings
```

`/demo/agent-settings` renders a live agent, one still provisioning (unsecured, with approvals
waiting), one whose setup failed, one that reports no version at all and one running older software
than its firewall — all without a backend, including the Destroy dialog.
