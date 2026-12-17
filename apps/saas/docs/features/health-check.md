# Health check

The top of an agent's **Doctor** tab shows what works and what doesn't, one line each, in green,
amber or red. Each problem line has a fix next to it. **Check** runs longer tests one by one in a
dialog. The existing Doctor chat sits below.

The console overview shows a red line when the firewall is down or an agent is unreachable. It
links to that agent's Doctor tab. Under it, the overview lists the other problems the console finds
by itself (a refused model key, no credit, a channel or sign-in that stopped working, a full disk),
which are also emailed to owners and admins at most once a day: [problems.md](problems.md). Nothing
is shown when everything works.

The plan is in [`docs/plans/health-check.md`](../../../../docs/plans/health-check.md).

## The quick status

It loads with the tab and refreshes every 20 seconds while the tab is open. It uses what the
console already knows plus one short read of the agent (4 s at most). Lines:

| Line | Comes from | Problem lines and their fixes |
| --- | --- | --- |
| Firewall | The firewall's last check-in (it checks in every ~5 s) | Not reporting for 30 s: amber. Silent 90 s: down, with Open Firewall (which has power on, reboot and rebuild). Proxy stopped while the server is up: Restart firewall, Firewall logs. |
| Agent | The agent's server state, a direct read of the agent, and when the firewall last reached it | Server off: Turn on. Unreachable: Open Doctor (only when the firewall is up), Contact support. Management service down: Doctor. ControlClaw cannot reach it but the firewall can: amber, usually a certificate or DNS problem on our side. |
| OpenClaw | The agent's own state (running, starting, restarting, crashing, stopped, failed) | Stopped: Start agent, logs. Crashing: logs, Doctor, Update. Failed: Restart agent. Running but not answering, or one tool call running for more than 15 minutes: Restart agent, logs. |
| Disk, memory, clock | Only shown when something is off | Disk over 85% (red over 95%), memory over 90%, clock 3 s or more off or not synced: Doctor. A full disk is named ("The server's disk" or "The agent's own storage", see the meters below) and also offers Contact support, because a resize does not add disk space. When it is the agent's own storage, it offers **Add storage** first. |
| Web access | Only shown when it fails | The agent cannot reach the firewall's proxy, or its DNS (which the firewall answers) fails: Restart firewall, Firewall logs (Open Firewall instead when the firewall is down). New connections from the agent do not go out although the firewall answers ("web access is stuck"): Update, Doctor. |
| Firewall and agent | Only shown when something other than the network is in the way | "The firewall is too old for this agent": the agent only accepts calls from an updated firewall, and its firewall was put back on older software, so settings, updates and shell access cannot reach it: Open Firewall, and update it. "This agent's address changed": the firewall first knew the agent at one address and ControlClaw now gives another: Contact support if you did not expect it. See [`docs/ops/t-fwtokens-firewall-token-binding.md`](../../../../docs/ops/t-fwtokens-firewall-token-binding.md). |
| Emergency stop | Only shown while it is on | Released with **Emergency stop** at the top of the page, with its code. |
| Update | Whether an update is running, failed or available | Failed or available: Update (opens the agent's Software section, which asks for the code). |
| Included AI | Only for agents that use the included tokens | Used up for the month, or paused on our side: Open Model. |
| Problems | Only when the problems list has one for this agent | A model provider refusing the key, no credit or rate limits, a channel not connected, a scheduled job failing: the problem's own fix (Open Model, Open Channels, Open logs). See [problems.md](problems.md). |

## Check

The dialog runs ten steps, each a separate request, so the list fills in as answers come back. A
step that depends on one that failed is skipped and says which one.

1. **Firewall is reporting in.**
2. **Firewall reaches the agent.** The console queues a `health.probe` command. On its next
   check-in the firewall reads the agent over the private route its pushes use, and reports back.
   This takes about 5–10 seconds. If the agent answers and refuses the firewall's token, the step
   fails and says why: the agent's clock is behind (this clears when its time syncs), the firewall runs older software than the agent
   accepts, or the firewall's clock was set back. An agent too old to have this read still passes,
   with "Update the agent to see more".
3. **Agent's management service answers.** The console reads the agent directly.
4. **OpenClaw is running**, and its gateway answers. It also fails when OpenClaw runs but has
   stopped answering, and warns when a tool call has been running for more than 15 minutes.
5. **Patches and add-ons match this OpenClaw version.** See below.
6. **The model answers.** OpenClaw asks the primary model's provider for an 8-token reply
   (`models.probe`). The reply text is not kept. The result is ok, or one of: sign-in refused,
   billing, rate limit, timeout, model refused, no model. "Model refused" is amber, not red:
   OpenClaw reports it too when the test produced no visible text, which a reasoning model can do
   within 8 tokens while working fine. This costs a few tokens on the
   organization's own provider. The provider gets 30 seconds. A ChatGPT sign-in (Codex) gets 55,
   because its runtime starts a helper and reads the account before its first request; if it
   still runs out of time, the step is amber ("slow to answer the test"), not red. Sign-in and
   billing refusals are red either way.
7. **Channels are connected:** Telegram, WhatsApp, Slack and the email inbox.
8. **Disk, memory and clock.** The clock is compared with ControlClaw's, allowing for the round
   trip.
9. **Software is up to date**, including a failed or running update.
10. **DNS and web access through the firewall.**

### Patches and add-ons

ControlClaw changes a few things inside OpenClaw. Several of those changes are pinned to the exact
OpenClaw release they were reviewed for. When an update moves OpenClaw past that release, the
affected feature stops working with a generic error (in production, an update to OpenClaw 2026.9.9
broke Meet joins this way). This step names the feature. The agent checks:

| Item | Feature | What "not ok" means |
| --- | --- | --- |
| Meeting runtime fixes (`meeting-runtime-patch.py`, three OpenClaw files and two Google Meet plugin files) | Meetings | `mismatch`: OpenClaw or Meet is a build the fixes were not reviewed for. `unpatched`: the fixes are not applied (Update applies them again). `missing`: the Meet plugin is not installed. |
| Google Meet plugin version | Meetings | Not the version the fixes were reviewed for. |
| voice-call plugin and its fixes | Phone calls | Not the pinned version, fixes not applied, or a file missing. Shown only when a number is assigned. |
| Realtime consult runtime (`gateway-work-admission`) | Live phone calls | This OpenClaw's runtime is not the reviewed one; calls fall back to classic voice. |
| `cc-meeting-voice` add-on | Meeting and phone voice | Missing, or it no longer registers the phone voice. |
| `cc-wake` local listener | Wake words | Not installed; names are heard only through the transcript. |
| Meeting guard | Meetings | Missing; meetings could use the everyday browser. |
| Patchright alias | Browser stealth | OpenClaw wants a different Playwright, so the alias was skipped. |
| AgentMail CLI | Email | The vendored binary for this machine is missing. |
| Model provider block | Answers at all | The agent's model is on ControlClaw's provider but its block is missing. |
| Newer OpenClaw patch | Nothing yet (a warning) | "A newer OpenClaw patch is waiting for review": npm has a newer patch of the pinned month, and the agent's Meet fixes do not know its code, so the Update did not install it. The agent stays on the version it has. A later release that knows the patch installs it ([`docs/ops/t-openclaw-autopatch.md`](../../../../docs/ops/t-openclaw-autopatch.md)). |

The agent sends names, versions and a verdict for each item, never file contents. The meeting check
runs `meeting-runtime-patch.py --check` as the agent's own user; that mode writes nothing. On a box
whose Ansible copy of the script predates `--check`, the meeting items read "unknown" and the step
does not complete them. When the console knows a newer release exists, the step offers Update;
otherwise Contact support.

Members can run Check and read the results. Owners and admins also get the fix buttons. Every fix
is an action the console already has, with the same rules: restarts need no code, Update and
releasing the emergency stop do.

A ControlClaw system owner can run the same Check from the admin panel, without the model step and
without the fix buttons. See [admin-panel.md](admin-panel.md#run-health-check).

## CPU, memory and disk on the Home tab

The Home tab of an agent's page shows three meters: **CPU**, **Memory** and **Disk**. Each has a
percentage, a bar and one detail: the number of vCPUs, "3.1 of 8 GB", "12 GB free of 80 GB". They
are read from the agent when the tab opens and every 20 seconds after that, while the page is
visible and the Home tab is open. Nothing is stored and there is no history. Every member of the
organization sees them.

Above the meters, the stat cards and the Last 12 hours timeline: [agent-stats.md](agent-stats.md).

- **CPU** is the share of the last 10 seconds in which the agent's processors were not idle, all
  cores together. Waiting on disk counts as idle. It is not the load average: it cannot pass 100%.
  It has no warning colour, because a busy agent at 100% for a moment is normal.
- **Memory** is what is in use out of the agent's memory, leaving out what Linux uses as file cache
  and gives back when asked. It matches the total less the `available` column of `free -m`. Amber
  from 90%.
- **Disk** is the fuller of the agent's two volumes, and the detail says which one it is:
  - **Server's disk**: the system disk (`/`).
  - **Agent's own storage**: where OpenClaw keeps its files, memory and workspace. On an agent with
    an encrypted disk this is the encrypted container. It is created at 20 GiB (shown as 21 GB)
    whatever the size of the server, so it can be full while the server's disk has room. An owner
    or admin can make it larger with **Add storage**, under the meter.

  The percentage is counted as `df` counts it. Amber from 85%, red from 95%. These are the
  thresholds the Doctor tab warns at, and the Doctor tab's disk line reads the same number and
  names the same volume.

  **Add storage** makes the agent's own storage larger, within what the server's disk can spare
  ([how it works](disk-encryption.md#making-an-agents-storage-larger)). It is shown to owners and
  admins on an agent with an encrypted disk, whichever volume the meter is showing. The server's
  disk cannot be made larger from the console: resizing an agent changes memory and CPU only. The
  Doctor line says so and offers Doctor (to find what takes the space) and Contact support. For the
  agent's own storage it offers Add storage, and says to delete files on the Files tab.

Sizes are in decimal units (1 GB is 1,000,000,000 bytes), which is how the plans name them.

What the meters show when there are no numbers:

| State | Shown |
| --- | --- |
| The agent's server is off | One line saying the meters show while the agent is on. The agent is not asked. |
| The agent did not answer | The last numbers stay up through one read that fails, then one line says the agent did not answer. |
| The agent cannot read its CPU counters | After two missed 10-second windows, CPU shows a dash and "CPU use is not available". |
| Agent software from before the meters | Memory and disk work. CPU shows a dash and "Update this agent to see CPU use". The disk shows free space without its size. |
| Agent software from before the health check | One line asking to update the agent. |
| The agent started less than 10 seconds ago | CPU shows a dash and "Measuring" until the agent has two readings. |

The agent is not trusted with what the page shows. The console keeps a percentage only when it is a
number from 0 to 100, and a size only when it is a plausible byte count; anything else becomes a
dash. Only numbers reach the page.

While the agent gives no numbers (it does not answer, its software is too old, or the request
fails) the page asks less often: after 20, 40 and 60 seconds, then every 2 minutes. One read with
numbers puts it back to every 20 seconds. The card is the same height in every state, so the page
under it does not move.

Every state is on the demo page `/demo/resource-meters`.

The CPU and Memory cards above the meters show the last 24 hours from samples the agent sends once a
minute: [agent-stats.md](agent-stats.md).

## What the console learns

Only states, numbers and fixed reason codes. Nothing that wasn't already visible:

- The agent's `GET /health/summary`: OpenClaw's state, disk and memory percentages and sizes, CPU use
  over the last 10 seconds, load, whether
  the clock is synced, the box's time, and whether DNS and the firewall's proxy answered. No logs,
  process lists or error text.
- One sample a minute from each agent (CPU, memory and disk percentages, which disk, load), stored
  for the CPU and Memory cards ([agent-stats.md](agent-stats.md)).
- `POST /health/model`: ok or a reason code, and the latency.
- `GET /health/patches`: the OpenClaw version, and for each patch or add-on its name, the version
  it was reviewed for, the installed version and a verdict.
- The firewall's `agents_reach` on each check-in: per agent, when it last answered, since when it
  has been failing, and a reason code. It is stored on the firewall's row (`vm.agents_reach`).

## Gotchas

- **The disk an agent reports is the fuller of two.** Until the meters, an agent reported `/`
  only, so a full encrypted container (where OpenClaw keeps its workspace) showed as a disk with
  room, on the Doctor tab too. An agent that has not been updated still reports `/` only, without
  saying which volume it is, and the Doctor line keeps its old wording ("The disk is nearly full").
- **The disk percentage reads lower than before the meters.** It is now counted as `df` counts it,
  without the blocks ext4 keeps back for root: about 3 points lower on an 80 GB disk. An agent that
  sat just over 85% may lose its warning after it is updated.
- **The firewall's copy of the summary has no CPU, disk size or volume.** The Check dialog's
  "Firewall reaches the agent" step keeps only the fields the firewall knows. The meters read the
  agent directly.
- **Agents and firewalls on older software.** An agent from before the health check answers the
  summary with a refusal. The console reads that as "online, update to see more", not as down. A
  firewall from before the health check answers `health.probe` with "unknown command", and the step
  says to update the firewall. Neither sends `agents_reach`, so the overview's "unreachable" line
  never appears for them.
- **"Unreachable" needs three minutes of failed reads.** The firewall reads every agent once a
  minute and reports when the current run of failures began. That clock restarts when the agent's
  row changes (turned on, starting) and when the firewall itself restarts. A report the firewall
  has not refreshed for three minutes counts as no report, so a firewall that went down cannot
  vouch for an agent.
- **The Doctor fix needs the firewall.** When the firewall is down, the agent line offers Open
  Firewall instead.
- **The Doctor fix needs Doctor on the agent.** Doctor runs only on agent software that reports
  `doctor_v1`. On older software every "Open Doctor" becomes Open logs and Update, and the text
  no longer mentions Doctor. With the management service down there is no logs or Update either,
  so only Contact support is left.
- **OpenClaw "unknown" is not "stopped".** When the agent cannot read its own OpenClaw service,
  it says `unknown`, and the check shows it as amber. When the service reads as stopped but
  OpenClaw's gateway answered the agent, it counts as running.
- **Doctor's recovery code route.** It used to probe the agent's `/health` with the firewall's
  token, which that route refuses. So every agent read as "not responding", and a one-agent
  organization could always use the recovery-key route. It now reads `/health/summary` with the
  `health` purpose, and an older agent that refuses it still counts as responding.

## Local development

`scripts/dev-fake-mitm-box.ts` answers `health.probe` as a firewall would for an older agent:
reachable, nothing more. Every state of the card and the dialog is on `/demo/health`.

## What the agent repairs by itself

The agent's management service checks two things every 30 seconds
([`docs/ops/t-browserhang-outbound-connection-limit.md`](../../../../docs/ops/t-browserhang-outbound-connection-limit.md)):

- **OpenClaw answers.** If it was answering and has not answered for two minutes, it is restarted.
  While it is still starting (it has not answered yet since it was started), it is left alone for
  15 minutes: a start with many plugins can take several minutes.
- **New connections leave the agent.** If they do not, while the firewall answers, the part of the
  agent that passes them on is restarted after a minute and a half.

- **OpenClaw is running at all.** If it has been stopped for five minutes and the agent did not
  stop it, it is started. The agent's stops are the console's Stop and the emergency stop, which hold
  until something starts OpenClaw again, and its own short stops (a restore, a meeting), which hold
  for at most an hour. Anything else is an Update that failed after stopping it, or something else on
  the box ([`docs/ops/t-openclaw-autopatch.md`](../../../../docs/ops/t-openclaw-autopatch.md)). Not
  during an Update or a Doctor session, and not on a new agent before its setup has started OpenClaw for the first time.

Each restart or start is a line on Activity ("watchdog"), at most three of each an hour. A Stop from
the console holds until OpenClaw is started again by anything (Start, an Update, a settings change
that restarts it); after that, a stop the agent did not make is undone again. A tool call that runs for a long time is shown on the
Doctor tab and left running: Restart is yours to press.

