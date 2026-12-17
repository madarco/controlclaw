<h1 align="center">
  <a href="https://controlclaw.com"><img src="apps/saas/public/favicon.svg" alt="ControlClaw" width="56" valign="middle" /></a> ControlClaw
</h1>

<p align="center">
  <a href="https://github.com/madarco/controlclaw"><img src="https://img.shields.io/github/stars/madarco/controlclaw?style=flat&amp;label=%E2%98%85&amp;color=2f5bd6" alt="GitHub stars" /></a>
  <a href="https://www.npmjs.com/package/controlclaw"><img src="https://img.shields.io/npm/d18m/controlclaw?style=flat&amp;label=npm&amp;color=2f5bd6" alt="npm downloads" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-2f5bd6?style=flat" alt="License: AGPL-3.0" /></a>
  <a href="https://x.com/madarco"><img src="https://img.shields.io/badge/X-000000?logo=x&amp;logoColor=white" alt="Follow @madarco on X" /></a>
  <img src="https://img.shields.io/badge/Linux%20%7C%20macOS-2f5bd6?style=flat-square" alt="Runs on Linux and macOS" />
</p>

<h2 align="center">The AI firewall<br/>for OpenClaw.</h2>

<p align="center">
  ControlClaw checks every request your OpenClaw agents make against rules you write in plain English. For example: allow GitHub reads and pull requests, and ask before a delete or a force push. Passwords and API keys stay on the firewall, so the agents never hold them. Run it next to one OpenClaw, or run the console that creates and manages a fleet of agents on your own servers.
</p>

<h3 align="center"><a href="#install"><ins>Protect your OpenClaw</ins></a> &nbsp;·&nbsp; <a href="docs/standalone/quickstart-console.md"><ins>Run the console</ins></a> &nbsp;·&nbsp; <a href="docs/standalone/README.md"><ins>Read the docs →</ins></a></h3>

<p align="center">
  <img src="https://controlclaw.com/images/site/oss/readme-hero.jpg" alt="The console's Security rules page in a browser, with sites allowed and Xero set to Ask, next to a terminal running npx controlclaw up and npx controlclaw console up. Tags for ControlClaw, open source AGPL-3.0, on your own servers, Linux and macOS, for OpenClaw" width="960" />
</p>

## Features

<table>
<tr>
<td width="50%" valign="middle">

### Keep the OpenClaw you run

Run `npx controlclaw up --here` on the machine where OpenClaw runs. The firewall starts in a container next to it and connects the two, with no code to copy and nothing to reinstall.

[Same machine →](docs/standalone/quickstart-same-machine.md)

</td>
<td width="50%">

```text
$ npx controlclaw up
? What do you want to set up?
  Firewall + new OpenClaw here
❯ Protect the OpenClaw here
  Firewall only
  New OpenClaw only
  Connect this OpenClaw
```

</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Write rules in plain English

Allow GitHub reads and pull requests, and ask before a delete or a force push. Each site rule allows, asks or blocks, and the first rule that matches decides.

[Docs →](https://controlclaw.com/docs/firewall)

</td>
<td width="50%">
  <a href="https://controlclaw.com/docs/firewall"><img src="https://controlclaw.com/images/site/firewall/website-rules.webp" alt="Security rules, Websites tab: the model API, Google Workspace and HubSpot allowed, and Xero set to Ask before changes, with how often each rule matched in 7 days" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Approve risky actions

An action a rule marks Ask is paused in Permission requests. Approve it, deny it, or allow it from now on.

[Protection modes →](docs/standalone/protection.md)

</td>
<td width="50%">
  <a href="docs/standalone/protection.md"><img src="https://controlclaw.com/images/site/firewall/requests.webp" alt="Permission requests: an email to a new address and a POST to the Xero API, each marked Needs approval, with Deny, Always allow and Approve" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Check what agents send and receive

Message rules are sentences, such as "Don't share anyone's pay". The firewall's AI applies them on Telegram, Slack, email, websites, webhooks and apps. A rule stops a message, holds it for approval, or only records it. One rule is always on: a password, key or token never leaves.

[Docs →](https://controlclaw.com/docs/firewall)

</td>
<td width="50%">
  <a href="https://controlclaw.com/docs/firewall"><img src="https://controlclaw.com/images/site/firewall/messages-rules.webp" alt="Security rules, Messages tab: rules about client files, salaries and card numbers, each with the channels it checks and whether it holds or stops a message" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Passwords the agent never sees

You type a password on a page of your firewall, and it stays there. The agent types a stand-in, and the firewall puts in the real password only on the sites you list. API keys and MCP keys stay on the firewall too.

[Panel setup →](docs/standalone/quickstart-panel.md)

</td>
<td width="50%">
  <a href="docs/standalone/quickstart-panel.md"><img src="https://controlclaw.com/images/site/firewall/logins.webp" alt="Website logins: two logins, each with its sites, the agents that may use it and when it was last used" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### See every request

Every request and tool call, live, with the agent that made it and what the firewall decided. The firewall's AI also reads the log and flags requests that look wrong.

[Troubleshooting →](docs/standalone/troubleshooting.md)

</td>
<td width="50%">
  <a href="docs/standalone/troubleshooting.md"><img src="https://controlclaw.com/images/site/firewall/activity.webp" alt="Activity: a list of decisions with their time, allow, ask or block, what the agent did and which agent did it" width="100%" /></a>
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Run a fleet on your own server

`npx controlclaw console up` starts the ControlClaw console in a container: agents, the firewall, rules, approvals and activity for one organization. Nothing listens on the internet unless you give it a public address.

[Console quickstart →](docs/standalone/quickstart-console.md)

</td>
<td width="50%">

```text
$ npx controlclaw console up
The console is up: http://localhost:3000
First run: open http://localhost:3000/setup#token=…
Next: open the console and create your first agent.
```

</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Create agents, or connect the ones you run

New agent creates OpenClaw in Docker, on this machine or on a server the console reaches over SSH, behind your organization's firewall. You can also add a firewall and agents you already run, with a one-time code.

[Console quickstart →](docs/standalone/quickstart-console.md)

</td>
<td width="50%">

```text
# on a firewall you already run
$ sudo controlclaw install --console <console address> --code -
```

</td>
</tr>
</table>

### And also

- **[MCP servers and apps](https://controlclaw.com/docs/mcp)**: your MCP servers and Open Connector apps in one place, with their keys on the firewall.
- **Email rules**: you decide whom an agent can email, and who can email it.
- **[Confirmation codes](https://controlclaw.com/docs/confirmation-codes)**: on the console, a change that loosens security needs a code the firewall sends to the owner.
- **[Remote firewall](docs/standalone/quickstart-remote.md)**: OpenClaw on another cloud or at home, tunneled to the firewall over WireGuard.
- **[Your computer behind the firewall](docs/standalone/desktop-app.md)**: a Mac as a node of OpenClaw's gateway.
- **[The `controlclaw-connect` skill](packages/skills/controlclaw-connect/SKILL.md)**: OpenClaw connects itself to a firewall with a pairing code, and asks you before it changes anything.
- **[Signed releases](standalone/release/SIGNING.md)**: `install.sh` and the CLI check each release's minisign signature.
- **[ControlClaw cloud](https://controlclaw.com)**: the same console, run by us, with each agent on its own machine.

## Install

**The firewall**, next to an OpenClaw you run or with a new one. On a Linux machine with Docker:

```bash
npx controlclaw up
```

It shows a menu of the ways below. **Firewall + new OpenClaw here** (`up --all`) starts both
containers, pairs them, prints OpenClaw's address and opens the firewall's panel. On a machine with no
desktop it prints the panel's address, with the one-time setup token in the link. The first run takes a
few minutes while the images download and OpenClaw starts.

| | How it works | Guide |
| --- | --- | --- |
| **1. A new OpenClaw with its own firewall (strongest)** | `controlclaw up --all` runs the firewall and a new OpenClaw as two containers on one Linux machine, already paired. OpenClaw can reach the internet only through the firewall. | [Local Docker](docs/standalone/quickstart-docker.md) |
| **2. Protect the OpenClaw you already run** | `controlclaw up --here` keeps your install. It starts the firewall in a container next to OpenClaw and connects the two, with no code to copy. | [Same machine](docs/standalone/quickstart-same-machine.md) |
| **3. One firewall for OpenClaw on other machines** | `controlclaw install --listen <private address>` runs the firewall on its own machine in your network. Each OpenClaw machine then runs `controlclaw connect --firewall …` with a one-time code. Over the internet, use WireGuard (remote mode). | [Another machine](docs/standalone/quickstart-existing.md), [Remote firewall](docs/standalone/quickstart-remote.md) |

Next, [set up the panel](docs/standalone/quickstart-panel.md): the password, an optional model key and your first
rules. A new firewall allows every site and logs it. Add rules for the services your agents use, such as
allowing GitHub reads and pull requests and asking before deletes. Before you choose a way, read [what
each one protects, and what it does not](docs/standalone/protection.md).

**The console**, for a fleet of agents on your own servers:

```bash
npx controlclaw console up
```

Open the setup link it prints, create the first account, then create your first agent on **This
machine**. Each agent needs about 4 GB of memory, the firewall 2 GB, and the box image 10 GB of disk.
The [console quickstart](docs/standalone/quickstart-console.md) covers public addresses, servers over SSH and
agents you run.

**From your agent**: give OpenClaw the [`controlclaw-firewall`
skill](https://github.com/madarco/controlclaw-skills) (`openclaw skills install controlclaw-firewall`),
then ask it to put itself behind a ControlClaw firewall.

Requirements: the firewall and the console run in Docker on Linux and macOS (amd64 and arm64).
OpenClaw's side of the firewall needs Linux with systemd for now: `connect`, which `up --all` and
`up --here` also run, installs the vm-agent, which is built for Linux only. The CLI needs Node 22 or
newer. The containers need Docker 28 or newer with Compose 2.24.4 or newer, and a user in the `docker`
group (which can do what root does) or sudo. To add yourself: `sudo usermod -aG docker $USER`, then log
in again.

## The commands, and the other ways to do each

`controlclaw up` runs these commands in order. You can run each one alone, or do the same step another way.

**The firewall: `controlclaw install`.** It runs the firewall in a container on this machine
(`--docker`, the default) or as the install script's systemd units (`--host`, with sudo). Add
`--listen <private address>` to serve OpenClaw on other machines too. Other ways:
[`standalone/docker/compose.yaml`](standalone/docker/compose.yaml) with `docker compose up -d`, or the
release's `install.sh` (`--wireguard` for remote agents). See [`standalone/README.md`](standalone/README.md).

**OpenClaw: `controlclaw openclaw install`.** It installs OpenClaw in Docker (`--docker`, the default,
a Compose project like OpenClaw's own) or with OpenClaw's own installer, as a user of its own
(`--host`, with sudo: the installer installs Node and makes a user). Add `--firewall <url>` to
connect it to a firewall on another machine in the same run.
Other ways: OpenClaw's own installer or `docker-compose.yml`, then `connect`. Ansible support comes
later, because the role needs the control plane.

**The connection: `controlclaw connect`.** It installs the vm-agent and the capture for the mode:
docker, host, proxy or remote (host and remote need sudo). `--mode auto`, the default, picks docker
or host. Without `--firewall`, it pairs with the firewall on this machine, with no code. Another
way: give OpenClaw the [`controlclaw-connect` skill](packages/skills/controlclaw-connect/SKILL.md)
and a pairing code. It asks you before it changes anything.

**Undo.** `controlclaw disconnect` removes the connection. Add `--restore-config` to also put back
OpenClaw's config as it was. `controlclaw uninstall` also removes the firewall, and its data only with
`--purge`. `controlclaw open` opens the panel, and `controlclaw status` checks every part.

Each command in detail: [`packages/cli/README.md`](packages/cli/README.md).

## More docs

[docs/standalone/](docs/standalone/README.md) lists every page. Start with the guides above, then:

- [`packages/cli/README.md`](packages/cli/README.md): the `controlclaw` CLI and each mode in detail.
- [`standalone/README.md`](standalone/README.md): the firewall's Docker image and install script, its ports, DNS and the CA.
- [Your own computer behind the firewall](docs/standalone/desktop-app.md), as a node of OpenClaw's gateway.
- [Troubleshooting](docs/standalone/troubleshooting.md), when something fails.

## What is in this repo

- `rust/`: the firewall agent, the proxy (`cc-proxy`), the agent-side vm-agent and the local control
  plane (`cc-local`).
- `standalone/`: the Docker image and the install script for an Ubuntu VM.
- `packages/cli/`: the `controlclaw` CLI.
- `packages/skills/controlclaw-connect/`: the skill that lets OpenClaw connect itself.
- `apps/firewall-panel/`: the panel, with `packages/fw-api` (its API types) and `packages/cc-shell`.
- `packages/console-ui/`: the views the panel and the console share.
- `apps/saas/`: the console, with the packages it needs (`templates`, `skills`, `hetzner-cloud`, `log-redact`, `meetings`, `origin-guard`, `phone`).
- `docs/standalone/`: the docs.

ControlClaw exports this repo from its own repo, one commit per export.

## Build and test

```bash
./test.sh                          # Rust format, lints and tests, the control-plane cases, the TS packages
rust/scripts/build-box.sh --docker # the static binaries
standalone/docker/build.sh         # the image
```

## Signed releases

ControlClaw builds and signs releases in its own repo, not here. Each release ships a `SHA256SUMS`
file with a minisign signature, which `install.sh` and the CLI check
([`standalone/release/SIGNING.md`](standalone/release/SIGNING.md)).

## License

Copyright ControlClaw. Licensed under the GNU Affero General Public License v3.0 only
(`AGPL-3.0-only`, [`LICENSE`](LICENSE)). If you run a changed version for others over a network, you
must offer them its source.
