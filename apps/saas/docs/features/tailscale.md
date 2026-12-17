# Tailscale: a shell on your agent, over your own network

An agent runs on a box of its own, and sometimes you want to be *on* that box — to read a file the
agent wrote, watch a process, or work out why something went wrong. The way we recommend is
**Tailscale**: your agent joins the Tailscale network you already have, and you `ssh` to it like any
other machine you own.

Nothing of ControlClaw's is in that path. There is no public port on the box, no key we hold, and no
session that goes through us. Who may log in is decided by your tailnet's ACLs and your own identity
provider; we are not asked.

The section is on the agent's settings page (`/dashboard/agents/<id>`), under **Tailscale**.

## What you need

An **auth key** from your own Tailscale admin console:
[login.tailscale.com/admin/settings/keys](https://login.tailscale.com/admin/settings/keys) →
**Generate auth key**. Three settings matter:

| Setting | Use | Why |
| --- | --- | --- |
| **Tags** | set one, e.g. `tag:controlclaw` | A tagged node belongs to the tailnet, not to you personally. It does not disappear when your own login expires, and your ACLs can name the tag. |
| **Reusable** | off | The key is used exactly once, by this one box. A reusable key that leaked would let somebody else join your tailnet. |
| **Ephemeral** | on | If the box goes away, Tailscale removes the node instead of leaving a dead machine in your list. |

Keys look like `tskey-auth-…`. An **OAuth client secret** (`tskey-client-…`) is deliberately not
accepted: it mints keys of its own, which is a standing credential, and this feature exists so that
nobody has to hold one. The one exception is [Remote access](#remote-access-to-a-console-on-one-machine) on a
self-hosted console, which runs on the owner's own machine.

## Joining

Paste the key, decide whether **Tailscale SSH** is on, and confirm.

The key goes to your **firewall** — the proxy box your secured agents sit behind — inside one
encrypted message, and from there to the agent box, which runs `tailscale up` with it. Then it is
gone: it is not in ControlClaw's database, not in the firewall's store, and not on the box. If you
want the agent on the tailnet again later, you make a new key.

As with every other change that goes through your firewall, once somebody is approved to talk to any
of your agents, joining needs a **6-digit code**: your firewall sends it over that agent's own
channel, with a line saying what it confirms, and you type it back. Before anyone is approved
anywhere the first change applies straight away. Joining and leaving both appear on the
[Activity](activity.md) page.

Once it is on, the section shows the machine's tailnet name, its `100.x` address, whether Tailscale
SSH is on, and the exact line to run:

```
ssh controlclaw@<your-agent>.tailXXXX.ts.net
```

**Leave the network** signs the box out again. It needs no key, so it always works — including when
the key you joined with is long gone.

Once the box is on your tailnet, the [Mac app](mac-app.md) can reach it too: the OpenClaw app on your
Mac tunnels to the agent over this same network, and the settings to type are on the **Mac app**
section next to this one.

## What you can do once you are in

You land as the **`controlclaw`** user. That is the account the agent itself runs as, so you can see
and change everything the agent can:

- its home directory, including `~/.openclaw` — its configuration, its conversation history and its
  credential store;
- the files it has been working on;
- scoped `sudo` (the box's own role grants it): you can restart the agent's services and read the
  agent's journal, but not become root.

That is a lot, and it is meant to be: it is your box. Two things worth knowing before you use it.

**You are inside the trusted zone.** The agent's own credentials on that box are placeholders that
only work through your firewall's proxy — that part is unchanged — but the box's session material
and whatever the agent has written are all readable from that shell. Treat access to it the way you
treat access to a production server: give the tag the smallest ACL that works, and prefer a short
session to leaving one open.

**Your traffic does not go through the firewall's inspection.** Everything the *agent* does still
does: its egress rules, its credential swapping, the traffic log and the AI review are all
unchanged, because all of that is about the agent's own connections. Your SSH session is not one of
those — it is you, on your own network, reaching your own box. It is encrypted end to end by
WireGuard, it does not appear in the agent's traffic log, and no egress rule applies to it. If you
pull a file out over that session, nothing in ControlClaw sees it or records it.

## How it gets out at all

A secured agent box is default-deny: the only place it is allowed to send packets is your firewall
box, and everything it does on the internet is redirected there. Tailscale needs two things out of
that, and gets exactly those:

- **The control plane and the relays.** `tailscaled` talks to `controlplane.tailscale.com`,
  `login.tailscale.com` and Tailscale's DERP relays over TLS on 443. Those are passed **through**
  your firewall untouched — there is nothing in them to read (the payload is Tailscale's own
  encrypted session) and nothing to swap. It is a built-in, the same kind as the one for
  ControlClaw's own control channel and for your backup store: you cannot widen it with an egress
  rule and we cannot point it somewhere else, and it is only open for the boxes you have actually
  joined.
- **Nothing else.** Direct WireGuard (UDP 41641) stays blocked, because opening outbound UDP to the
  whole internet on an agent box would be a far bigger hole than this feature is worth. Tailscale
  notices and **relays through DERP over 443** instead.

The practical effect of that last point: your session is a hop slower than a direct one would be,
and Tailscale's admin console will show the connection as "relayed". It is no less private — DERP
servers carry WireGuard packets they cannot read — and file transfers over it will be slower than
over a direct link.

Tailscale's own DNS (MagicDNS) is deliberately **not** accepted on the box. The box's resolver has
to keep pointing at your firewall, because that is how everything the agent reaches is inspected;
letting a tailnet move it would quietly take the agent out of the firewall's view. You still reach
the box by its tailnet name from your own machine, where MagicDNS is yours to set.

## Gotchas

- **Tailscale SSH needs an ACL that allows it.** Turning it on here advertises SSH on the node;
  whether *you* may use it is your tailnet's `ssh` rules. If `ssh controlclaw@…` hangs or is
  refused, that is usually where to look, not here.
- **A rebuilt box is a new node.** Destroying and recreating an agent, or an update that rebuilds
  it, leaves the box without its Tailscale login. Join again with a new key. (An ephemeral key is
  what stops the old node lingering in your list.)
- **Agents built before 2026-09-27 need an [Update](agent-updates.md) first.** Their boxes were
  built without the piece that lets the agent run Tailscale, so joining says "This agent was built
  before Tailscale support. Update the agent (or rebuild it) to use Tailscale." One Update installs
  it; no rebuild is needed and the agent keeps everything it has.
- **Unsecured agents cannot use this.** They have no firewall behind them, so there is nothing to
  carry the key without ControlClaw holding it. The section says so and the button is off.
- **No shell on a firewall box.** The firewall holds your organisation's keys and its certificate
  authority; a shell on it would undo the reason the agent and the secret zone are two boxes. Joining
  a firewall here is refused. With Remote access on a self-hosted console, the firewall joins with
  Tailscale Serve for its pages only, and no Tailscale SSH (below).
- **Members cannot join or leave.** It is an owner/admin change, like every other one that reaches
  the firewall.
- **The node's address can be a few seconds old.** The section is drawn from what the box last
  reported, and the settings page asks the box itself only once the page is up
  (`runGetAgentTailscale` with `readBox: false`, `BoxReadOptions` in `app/(vm)/lib/box-read.ts`).
  Asking during the render cost that page 15s whenever the box was asleep, for a name and an IP
  that rarely change. The client's first poll is immediate when the read was deferred.

## Remote access to a console on one machine

A self-hosted console started with `controlclaw console up` and nothing public is at
`http://localhost:3000`, and its agents' pages are at `https://<agent>.localhost`. Both open only on
that machine. **Remote access with Tailscale** puts the console, its firewall and its agents' pages on
your tailnet, so you open them from your laptop or phone. It is on **Private cloud**,
under Remote access. A self-hosted console only; the cloud does not have it.

### What you set up in Tailscale

1. In your tailnet's [policy](https://login.tailscale.com/admin/acls/file), add the four tags and
   one rule. The card shows the exact lines:

   ```json
   {
     "tagOwners": {
       "tag:controlclaw": ["autogroup:admin"],
       "tag:controlclaw-console": ["autogroup:admin", "tag:controlclaw"],
       "tag:controlclaw-agent": ["autogroup:admin", "tag:controlclaw"],
       "tag:controlclaw-firewall": ["autogroup:admin", "tag:controlclaw"]
     },
     "grants": [
       { "src": ["autogroup:member"], "dst": ["tag:controlclaw-console", "tag:controlclaw-agent", "tag:controlclaw-firewall"], "ip": ["tcp:443"] }
     ]
   }
   ```

   `tag:controlclaw` is the OAuth client's: no machine has it. Tailscale lets a client tag a key only
   with its own tags all together, or with tags they own, so the client's tag owns the three that the
   machines get. Members reach the three on port 443. Nothing tagged reaches anything. If your policy still has the
   default rule that lets everything reach everything, replace it: an agent could otherwise reach
   your own devices.
2. Turn on **MagicDNS** and **HTTPS certificates**, under [DNS](https://login.tailscale.com/admin/dns).
3. Make an [OAuth client](https://login.tailscale.com/admin/settings/oauth) with the **Auth Keys**
   and **Devices Core** scopes (write) and the tag `tag:controlclaw`. Paste its ID and secret into
   the card, and press **Connect**.

With the OAuth client the console makes a key for each machine: used once, valid ten minutes,
tagged. The machines are not ephemeral, so a stopped agent or a sleeping console machine keeps its
name. The console removes the machines it made instead (Devices Core): when a box leaves, when it is
deleted, and on Turn off. Without that scope everything else works, and those machines stay in your
list for you to remove.

A reusable auth key (`tskey-auth-…`) works for the console's own machine only. It never leaves the
console: a box that held it could add machines to your tailnet. Agents and the firewall then stay off
the tailnet; connect again with an OAuth client to put them on.

Remote access is for a console with nothing public. One started with `--public-url` or
`--quick-tunnel` is reached at that address already, and its links go there: the card says so.

### What happens

- **The console** starts a Tailscale container next to itself (`cc-<install>-console-tailscale`, its
  state in a volume of the same name) and joins as `controlclaw`, or the name you gave. It is then at
  `https://controlclaw.<tailnet>.ts.net`, with a certificate from Let's Encrypt. Nothing is
  published on the machine or the internet. The `localhost` address keeps working on the machine.
- **Links for people** use the `ts.net` address: invitations, the emails, sign-in and reset links,
  and the links MCP tools answer with. A sign-in link asked for on the machine itself stays on
  `localhost`.
- **Only boxes the console made for it.** A box made on this console's own Docker with nothing public
  gets `cc_tailnet_serve`; the role acts on it on the box container image only. There, and nowhere
  else, Caddy has a Serve site on a Unix socket only Caddy and root open (Tailscale's daemon is root;
  the agent is not), with the pages a person opens and none of the console's own routes, and a
  firewall gets Tailscale. The cloud and any other box are as before.
- **The firewall** joins next, with Tailscale Serve for its pages and no Tailscale SSH: no shell.
  Opening an agent goes through the firewall's pages, so a browser on another device needs them.
- **Agents** join when they are created (you can turn that off), with Tailscale Serve for their
  pages at `https://<agent>.<tailnet>.ts.net` and no Tailscale SSH. An agent made before has
  **Turn on** in its Tailscale section, which needs no key.
- **Links to an agent** from the console (Open, Chat, Screen, the agent's own Files and Logs pages,
  the firewall's pages, the agent's address on its settings page, and MCP's `brain_open_pages`) use
  its `ts.net` name once the box says Tailscale Serve answers there (`agentPagesOrigin` with
  `tailnetPagesNames`), and only a name under the console's own tailnet. On the console's own machine
  (the `localhost` address) they stay on `.localhost`, which that machine may open and a `ts.net` name
  it may not resolve. The Files tab inside the console still reads from the box's usual name, and a
  webhook's address and the brain's MCP address stay the box's usual ones: something outside your
  tailnet may call them.
- Joins go through the firewall as above, and appear on Activity.

The firewall and the agents need the release that has this (the firewall says `tailnet_serve`).
Until then the card says the firewall needs an update, and only the console is on the tailnet.

### Gotchas

- **Widgets open on the console's machine only.** A widget runs on a second name of the agent's
  (`sandbox.<agent>`), kept apart from its pages; a Tailscale machine has one name.
- **Passkeys** are tied to the address they were made on. A passkey made at `localhost` does not work
  at the `ts.net` address. Use the email link or a password there.
- **OAuth sign-in to apps (Integrations)** and Google and GitHub sign-in keep the address they were
  registered with.
- **Your MCP client** connects to the address it was given. One on another device uses the `ts.net`
  address.
- **The console's own calls to its agents do not use the tailnet.** The boxes call the console
  back on its private name, as without Remote access.
- **Turn off** makes every agent and the firewall Remote access joined leave (the firewall may send
  a code for each, as when one leaves by hand; an agent you joined with your own key stays), logs the
  console out of the tailnet, removes its container, and deletes the stored credential. With the
  Devices Core scope the console removes those machines from your list, its own included; without it
  they stay there, logged out, for you to remove. A machine left in the list makes the next one of
  the same name end in `-1`.
- **Code:** `app/(tailscale)/lib/remote-access.server.ts`, `app/(vm)/lib/docker/console-tailnet*.ts`,
  `lib/console-browser.ts`; the table `console_tailnet` (migration `0161_console-tailnet`, which also
  adds `agent_tailscale.serve`).
