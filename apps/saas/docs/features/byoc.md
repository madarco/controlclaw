# Machines you run (BYOC)

An organization can use its own machines instead of the ones ControlClaw creates at Hetzner: a
server at another cloud, a computer in an office, or Docker containers on one host. It adds a
firewall it runs, then agents it runs behind it. The plan is [`docs/plans/byoc.md`](../../../../docs/plans/byoc.md).

An organization runs either machines ControlClaw creates or machines it runs, not both. With a
firewall it runs, the Agents page offers **Add an agent you run** instead of **New agent**.

## Turning it on

One setting, `BYOC_ENABLED` (`lib/byoc.ts`): `true` or `false`. Left unset it is on for a
self-hosted console (`SELF_HOSTED=true`) and off in the cloud. With it off, nobody sees an Add flow,
`POST /api/vm-agent/adopt` answers 404, the adoption MCP tools are on no surface (and the built-in
skill does not name them), and every procedure that starts or changes an adoption is refused. An
organization that adopted while it was on keeps working: its pages, removing the firewall and its
agents' own calls stay open.

Before turning it on in the cloud, the owner creates the live Stripe prices for the adopted lines
(`cc_line_adopted_agent_solo`, `cc_line_adopted_agent_team`, through `infra/stripe`). Without the
price, an agent you run past the plan's included ones is not added: the console says it cannot bill
it yet.

## Adding a firewall you run

1. On the Firewall page of an organization with no firewall, press **Get a code** under **Add a
   firewall you run**. Owners and admins only.
2. The page shows a one-time code and the commands. On the machine:
   - put ControlClaw's command line tool there: `sudo npm i -g controlclaw`. It needs Node.js 22 or
     newer (NodeSource, or your distribution's package if it is new enough). Neither `install.sh` nor
     the firewall's image puts it on the machine;
   - run `sudo controlclaw install --console <console address> --code -` and type the code when it
     asks. It needs sudo: the update unit the console's **Update** uses runs as root. The code is
     never put on the command line, where other users of the machine could read it.
3. The command installs the firewall (in Docker by default), or reuses a firewall already there
   (one installed with `install.sh` too, from CLI 0.15.1), and joins it to the console. It prints the firewall's key fingerprint: eight groups of four
   characters, such as `ab12 cd34 ef56 7890 ab12 cd34 ef56 7890`.
4. The Firewall page now shows **Is this your machine?**, with the same fingerprint, the machine's
   name and the address its request came from. Compare the fingerprint, then press **This is my
   machine**. **Not mine, remove it** throws the machine away instead.

A code works once and for 10 minutes. At most five wait at once. Ten wrong tries a minute from one
address are refused for the rest of the minute.

Until it is confirmed, the firewall gets nothing: no rules but the defaults, no settings, no
channels, no commands. This is what protects a code that leaked: whoever used it first shows up as
the wrong machine.

A firewall that ran on its own before (a standalone firewall) brings its internet access rules and
its paired agents with it, once it is confirmed. Its Activity history stays on the machine.

Agents the firewall paired itself (before it joined, or with `controlclaw up --all --console`) are
added as agents you run when it is confirmed, within your plan's limit. Over the limit, the Firewall
page says how many were not added; they are added within a minute once there is room.

### Confirmation codes

A firewall you run asks for confirmation codes like any other. A new one has nobody to send codes
to, so its first changes go through without one, as in a new organization. Connect a channel first.

## Its pages

The firewall's own pages (Website logins, Logs, what the content rules stopped, Team chat) open at
an address you set on the Firewall page, under **Where your browser reaches its pages**. It starts
as the address the firewall's request came from.

The address needs HTTPS in front of the firewall's pages, which `controlclaw install` publishes on the machine's loopback (port 8790 in Docker).
Caddy on the same machine does it with a name of your own:

```
fw.example.com {
    reverse_proxy 127.0.0.1:8790
}
```

Tailscale Serve or an SSH tunnel also work. Until there is one, Open fails in the browser.

## Adding an agent you run

Where the agent can be:

| Where | How it connects |
| --- | --- |
| Another machine | WireGuard to the firewall, with a pairing code from the console. The firewall needs its UDP port open |
| The firewall's machine, next to a firewall in Docker | The firewall pairs it by itself, with no code: `sudo controlclaw up --all --console <console address>` there. It connects the OpenClaw already there, or installs one when there is none. It appears on the Agents page; past the plan's included agents, **Add them** there |
| The firewall's machine, next to a firewall installed with `install.sh` | Not supported: from its own machine the firewall never sees an agent's address. Run OpenClaw on another machine, or remove the `install.sh` firewall and let `controlclaw up --all --console` put both on the machine, the firewall in Docker |

`--console` is what lets the console update the agent: without it the agent has no update unit, and
every Update of it is refused. From controlclaw 0.15.2, `connect` and `up --all` next to a firewall that
joined a console use that console even when `--console` is left out.

For another machine:

0. OpenClaw must be on that machine first, installed on the machine itself: `--mode remote` refuses
   an OpenClaw in Docker ("OpenClaw runs in Docker: use --mode docker with a firewall it can reach").
   Without one, run `sudo controlclaw openclaw install --host` there (OpenClaw's own installer, under
   a user of its own). The dialog says so: the pairing code lasts 10 minutes.
1. On the Agents page, press **Add an agent you run**, keep **Another machine**, give it a name and a
   short name, and press **Get a pairing code**. The console asks your firewall for a code, which
   takes a few seconds. When the plan has no room for it, or the console cannot bill it yet, the
   dialog says so and adds nothing.
2. On the agent's machine, put the command line tool there (`sudo npm i -g controlclaw`, Node.js 22
   or newer), then run the command shown and type the code when it asks:
   `sudo controlclaw connect --mode remote --firewall http://<firewall>:8801 --console <console address> --code -`.
   It needs sudo: WireGuard and the capture rules need root. The console fills in the firewall's
   address when it knows it (the pages address, else the address the firewall's adoption came from
   when the console could check it). Otherwise the command says `FIREWALL-ADDRESS`: replace it with
   the address the agent's machine reaches the firewall at, the one `install` printed for WireGuard.
3. The agent pairs with your firewall, the firewall tells the console, and the agent appears on the
   list.

The code is shown once. If it was lost or ran out, the agent's page has **Get a pairing code**. An
agent nobody paired is removed by the nightly cleanup an hour after its code ran out.

Picking **The firewall's machine** in the dialog makes no code and adds no agent: it shows what the
table says for the way your firewall is installed. Until the firewall has said how it is installed
(its first check-in), it shows no command there: the Docker commands could start a second firewall
beside an `install.sh` one.

Every command starts with `sudo`, and sudo does not see a Node.js installed with nvm or a user npm
prefix: install Node.js for the whole machine (NodeSource or your distribution), then the CLI with
`sudo npm i -g controlclaw`. The dialog says so. Every command the console shows parses as one
shell command (`adopted-commands.test.ts`), so it can be pasted as it is.

A plain private network without WireGuard is not supported yet.

## What an agent you run can do

Agents you run are **limited**: ControlClaw's agent runs next to an OpenClaw installed another way.
They have rules, content rules, channels, models, web search, integrations and MCP servers, the
Activity page, start, stop, restart, status and updates. Their skills are listed and can be switched
off or removed; installing one from the Skills directory needs ControlClaw's template runner, which
they do not have. They do not have backups, Doctor, templates, or their own pages (Open, Screen,
Files, Logs). Each one says so on its page: the screen tile says there is no screen here, and Doing
now points to OpenClaw's own Control UI on the machine. "Agents can edit ControlClaw settings" does
not reach machines you run: the card says so instead of asking for an update, since an update does not
add it.

A rule you add or change reaches a firewall you run at its next sync: it asks the console for its
rules every 60 seconds (`SYNC_INTERVAL_MS`), and its proxy uses them from the next request. So a new
rule takes up to a minute to apply, and the firewall's log says "synced …: N rules" when it has it.

An agent still waiting for its pairing code is not counted in "Protecting N agents" on the Firewall
page, and the Emergency stop lists it as "Waiting for its pairing code".

**Update** on an agent you run replaces ControlClaw's agent on the machine with the release the
console names. It does not update OpenClaw: update OpenClaw the way it was installed (its own
installer, or a new image). Update on a firewall you run asks the machine's update unit for that
release; `controlclaw install` sets the unit up, and without it Update is off, with a line saying
so. The release is the newest one of the standalone firewall on GitHub (`madarco/controlclaw`),
which is numbered apart from the releases of boxes ControlClaw creates. `ADOPTED_RELEASE_VERSION` in
the console's environment pins another.

### Updates need your firewall's code

An update replaces software on your machine, so it needs a confirmation code, as on a box
ControlClaw creates:

1. Press **Update** on the agent's page (Software) or on the Firewall page.
2. Your firewall sends a 6-digit code over a channel you already use. The message names the release
   first, then the machine, from the firewall's own records (see below).
3. Type the code in the console. Only then does the firewall ask the machine's update unit (the
   firewall) or the agent (an agent) for that release.

What the message says, by what is updated:

| What | The message |
| --- | --- |
| The firewall | "Update to 0.15.0: the software on your firewall" |
| An agent added with **Add an agent you run** | its short name, the one you gave it when you added it: "Update to 0.15.0: ControlClaw's agent on atlas" |
| An agent the firewall paired itself (`controlclaw up --all`, or before the firewall joined), with a short name (`--name atlas`) | that name, as above |
| Any other agent: one added before short names were sent (paired as "Atlas"), or paired with no name or a name with capitals or spaces | its id and the address it paired at: "Update to 0.15.0: ControlClaw's agent on cm4f0x2k9q8w7e6r5t4y3u2i1o at 10.77.0.3". The id is in the address of the agent's page, and the address is under **Machine** on that page |

A short name is lower-case letters, digits and dashes, and is unique in the organization. The name
is the one the agent paired with: the console cannot change it afterwards, and never sends a name
with the update.

The firewall checks the code and installs the release the code was sent for. The console cannot
start an update alone, cannot change the release after the code went out, and cannot put words
of its own into the message. A release is always `major.minor.patch`, as the machine's update unit
takes it; `ADOPTED_RELEASE_VERSION` takes `0.15.0` or `v0.15.0`, and anything else turns Update off
until it is fixed. While nobody is set
to get confirmation codes, the update starts at once with no code, as on any other box.

**Update everything** does not include machines you run: update the firewall from its page and each
agent from its own.

**A firewall on an older release** cannot send this code, so the console offers no Update for it or
its agents, and says so. Update the firewall once on its machine, as root. The update unit takes a
request written in the firewall's state folder:

```
# A firewall in Docker
state="$(docker volume inspect --format '{{.Mountpoint}}' controlclaw-firewall_firewall)/state"
# A firewall installed on the host
state=/opt/controlclaw/state

echo '{"version": "<release>"}' | sudo tee "$state/update-request.json"
```

For `<release>`, use the newest one on [GitHub](https://github.com/madarco/controlclaw/releases),
without the `v`. The answer is in `$state/update-result.json` within a few minutes. Once the
firewall runs the new release, Update works in the console for it and its agents. Agents need
nothing new: their firewall checks the code.

**An agent the console cannot update.** An agent paired without `--console` does not report to the
console and has no update unit; one whose vm-agent was given by hand has no recorded release. The
console learns it from the agent's status (`adopted: false`; from 0.15.2 also `updater: false`) or
from a refused update ("no update unit", "release is not known"). Its page then says so and shows
the one command that fixes it, on the agent's machine:
`sudo controlclaw connect --console <console address>`. It pairs nothing again: the agent keeps its
id, name, channels and settings. It sets up the console's part and the update unit, and records the
vm-agent's release: the sha256 of the installed vm-agent is looked up in the signed SHA256SUMS of
every release from 0.15.0 to the CLI's own, across minor series. Nothing is installed or replaced.
A vm-agent that is none of them (given by hand, built from source) stays unrecorded, and the command
says "No release from 0.15.0 to … has this vm-agent". That needs controlclaw 0.15.2 or newer; 0.15.1
left the release unrecorded. The line goes once the agent's status says it is
fixed (from 0.15.2 the vm-agent also says when its release is recorded, so the line goes even when
it is on the newest release and no update can go through), or an update goes through.

**An agent paired again.** `controlclaw disconnect` then `connect` (or `up --all`) on a machine pairs
it again under a new id. The firewall stops listing the old one on its beat, and once two beats a minute
or more apart have left it out, the console marks that row: its card says "Paired again as a new agent: remove this one" (or "No longer paired with
the firewall" when no new pairing is seen at its address), its page says why and offers **Remove this agent**, and
its Update is off. The new pairing is matched by address (host and port). Failing that, the only
agent paired since, in the same mode, is named, but as a guess: another machine may have paired
meanwhile, so the page says "if that is this machine paired again".
An agent that was only disconnected is marked the same way once its firewall lists no agents: from
0.15.2 the firewall sends an empty list, where 0.15.1 sent none. A beat with no list (the firewall
could not read its store) marks nothing, and the next miss after it counts as a first one again. The mark rests on the firewall's word, so the console never
removes the row itself: **Remove this agent** asks first, says what goes (its name, settings, and the
rules and approvals that name it), and takes the agent's name typed, as Danger zone does. Removing the old
row frees its place in the plan, and the new agent is added within a minute. Its channels stay with
the organization, on no agent, and the new agent's **Add channel** offers them; connecting the same
bot again is refused and points at that connection.

**Open** on such an agent explains how to reach OpenClaw's own Control UI instead: on the machine at
`http://127.0.0.1:18789`, or from another computer with `ssh -L 18789:127.0.0.1:18789 <machine>`.

### Which release, and how an update ended

The console offers Update only when the newest release is newer than the one the machine reports.
It never offers an older release, nor the one installed, and refuses one if asked (the MCP tools
too: they answer "It is on the newest release already: there is nothing to update.", reason
`already_current`). The Update dialog names the release it installs. A firewall from 0.15.1 on reports its release on every beat. One on 0.15.0 reports `0.1.0`
there, which is not a release and is not shown: its release is the one its host's last successful
update answer names. An agent says its release only in its answer to an update. A machine whose
release is not known yet shows "Not reported yet", and Update stays, with a line saying so: its
update unit refuses an older release and answers "Already on" for the same one.

The newest release is asked of GitHub with no cache on disk, at most every two minutes per console
process, so a new release is offered within minutes. When GitHub cannot be read, the last answer is
used for an hour, then Update says why it cannot tell. The limit is per process, and GitHub's (60
calls an hour without a token) is per address: right for a self-hosted console, one process. A
console on many serverless instances sharing addresses, such as the cloud if `BYOC_ENABLED` is ever
turned on there, would need a GitHub token or the answer kept in the database first; the cloud does
not call this today.

A firewall on 0.15.0 whose release a successful update named keeps showing that release when a later
update fails. Since the firewall does not report it itself, and a reinstall by hand could make it
wrong, it never takes Update away: at the newest release, Update stays with a line saying where the
release came from.

The machine's last answer is shown under the Update button, on the Firewall page and in the agent's
Software section:

- "Already on 0.15.0: the machine had it, so nothing was installed."
- "Updated to 0.15.1."
- a failure, in the machine's own words when it gave them ("The update to 0.14.0 failed. The machine
  said: …"). An update unit from 0.15.0 names only its log: "The update to 0.14.0 failed. The machine
  did not say why; its log does: journalctl -u …".
- a refusal that never reached the update unit, with who refused it: "The update to 0.15.1 failed.
  The agent said: This machine has no update unit: …" (the vm-agent, relayed by the firewall), or
  "The update to 0.15.1 failed: Too many wrong codes. …" (the firewall or the console). It is shown
  when it is newer than the machine's last answer.

A firewall from 0.15.1 on says which of the three it was (`data.outcome`: `installed`, `current`,
`failed`). One on 0.15.0 does not, and the console reads it from whether the update succeeded and an
"Already on" message. The reason is the machine's text: shown on one line, at most 500 characters,
and never acted on.

The Software rows show what the machine reports: its release, and for an agent the OpenClaw version
it found. "Created before versions were tracked" is never said of a machine you run.

What ControlClaw cannot do with a machine it did not create is hidden, with one line saying why:
power off and on at the provider, hard reboot, resize, delete the server, the provider firewall's
lock, disk snapshots and Support access. **Stop** stops OpenClaw; the machine stays on. Destroying the
agent removes it from the console and its firewall; the machine itself is left as it is
(`controlclaw disconnect` there removes the rest).

## What stops an agent from going around the firewall

At Hetzner a cloud firewall lets an agent reach only its firewall. A machine you run has only what
its connection gives, and the agent's page says which:

| Connection | What the page says |
| --- | --- |
| Docker | Enforced by Docker: OpenClaw's container has no network but the firewall's. Anyone with root or Docker access on the host can change that. |
| WireGuard, or the firewall's host | Enforced on the machine itself: capture rules send its traffic to the firewall. Anyone with root on the machine can remove them. |
| Proxy only | Not enforced: only OpenClaw's own requests use the firewall. Commands it runs can reach the internet directly. |

To close the gap on another machine, let it reach only the firewall at your provider.

## When the firewall cannot reach an agent

The firewall calls each agent's ControlClaw agent at the address it got when it paired. When it
cannot, the agent's card and page say so: "Your firewall cannot reach this agent at 10.77.0.3:3100
since 14:02 UTC". Start, stop, settings and status wait until it answers again. Its traffic still
goes through the firewall if its capture rules are in place.

## Billing

An agent you run takes one of the plan's included agents, like one ControlClaw creates, oldest first,
and costs what the plan charges for that place (Solo is $19 with its first agent, whoever runs it);
the trial's one included agent can be one you run. Beyond the included ones it is a line of its own:
**$5 a month on Solo, $10 on Team**. There is no server line for it, and none for a firewall you run.
An agent waiting for its pairing code is not billed.

An agent the firewall paired itself (with `controlclaw up --all --console`, or before it joined)
takes an included place if there is one. Past the included ones it waits: the Agents page says "N
agents paired on your firewall are waiting", with the price, and **Add them** (owner or admin) adds
and bills them. An agent you remove is asked about again if the firewall reports it again.

When paid time ends, ControlClaw stops OpenClaw on your agents through the firewall. The firewall
keeps enforcing its last rules and takes no changes until the plan is paid again; then the agents
start again.

## For agents and connected apps

The MCP tools, only with `BYOC_ENABLED` on: `adoption_state`, `firewall_adopt_code`,
`firewall_adopt_confirm`, `firewall_adopt_reject`, `firewall_adopt_remove`, `firewall_pages_address`,
`agents_adopt_code`, `agents_adopt_pair_code` and `agents_adopt_paired_add`. On the agents' own MCP,
adding an agent you run is a request a person approves; the person then gets the code from the new
agent's page. Confirming a firewall is a person's alone. `agents_list` and `agents_get` say which
agents are ones you run, their egress line and whether their firewall reaches them. `agent_update_start`
and `firewall_update_start` work on machines you run too, with the firewall's code; on the agents'
own MCP, updating an agent is a request a person approves, and the person types the code on the
agent's page.

## Gotchas

- The code is checked with an HMAC and never sent, so a console on plain HTTP is safe to adopt from.
  The console keeps it encrypted until it is used or runs out.
- A console call to an agent you run goes through the firewall's 5-second check-in, so start, stop
  and restart take a few seconds longer than on an agent ControlClaw created. Status on the Agents
  page is the last one the firewall read.
- Removing a firewall you run marks what it held as gone (channel connections, model keys, app
  connections), as for a firewall ControlClaw created: they are listed once on the Overview, and a
  new firewall starts empty.
- The address an agent paired at is its identity on the firewall. Pairing it again from another
  address makes it a new agent.
