# Firewall page

`/dashboard/firewall` is where you see the proxy box that sits in front of your secured agents
and switch its proxy service on and off. It is reachable from the sidebar entry "Firewall", from
the usage card at the bottom of the sidebar, and from the "Manage" link on the Overview page's
firewall notice.

The usage card counts this month's firewall requests. There is no limit on them, so the card has no
bar for them and no warning. When your agents run on the [included AI](included-ai-tokens.md), the
card is titled "Usage" and adds a bar of the included AI tokens used against what the plan includes,
which turns amber at 80%. On your own AI keys it is titled "Firewall usage" and shows only the count.
Billing shows the same two numbers.

## What the page shows

- **Firewall state.** One of: active (your proxy box is running), starting (it is being
  provisioned with your first secured agent), not active (your agents were created without the
  proxy, so nothing is inspected), or no proxy yet (no agents).
- **One status pill next to the heading.** While the box checks in (every few seconds), it says
  what the proxy service is doing: running, stopped or failed. When the box has been quiet for 30
  seconds, it says what Hetzner knows about the server instead: not responding, off, starting,
  missing. The heading and the sentence under it follow the same status, so "Firewall active"
  only shows while the proxy is up and reporting.
- **Secured agents** routed through the proxy.
- **AI Log Review**, on the Settings tab: the switch and settings for the small model that reads
  your agents' traffic afterwards, and who is emailed about its findings
  ([ai-firewall-review.md](ai-firewall-review.md)). Link to it as `/dashboard/firewall#ai-review`.
  The AI Firewall, which checks requests as they happen, is on the Settings tab of Security rules
  (`/dashboard/security?type=settings#ai-firewall`). Owners and admins can change both; members see them read-only.
- **Agents can edit ControlClaw settings**: whether your agents can read their ControlClaw
  settings and ask for changes, through this firewall. See
  [below](#agents-can-edit-controlclaw-settings).
- **What the firewall is doing**: one link line per thing it enforces or holds, including **Email
  rules** (the Email section of Security rules, [email-rules.md](email-rules.md)) and **Team
  chat**, which says whether it is on. Team chat is turned on and off on its own page
  (`/dashboard/team-chat`, [team-chat.md](team-chat.md)), not here.
- **Proxy box details**: name, server status, region and size, private address, when it last
  reported, and when it was created.
- **Software**: which version of the firewall software this box is running and when it installed
  it, so you can tell whether a fix has reached it. Same block as on an agent's page —
  [agent-settings.md](agent-settings.md#which-version-is-my-agent-running) explains the lines. A
  box created before versions were tracked says so; updating it once is enough.

## Agents can edit ControlClaw settings

A folded row under the firewall summary, above Doctor and Support access. Closed, it shows the
current choice, and "needs an update" when the firewall or some agents are not ready for it. Link
to it as `/dashboard/firewall#agent-settings`; the link opens the row. Three choices:

- **Off**: agents cannot read or ask to change ControlClaw settings.
- **Read**: an agent can read its own settings and its peers'. Never keys or secrets.
- **Read and ask**: it can also ask for a change to its own internet access rules.

Agents never change anything themselves. Every change an agent asks for is a card on
[Permission requests](requests.md#settings-changes-an-agent-asked-for) that an owner or admin
approves or denies. Owners and admins change the setting; an agent's own page can only narrow it
for that agent. The line under the choices says whether your firewall or some agents still need
an **Update** before the setting reaches them. How it works: [mcp.md](mcp.md#agents).

## Who gets confirmation codes

Every change that could weaken your firewall — updating it, letting support in, connecting a Google
account, changing the AI keys your agents answer with — is confirmed with a six-digit code. This card
is the list of people your firewall will send one to, with the channel they talk on, the connection,
the agent, and since when. Nobody else ever gets a code.

If the list is empty, **none of those changes can be made at all**, and the card says that first
rather than leaving you to find out one button at a time.

Under it you may see **Allowed by the agent, not confirmed by you**: people your assistant will
already talk to but whom nobody has confirmed. Usually that means somebody handed the assistant a
pairing code in chat and it approved them itself. **Add** puts one of them on the list. That is a
firewall change like any other — a code first if anyone is already on the list, applied at once if
nobody is — and your firewall checks with the agent again before it does it, because a list the
agent keeps is a suggestion and not permission.

**Remove** stops the codes for somebody without stopping them talking to your assistant, which is
the Channels page. Removing the last person puts you back where a new organization starts: the next
change applies with no code. The dialog says so before it asks.

The full story, and what to do if this list is empty, is in
[channels.md](channels.md#who-gets-confirmation-codes).

## While the proxy is being set up

A new or rebuilt proxy server takes a few minutes to install. During that time the page reads
"Firewall starting" with a "Provisioning" pill and names the step the server is on, refreshed
about every 30 seconds, because the server reports its own setup progress to the console. If a
step fails, the page says which one, shows the last lines of the setup log, and offers Rebuild.
If the server stops reporting progress for ten minutes it counts as stalled and Rebuild is
offered too. Once setup finishes the box registers, publishes its certificate and starts
reporting, and the page turns to "Firewall active".

There is no live log tail from the proxy box: the console never connects into it, so what you
get is what the box sends, which is the setup progress above, its failure log, and the
heartbeat once it is up.

## Start, Stop, Restart

The three buttons act on the proxy service on the box, not on the server itself. The box picks
the command up within about five seconds and reports back; the page shows "in progress" until it
does, then a toast with the outcome. Both the request and the result show up in Activity and on
the Overview feed, with who asked.

**Stop takes your secured agents offline.** Their firewall only lets traffic out through the
proxy, so while the proxy is stopped every outbound call fails. Nothing bypasses inspection. The
Stop button asks for confirmation and says so. Start brings them back within seconds.

Restart is the button to reach for when the proxy looks wedged: it is safe, and agents see a
blip of a second or two.

**Hard reboot.** The arrow next to Restart has one item, **Hard reboot**: it reboots the firewall's
server at Hetzner, like pressing its power button. Use it when the box is stuck and Restart does not
help. It is there whenever the firewall has a server, not only when the box has stopped reporting.
Your agents lose internet access for a minute or two; keys, settings and rules stay on the box. It
asks you to confirm, but needs no code. It is not offered while the firewall is updating itself,
because a reboot then would stop the update half way. It shows in Activity as "Hard rebooted the
firewall server".

Update is a different kind of thing and has its own section below.

Only owners and admins get the buttons.

## Repairing it with Doctor

The **Doctor** row, folded between Agents can edit ControlClaw settings and Support access, repairs the firewall itself, with a coding agent that can only use fixed
repair commands (restart a service, free disk space, run the update again). It needs the firewall
software running and its internet connection; when they do not answer, use **Hard reboot**, then
rebuild and restore from your backup. See
[agent-doctor.md](agent-doctor.md#repairing-the-firewall).

## Updating the firewall

The Update button installs newer firewall software on the box you already have, instead of
replacing the box. Replacing it is the expensive option: a new box means a new certificate, and
every agent you already had stops trusting it until you re-create them. Updating in place keeps
the box's identity, its certificate and everything it holds.

**Your agents are offline while it runs.** This is the part to plan around. Everything your agents
do on the internet goes through this box — web requests, DNS, the permission prompts you answer —
and the update restarts all of it, plus installs operating-system security patches. Expect a few
minutes with your agents unable to do anything outside their own machine. It is not a restart.

**Whether you need to.** The Update button sits next to Restart at the top of the page, as it does
on an agent's page. Beside it the page says "Update available: 1.4.0" when there is
something newer (and the button is highlighted), or "Up to date" when there is not. If it could not
check, the reason appears under the buttons instead. It is the
version an update would actually install, not the newest commit: the box only takes changes that have
been public for 24 hours.

How it goes:

1. You press Update. The console asks first and says what it costs — a few minutes, your agents
   offline, the box going quiet. Nothing has happened yet; Cancel leaves the firewall as it was.
2. Your firewall asks one of your agents to send you a 6-digit code on a channel you have connected,
   with a line saying what it confirms. If the message says anything else, do not type the code.
3. You type the code. Only then does the box start installing.
4. The page follows along: **"Updating… started 14:32"** and then *working out which version to
   install* → *fetching what it needs* → *installing*. The box goes quiet part way through — it
   restarts itself mid-run — and the page keeps showing the last thing it heard rather than
   pretending the box is gone. The start time is what tells you how long the quiet has lasted.
5. When it finishes the page says **"Updated to 1.4.0"** and your agents come back on
   their own. If it stopped, the line turns red with the reason and a **Retry**.

**Updating everything at once.** To update your firewall and every agent on one confirmation code,
use the **Updates** button in the console header. The firewall goes first because the agents fetch
their packages through it. See
[agent-updates.md](agent-updates.md#updating-everything-at-once).

**While nobody gets confirmation codes, it starts without one.** A new organization with no channel
connected has nobody to send a code to, so the firewall updates itself at once, as an agent does: this
is first use, and the history says "applied on first use". What it installs is not up to the console:
it is the repository and branch pinned on the firewall's own disk. Once somebody is set to get codes,
every firewall update asks for a code again. A firewall on a release older than 9 November 2026 still
refuses with *"Nobody is set to get confirmation codes"*; connect a channel and approve yourself, then
press Update. After that update it follows the new rule.

A few more things worth knowing:

- **The Update button only appears on a firewall that can do this.** A box created before in-place
  updates existed has nothing pinned to update from; those can only be rebuilt.
- **The pending code does not survive the box restarting.** If an update fails part way, start it
  again once the firewall is reporting; you will get a fresh code.
- **No reboot is offered while an update is running.** The box going quiet normally means
  something is wrong, and the page usually offers to reboot the server. During an update the quiet
  is expected, and rebooting would kill the run half way through, so the offer is withheld until
  the update finishes.
- **ControlClaw never says which software to install.** The box was told at creation which
  repository and branch it may pull from, that is written where nothing on the box can change it,
  and it only takes a version that has been public for at least 24 hours. The console can ask for
  an update; it cannot choose one.

When no agent can deliver the code (every agent that runs an approved channel is down), the update
can be confirmed with the organization's recovery key instead: see
[`recovery-key-confirm.md`](recovery-key-confirm.md).

## When the buttons are disabled

- **The box has not reported in.** The proxy box tells the console what it is doing every few
  seconds. If that stops, the page asks Hetzner what it knows about the server, the status pill
  and heading say so, and the Restart button switches from the proxy service to the server
  itself:
  - **Not responding**: the machine is up at Hetzner but its agent is quiet. It may still be booting. If it
    stays quiet, Restart reboots the server (about a minute; keys and settings survive).
  - **Server off**: Hetzner has it powered off. Restart becomes **Power on**.
  - **Server missing**: Hetzner has no such server any more, so it was deleted outside
    ControlClaw. Restart becomes **Rebuild**: a new server is created for the same proxy record,
    on the same private address, and provisions in a few minutes. Agents you already had keep
    routing through it but will not trust its new certificate, because they pin the old box's
    key on purpose; re-create those agents to restore their HTTPS.
  - **Server starting / stopping** or **unknown**: Hetzner is busy or could not be asked.
    Wait a moment.
  Each of these asks for confirmation and says what it is about to do. The Hetzner check is
  repeated at most every 30 seconds and never happens while the box is reporting.
- **A command is already in progress.** One at a time. If the box never confirms a command, it is
  marked lost after two minutes and you can try again.
- **The firewall is not active.** Nothing to control yet.

## Letting us onto this box

Further down the page, **Shell access** is how you let ControlClaw support open a shell on the
firewall box itself, for a window you choose and confirm with a code. It is worth reading the copy
there before using it: this box holds your channel tokens, your model provider keys and the
certificate your agents trust, so a session on it can read all of them. Full detail in
[shell-access.md](shell-access.md).

## When it cannot read what it holds

Your firewall keeps each feature's secrets in its own encrypted file, sealed with a key that exists
only on that box. If the box comes back with a different key than the one its files were sealed
with — a restore that put back the wrong state, an interrupted migration — it can no longer read
them.

When that happens the page says so, and names which ones: *"This proxy box cannot read what it holds
for channels, llm."* The box keeps running. It serves nothing out of a file it cannot read, so
whatever was set up through it has stopped working rather than gone wrong quietly, and the rest of
the box — the proxy, the confirmation codes, every other feature — carries on.

**Setting the affected thing up again fixes it.** Reconnecting the channel, adding the model key
again, and so on writes that file afresh under the key the box has now; the notice disappears on the
next heartbeat, by itself. If several are listed at once the box is better rebuilt, and it is worth
telling support first — the unreadable files are kept on the box, so the state is not gone, only
unreadable, and there may be something to recover.

One thing this is **not**: an empty page. A firewall that cannot read its channel list does not
report "I have no channels", which would have the console delete them. It says it cannot read the
list, and your channels stay exactly where they are.

## Gotchas

- The firewall box keeps its persistent state (your channel tokens, your model provider keys,
  the record of who is approved) in `/opt/controlclaw/state`. That directory is on the box
  because the base image ControlClaw boots from carries it, not because the firewall's own
  provisioning creates it — so a firewall built from a plain Ubuntu image instead of the base
  image would lose every one of those writes without saying so. The Ansible role creates the
  directory explicitly to remove that dependency.

- The console never reaches into the proxy box. The box polls the console, which is why a command
  takes a few seconds and why a box that stops reporting cannot be controlled until it is back.
- The proxy service is set to restart on its own after a crash, but a Stop from this page stays
  stopped until you press Start (or the box reboots, which re-enables the service).
- The page does not control the OpenClaw agents. Start/stop for those lives on the Agents page.
- While an agent runs an update you confirmed, the firewall lets that agent reach a fixed list of
  package hosts even if your rules block them, and marks those requests *update traffic* in
  Activity. The list and its limits are in [agent-updates.md](agent-updates.md#updates-and-your-egress-rules).
  A firewall only gets this once it has been updated itself.
