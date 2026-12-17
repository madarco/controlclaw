# OpenClaw on the agent box

Every agent box runs OpenClaw as a systemd service. This is what the console's **Start OpenClaw**
and **Stop OpenClaw** buttons actually control, and what "OpenClaw running" on an agent card means.

Before this existed, ControlClaw provisioned boxes for OpenClaw but never installed it, so every
agent read "OpenClaw stopped" forever.

## What gets installed

`ansible-pull` runs `roles/controlclaw/tasks/openclaw.yml` on first boot and on every reboot:

| | |
| --- | --- |
| Package | `openclaw` from npm, installed globally, unpinned (`@latest`) |
| Binary | `/usr/bin/openclaw` |
| Unit | `openclaw.service`, enabled, `Restart=always` |
| Runs as | the `controlclaw` user |
| Config | `/home/controlclaw/.openclaw/openclaw.json` |
| Listens on | `127.0.0.1:18789` — loopback only, no firewall rule |
| Logs | `journalctl -u openclaw`, and OpenClaw's own files in `/tmp/openclaw/` |

## The unit name is a contract

Three places have to agree on the name `openclaw`, and there is no test that catches a mismatch:

1. `rust/bins/vm-agent/src/platform/openclaw.rs` — `const SERVICE = "openclaw"`
2. `roles/controlclaw/tasks/openclaw.yml` — writes `/etc/systemd/system/openclaw.service`
3. `roles/controlclaw/tasks/user.yml` — the sudoers lines granting the `controlclaw` user
   `NOPASSWD` for `systemctl start|stop|restart openclaw`

The vm-agent runs as `controlclaw` and shells out to `sudo systemctl <action> openclaw`. If the
sudoers entry does not name the same unit, `sudo` asks for a password, finds no tty, and the
console's buttons return HTTP 500 with the sudo error. Status (`is-active`) needs no sudo, so a
mismatch shows up as "the buttons fail but the status is right" — worth knowing when debugging.

## Reaching the gateway

The gateway binds loopback. Caddy terminates TLS for `<handle>.vm.controlclaw.com` in front of it,
behind ControlClaw's proxy box, and the console's **Open** button signs you in with one click.
The full flow, the two checks made on the box, and the network exposure table are in
[`agent-access.md`](agent-access.md).

### The gateway token

OpenClaw runs with `gateway.auth.mode = "token"`. Ansible generates 32 random bytes on first
provision, writes them to `/opt/controlclaw/keys/openclaw_gateway_token` (mode `0600`), and patches
them into OpenClaw's config.

It is generated **once and never rotated**. `ansible-pull` re-runs on every boot, and rotating
would silently invalidate whatever link the customer saved.

ControlClaw does not store or fetch the token. After the ControlClaw login check the box itself
hands the browser OpenClaw's bootstrap link (`openclaw dashboard --json`), so the token never
leaves the box. Rotate it with `openclaw config set gateway.auth.token …` and OpenClaw will ask for
the new one on the next open; that is how a customer locks ControlClaw out.

## Logs

The console shows the gateway log live: **Logs** on the agent card, or
`/dashboard/agents/<id>/logs`. The box reads its own file log (`/tmp/openclaw/openclaw-<date>.log`)
and the unit's journal and streams them through the control path; ControlClaw stores none of it.
Details, redaction and gotchas: [`agent-logs.md`](agent-logs.md).

## The vm-agent's gateway socket

Besides the HTTP routes, the vm-agent keeps one WebSocket open to the local gateway
(`ws://127.0.0.1:18789`, token auth, the "trusted local backend client" handshake, so no device
pairing). Two things run over it:

- **Audit ledger shipping.** Every 5s it asks `audit.activity.list` for entries newer than its
  cursor (kept in `/opt/controlclaw/state/audit.cursor`) and posts them to
  `/api/vm-agent/activity`. That is where the Tools and Runs views come from; see
  [activity.md](activity.md).
- **The approvals bridge.** The gateway broadcasts `exec|plugin|openclaw.approval.requested` to
  connected operator clients with the `operator.admin` scope. The agent raises each one in the
  ControlClaw queue and resolves it on the gateway when a person (or a rule) decides; see
  [requests.md](requests.md).

The socket is down whenever OpenClaw is stopped; the agent reconnects with backoff and logs one
line per outage (`journalctl -u controlclaw-agent`). A gateway restart is normal: on reconnect it
re-lists pending approvals and carries on from the saved cursor.

Shell commands do not ask by default (OpenClaw's `tools.exec.ask` is `off`, `security` is
`full`). To make a box ask before every command, as the `controlclaw` user:

```bash
openclaw config set tools.exec.ask always        # or on-miss, paired with tools.exec.security allowlist
```

The change applies without a restart. With asking on and no approver connected, OpenClaw's
fallback denies the command, so the vm-agent must be running for exec to work at all.

## What the console says about it

An agent card and the agent's page say one of these about OpenClaw. The box works it out, not the
console, from three things: whether the systemd unit is up, how often systemd has had to start it
again in the last two minutes, and whether the gateway has answered the vm-agent's own connection.

| The console says | What is happening | Open |
| --- | --- | --- |
| OpenClaw running | The gateway answers. | on |
| OpenClaw starting | The process is up but the gateway is not answering yet. A start takes 12-25 s. | off |
| OpenClaw restarting | Between two runs, for example the restart OpenClaw asks for after a memory-search change. | off |
| OpenClaw keeps failing to start | systemd has started it four or more times in two minutes and it never answered. Its logs say why; an Update often fixes it. | off |
| OpenClaw stopped | Someone stopped it, or systemd gave up. | off |
| OpenClaw status unknown | The box did not answer the status read. | on (a click is the only way to find out) |

A new agent only turns "running" once its gateway answers and its own address serves a valid
certificate, so Open works from the first moment it is offered. A box running an older vm-agent sends
no state, and the console reads it the old way: running when the unit is up, stopped when it is not.

Before 2026-09-30 the console read the unit alone. It said "running" 12-25 s before the gateway
answered, and it flipped between "running" and "stopped" on an agent stuck restarting. What that hid
in production is in [`docs/ops/t107-openclaw-crash-loop-after-update.md`](../../../../docs/ops/t107-openclaw-crash-loop-after-update.md).

## Start time

A gateway start on a cx33 (OpenClaw 2026.9.6) takes 12-17 s from `systemctl start` to
`http server listening`, and 2-3 s more to `[gateway] ready`. About 6 s of that passes before the
first log line: Node loading ~7,000 modules. Plugin loading is ~4 s more, and half of that is
OpenClaw copying and hashing the npm-installed search plugins, which it does on every start.

What a new agent actually waited for was not one slow start. It was this (measured on a fast-path
box, T-102):

| | before | after |
| --- | ---: | ---: |
| gateway `ready` → vm-agent `connected` (box reports ready) | 9-30 s | ≤ 2 s |
| a restart OpenClaw asks for itself (`memory.search`, sent by the first model push) → `ready` | 43 s | 35 s |
| `systemctl restart openclaw` → `listening`, same box | 15.6-16.5 s | 14.1-15.2 s |

- **The vm-agent's reconnect backoff** doubled up to 30 s, so when the gateway came up the agent was
  usually asleep in its longest wait. It now caps at 2 s (`rust/bins/vm-agent/src/platform/gateway.rs`). A
  refused loopback connect costs nothing, so the short cap is also fine while OpenClaw is stopped.
- **`RestartSec=2`** on the unit (was 10). Some config changes cannot be applied live, and for those
  OpenClaw exits and leaves the restart to systemd. The first model push is one of them: it writes
  `memory.search`.
- **OpenClaw's compile cache now works.** OpenClaw enables Node's compile cache itself, under
  `/tmp/node-compile-cache/openclaw`. npm, run as root earlier in the play, creates
  `/tmp/node-compile-cache` root-owned, so the gateway could never write there and every start
  compiled everything again. A `tmpfiles.d` entry now creates `openclaw/` for `controlclaw` (0700).
  It saves ~1.4 s a start and costs ~65 MB of gateway RSS (Node keeps the cache in memory). It is
  wiped with `/tmp` at every boot on purpose: we do not set `NODE_COMPILE_CACHE`, because that
  variable is inherited by everything the agent runs and would put the bytecode of a customer's own
  scripts on the unencrypted disk.

Measured and **not** done, and why:

- **A plugin allow-list** (`plugins.allow`). Cutting 16 loaded plugins to 6 saved 1.3 s a start and
  no memory. Every channel, provider and search plugin the console can turn on would then have to be
  added to the list as well, and a missing entry fails silently. Not worth 1.3 s.
- **`OPENCLAW_NO_RESPAWN=1`**, which makes those self-restarts in-process: 39 s → 17 s, but the
  gateway grew ~100 MB with every restart (863 MB → 1.5 GB after six) and never gave it back.
- **Network calls at start.** Nothing the gateway fetches holds up `listening`. The model catalog
  (`catalog.openclaw.ai`), the version check (`telemetry.openclaw.ai`) and the plugin feed
  (`clawhub.ai`) all go out after it, and the firewall answered each in under half a second.
- **Enabling a plugin or a channel** no longer restarts the gateway on 2026.9.6: it is a hot reload,
  and the `config.patch` returns in 5-7 s. `patchRestartsGateway` in `budgets.ts` still assumes a
  restart, which only means it waits longer than it needs to.

On a new agent the gateway is still started three times: by Ansible, by the handler at the end of
the play, and by `cc-install-ca` once the firewall's CA is trusted. Only the last start counts. The
first two only cost CPU while the play finishes, because the CA install always restarts the gateway
before anything talks to it.

## Adding model credentials

A fresh gateway runs but has no LLM credentials, so the agent cannot answer anything. The customer
adds them on the box:

```bash
ssh root@<box-ip>
sudo -u controlclaw -i openclaw models auth add
```

Custom API credentials can be added on the [Secrets page](./secrets). The firewall stores their values and gives agents scoped placeholders. The legacy VM secrets endpoint has been removed.

## Gotchas

**Node's version decides OpenClaw's version.** OpenClaw requires Node `>=24.16.0 <25 || >=26.1.0`.
npm silently resolves `openclaw@latest` to the newest release your Node can run, so a box on Node
22 gets a *much* older OpenClaw instead of an error. The role asserts the Node version up front and
fails loudly. If you change `nodejs_version` in `roles/controlclaw/defaults/main.yml`, that
assertion is what protects you.

**`@latest` is unpinned.** Two boxes built weeks apart can run different OpenClaw versions, and an
upstream release can break new boxes with no change on our side. npm also publishes an
`extended-stable` tag if that trade ever stops being worth it.

**OpenClaw shares a uid with the vm-agent.** Running as `controlclaw` means OpenClaw can read
`/opt/controlclaw/keys/vm_private_key.pem` (the box's identity key) and invoke the
`cc-install-ca` / `cc-enable-egress` sudo scripts. A dedicated `openclaw` user would isolate the
agent workload from the box's identity; that is the obvious hardening step if this matters.

**Node ignores the system trust store.** On a secured box, `cc-install-ca` puts the mitm CA in the
OS bundle, but Node does not read it — so every outbound HTTPS call from OpenClaw would fail
against the mitm proxy. The unit sets `NODE_EXTRA_CA_CERTS`, but only when the CA file exists:
Node refuses to start if that variable points at a missing file, which would brick an unsecured
box.

**`gateway.mode` must be `local`.** Otherwise `openclaw gateway run` refuses to start unless given
`--allow-unconfigured`. The role's config patch sets it.

**`ExecStart` is `openclaw gateway run`, not `openclaw gateway`.** `gateway` is a command group;
`run` is the foreground runner systemd needs. OpenClaw's own `gateway install --systemd` creates a
systemd *user* unit, which does not survive logout on a headless box without `loginctl
enable-linger` — and is not the unit name the vm-agent drives. We write our own system unit.

## The base image

Provisioning cold takes ~6m15s, and almost all of it is installing packages that are byte-identical
on every box. `scripts/build-base-image.sh` bakes those into a Hetzner snapshot, which cuts a new
agent to roughly two minutes.

```bash
./scripts/build-base-image.sh          # ~7 min; boots a throwaway box, snapshots it, destroys it
```

**One image serves every customer, and both box roles.** It holds only what never differs: OS
packages, `ansible-core`, Node, Docker, the `openclaw` binary, the `controlclaw` user and its
sudoers, the systemd unit files, UFW rules — and, since T-95, the firewall role's packages too
(mitmproxy, dnsmasq, the connector image), so a firewall box does not install them from scratch while
the organization's first agent waits for it. Everything customer-specific arrives at boot from
cloud-init extra-vars.

**The image is a cache, never a dependency.** `ansible-pull` still runs on every boot: on a fresh
image most tasks are a no-op, on a stale one it installs whatever drifted. `resolveBaseImage()`
(`app/(vm)/lib/hetzner.ts`) takes the most recently promoted `controlclaw-base` snapshot, or the
newest `controlclaw-base-candidate` on a dev server that asked for one, and falls
back to plain `ubuntu-24.04` when there is none, so a deleted or half-built snapshot costs speed and
nothing else. There is no second code path to keep in sync.

**Two things are baked on purpose, and nothing else is.** `/etc/controlclaw/base-image` names the
`controlclaw-ansible` commit the build actually checked out, and
`/opt/controlclaw/prestage/openclaw-npm-projects` holds the four pinned search plugins already
installed. Both are read by the fast path below. Neither describes a box: the first is a commit id
in a public repo, the second is the published contents of four public npm packages. The things that
*do* describe a box — `provenance`, `release.json`, the keys, the home — are scrubbed, and the build
refuses to snapshot a disk where any of them survived.

### What the fast path skips

A box whose image was built from the commit it is about to run, and which has never finished a
provision, skips the tasks whose only job is installing what the image already has. It is
`roles/controlclaw/tasks/fast-path.yml`, it is off for every update, and every entry below is
additionally gated on one probe task having found the thing on disk.

| Skipped | Why it is safe |
| --- | --- |
| `system-tools-linux.yml` apt list, `git config --system` | The operator toolbox and `/etc/gitconfig`, both on the plain root. No per-box content, no security control. |
| `nodejs.yml` keyring, repo, `nodejs`, `pnpm` | The four verify tasks at the bottom of the file still run, so a box without a working node still fails the play. |
| `docker-linux.yml` keyring, repo, packages | "Docker enabled and running" and "the service account is in the `docker` group" are *state* and still run on every boot. |
| `tailscale-linux.yml` keyring, repo, package | The `cc-tailscale` helper and its sudoers line — the parts the console's join button needs — are rewritten every boot regardless. |
| `browser-stream.yml` X/VNC stack, Chrome key, repo, Chrome | The per-box VNC password, the unit, the restart logic, the RFB probe and **both sandbox/memory assertions** still run. |
| `caddy.yml` key, repo, package | The Caddyfile, its `caddy validate`, the unit and the two `grep` assertions are per-box and still run. |
| `firewall-linux.yml` `fail2ban`, `unattended-upgrades`, `ufw` packages | **Only the three package installs.** Every default policy, every rule and every config in that file runs on every boot without exception. |
| `metadata-guard.yml` `nftables` package | The ruleset, the root script, the unit and the OpenClaw drop-in that fails closed with it all still run. |
| `rclone.yml` `fuse3` package | The assertion that `/usr/bin/fusermount3` and `/dev/fuse` are both there still runs. |
| `openclaw-egress.yml` `redsocks` package | Masking the distro unit, staging the ruleset and writing our own unit all still run. The build installs the package explicitly. |
| `disk-encryption.yml` `universe` + the five packages | **The packages only.** The container, its keyslots, the seal, the tang key database and every assertion in that file run on every boot — nothing about the encryption changes. |
| `openclaw-search.yml` four `plugins install` calls | Replaced by a copy of the staged install, then the file's own `plugins list` diff decides. A stale or broken stage installs from npm as before. |

Nothing security-relevant is on that list: the firewall rules, the metadata guard, the SSH lockdown,
the sudoers, the Chrome sandbox check, the provenance record, the noVNC gate check and the whole of
disk encryption run on every boot, on every path.

### What must never be baked

The build scrubs these before snapshotting, and fails rather than snapshot a leak:

| Removed | Why |
| --- | --- |
| `/opt/controlclaw/keys/*` | The box's EdDSA keypair, vm id, callback URLs, bootstrap token |
| `~/.openclaw` | Holds the gateway token — baking it would give every customer's agent the same credential |
| `/etc/ssh/ssh_host_*` | Every box would share a host key and be impersonatable |
| `/etc/machine-id` | Emptied, not deleted, so systemd regenerates it; otherwise DHCP and systemd identifiers collide |
| `/var/lib/cloud/*` | So cloud-init runs fresh on the real box instead of thinking it is done |

Both units are also **disabled** in the image. Left enabled they would start before `ansible-pull`
writes their config — OpenClaw refuses to start without `gateway.mode`, the vm-agent exits without
`saas_public_key.pem` — so both would crash-loop on `Restart=always` through the first minutes of
every boot and look like a failed provision. The role enables them again once it has configured
them.

### Staleness

The image freezes package versions at build time, which is in direct tension with `openclaw@latest`.
The saving decays on its own: the older the image, the more `dist-upgrade` and npm have to do at
boot — a snapshot three weeks old had boxes re-downloading Chrome, the browser stack and the plugins
it was supposed to hold.

`rebuild-base-image` runs on signed GitHub pushes and hourly at :17 as a backstop. Push an Ansible
commit to the production repo's `next` branch to build and check its candidate before shipping.
Then fast-forward production `main` to that same SHA. Its webhook adds `controlclaw-base` to the
ready image without rebuilding. If `main` has no matching candidate, the job builds one first.

Promotion checks the current `main` tip again. A commit that only exists on `next` never becomes
live, and production boxes always pull `main`. The previous live image keeps its label for
rollback; ops receives the image id, commit, build duration and rollback command by email.
See [`docs/ops/base-image.md`](../../../../docs/ops/base-image.md) for the host release steps,
retention and forced rebuilds, and [`new-agent-speed.md`](new-agent-speed.md) for the build's
verification and scrub checks.

## Files

| Path | Role |
| --- | --- |
| `../controlclaw-ansible/roles/controlclaw/tasks/openclaw.yml` | Install, configure, unit |
| `../controlclaw-ansible/roles/controlclaw/tasks/user.yml` | sudoers for the unit |
| `../controlclaw-ansible/roles/controlclaw/defaults/main.yml` | `nodejs_version`, `openclaw_gateway_port` |
| `rust/bins/vm-agent/src/platform/openclaw.rs` | `/start`, `/stop`, `/restart`, `/status` |
| `rust/bins/vm-agent/src/boxside/logs.rs` | `/logs`, `/logs/stream` (see `agent-logs.md`) |
| `rust/bins/vm-agent/src/boxside/access.rs` | The browser login shim (see `agent-access.md`) |
| `app/(vm)/rpc/vm.rpc.ts` | `openAgent` |
| `app/(agents)/components/AgentLiveCard.tsx` | The **Chat** button (opens the agent) |
| `app/(agents)/components/AgentsList.tsx` | The settle poll |
| `scripts/build-base-image.sh` | Builds the base image snapshot |
| `app/(vm)/lib/hetzner.ts` | `resolveBaseImage` |

## Testing it

The ansible repo must be pushed to `madarco/controlclaw-ansible-test@main` before a box will pick
up any change, and `scripts/deploy-vm-agent.sh` must be re-run (and its output committed in the
ansible repo) after any vm-agent change.

On the box:

```bash
node --version                      # >= 24.16
openclaw --version
systemctl is-active openclaw        # active
curl -sI http://127.0.0.1:18789     # answers
sudo -u controlclaw sudo -n systemctl restart openclaw   # the sudoers path
```

In the console: the card should read **OpenClaw running**, Stop should flip it to stopped, and
Start should bring it back.

The card also self-corrects: a box reports `running` about 75 seconds before the gateway is up, so
the console keeps re-probing a freshly-running box (for five minutes) until OpenClaw reports
active. Stopping OpenClaw yourself cancels that, so the console never argues with an explicit
choice.

`ansible.cfg` enables the `profile_tasks` callback, so every provision ends with a ranked list of
task durations in `/var/log/cloud-init-output.log`. Check it before optimising anything —
cloud-init's own `analyze blame` attributes the entire run to one `config-scripts_user` bucket.
