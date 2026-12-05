# Quickstart: the ControlClaw console in Docker, with agents on the same machine

`controlclaw console up` starts a self-hosted ControlClaw console in a container. The console then
creates your organization's firewall and your agents as containers next to it, on the same Docker.
One machine runs everything: a Linux server, or a Mac mini with Docker Desktop.

This is the console, not the standalone firewall. For the firewall with an OpenClaw you run
yourself, see [quickstart-docker.md](quickstart-docker.md). What a self-hosted console is, and what it
leaves out (payment, included AI): [`self-hosted.md`](../../apps/saas/docs/features/self-hosted.md).

## What you need

- Docker 28 or newer with Compose 2.24.4 or newer, run as root: Docker Engine on Linux, or Docker
  Desktop. Rootless Docker is refused: the agents' networks need the real one.
- Your user must be able to use Docker: on Linux, the `docker` group (which can do what root does);
  Docker Desktop needs nothing.
- Node 22 or newer, for `npx`.
- Nothing public. With no public address, agents on this machine call the console back on a name
  only they can reach, and their pages are at `https://<agent>.localhost` on this machine (section 2).
  A public https address is needed only for agents on other servers, or to open the console from
  elsewhere.
- About 4 GB of memory per agent, 2 GB for the firewall, and 10 GB of disk for the box image.
- An amd64 or arm64 machine. The box image is built for both from the release that added arm64
  ([`docker-agents.md`](../../apps/saas/docs/features/docker-agents.md)).

## 1. Start it

```bash
npx controlclaw console up
```

It pulls the console's image of the CLI's version (`ghcr.io/madarco/controlclaw-console:<version>`),
starts it, waits until it answers, and prints:

```text
Starting the console (ghcr.io/madarco/controlclaw-console:0.16.0)
The console is up: http://localhost:3000
First run: open http://localhost:3000/setup#token=…
  The token works once and only until the console restarts.
Nothing is published: agents on this machine call the console back at https://console.controlclaw.internal, a name only they can reach, and their pages are at https://<agent>.localhost on this machine.
  Agents on another server over SSH need a public address: console up --public-url https://<a name of yours>, or --quick-tunnel to try it.
Next: open the console and create your first agent.
Trust the console's certificate authority so https://<agent>.localhost opens in your browser? [Y/n]
```

At the first start with nothing public, it asks to trust the console's certificate authority, for
the agents' `.localhost` pages, and runs `trust-ca` (below) on yes. `--yes` answers yes, and
`--no-trust-ca` skips the question. It does not ask when stdin is not a terminal, or when this
machine trusts the authority already. If you answer no, the agent's page in the console says when
your browser cannot open its pages, with the command and the file to download.

The setup link is printed only in your terminal: whoever has it can create the first account. Open
it, then type your name, email, a password and the organization's name. The console then adds this
machine as a Docker server and opens New agent on it (section 3). The token is in the link;
if you open `/setup` without it, `controlclaw console logs | grep setup` shows it.

Options, each kept for the next `console up` until you change it:

| Option | What it does |
| --- | --- |
| `--public-url https://console.example.com` | The address boxes call the console back at (below). |
| `--quick-tunnel` | A Cloudflare quick tunnel gives the console that address. For trying it. |
| `--port 3000` | The port on this machine. |
| `--listen 192.168.1.10` | Publish the port on that address instead of 127.0.0.1, to open the console from other machines of your network. It is plain HTTP, and Docker's published ports pass by the machine's own firewall (UFW): `console up` warns. Use it on a network you trust, or put HTTPS in front. |
| `--acme-email <address>` | The address the agents' certificates are registered with. |
| `--image <image>` | Another image, such as one you built (`scripts/console-image/build.sh --load`). Kept until another `--image`; without it each CLI starts the image of its own version. |

`--acme-email <address>` is needed before an agent with public pages (sslip.io or your domain): its
certificate is registered with it (`ACME_EMAIL`). Agents with `.localhost` pages need none.

`DOCKER_BOX_IMAGE`, `DOCKER_AGENTS_ENABLED`, `SMTP_URL`, `MAIL_FROM` and `GITHUB_TOKEN` set in the
shell that runs `console up` are passed to the console and kept for the next runs (a new value
replaces the old one)
([`docker-agents.md`](../../apps/saas/docs/features/docker-agents.md), [`self-hosted.md`](../../apps/saas/docs/features/self-hosted.md)).

## 2. The address boxes call back

Every box (the firewall and each agent) calls the console: to register, to say it is ready, for its
settings. It is given that address when it is created and keeps it. There are two ways.

### Nothing public (the default)

With no `--public-url` and no `--quick-tunnel`, nothing listens on your network or the internet:

- **The callback.** Boxes on this machine call `https://console.controlclaw.internal`. That name is
  added to each box's own `/etc/hosts`, pointing at a small relay container the console makes: the
  same HAProxy image as the front proxy, on the organization's `outside` network and on the
  console's own network, publishing nothing. It answers only that name and only the paths boxes
  call (`/api/vm-agent/`, `/api/mcp/agent`), and passes them to the console. The console itself never
  joins the boxes' networks.
- **Its certificate** comes from a certificate authority the console made at its first start, kept
  in its volume (`/data/ca`). That authority can sign `console.controlclaw.internal` and nothing
  else, no other name and no IP address: a name constraint in the authority itself, which the
  boxes' software checks again and refuses without. Boxes trust it for that one name; your machine
  does not need to.
- **Only agents on this machine** can use it. An agent on a server over SSH still needs a public
  address, and the console refuses to create one without it.
- **Your links** (invitations, sign-in emails) use `http://localhost:<port>` and work on this
  machine only.

The agents' pages are separate (section 4).

### A public address

Give the console a public https name when agents run on other servers, or to open it from
elsewhere. Boxes created after that call the public address; boxes made before keep the private one,
which keeps working while the console runs here.

- **https, with a certificate from a public authority.** The vm-agent and the firewall trust only
  the public authorities built into them, not your machine's.
- **a public name, on port 443.** The firewall passes an agent's calls to the console only to a
  public address on 443.
- **the same for as long as the boxes live.**

| Way | Notes |
| --- | --- |
| A Cloudflare tunnel with your own domain | `cloudflared` with a tunnel token, a route from `console.example.com` to `http://localhost:3000`. No open port. Then `--public-url https://console.example.com`. |
| Tailscale Funnel | `tailscale funnel 3000` gives `https://<machine>.<tailnet>.ts.net`. Then `--public-url` with it. |
| A reverse proxy on a server with a public address | Caddy or nginx with a certificate, to this port. |
| `--quick-tunnel` | No account. The address changes whenever the tunnel starts again: a restart of Docker or of the machine, or `console down --purge`. Boxes made before can then no longer reach the console: delete them and create them again. `console status` and `console up` say when it changed, and `console up` gives the new address to new boxes. For trying it only. |

With `--quick-tunnel` the whole console is on the internet at the tunnel's address: `/setup` (which
needs the token), the sign-in page and its APIs. Cloudflare's servers and the `cloudflared` container
see every request in clear, sessions and passwords included. `cloudflared` is pinned by its image's
digest. `console up` says this when it starts the tunnel.

Through any of these, the console's sign-in page is on the internet. That is the same as a console on
a server. Until the first account exists, only someone with the setup token can create one.

The console's own links (invitations, sign-in and reset emails, `BETTER_AUTH_URL`) use
`--public-url` when there is one, so they work for people on other machines: open the console at
that address. With `--quick-tunnel` or no public address they use `http://localhost:<port>`, which
works on this machine only.

## 3. Agents

After the setup the console has already added **This machine** as a Docker server, named its agents
`<agent>.localhost` when it has no public address (**Only this machine**), and checked it. The next
page opens New agent on it. Skip it, and the same is in **Settings → Docker servers**.

1. **Settings → Docker servers → This machine**: "Ready for agents" (setup ran the check).
2. Under **Agents' pages**, how agents are named ([`docker-servers.md`](../../apps/saas/docs/features/docker-servers.md)):
   - **Only this machine**: `<agent>.localhost`, for a browser on this machine (section 4);
   - a machine with a public IPv4 address and ports 80 and 443 open: **The server's address, with
     sslip.io**, or your domain;
   - **No public address**: no pages at all.

   Pick sslip.io or a domain only when ports 80 and 443 are really open from the internet (a cloud
   firewall in front of the server counts). Otherwise each agent gets no certificate, its pages do
   not open, and the firewall cannot reach it either: its card reads "Needs help · Its firewall
   hasn't reached it". The setting is for new agents only.
3. **New agent**, Where it runs: **This machine**. The first one pulls the box image (about 3.5 GB),
   then creates the organization's firewall and the agent. Each takes a few minutes to set up.

The console reaches each box through Docker (`docker exec`), so Doctor, the health check, Stop,
Start, memory and Update work without the agents' pages.

## What the Docker socket gives away

The console's container has `/var/run/docker.sock`. Using Docker through it is the same as being
root on this machine (or, with Docker Desktop, in its VM): whoever controls the console controls the
machine. That is what lets it create the agents. Use a machine for agents only, and keep the console's
address and its accounts as safe as a root password. Agents on one machine share its kernel
([`docker-servers.md`](../../apps/saas/docs/features/docker-servers.md#what-a-docker-host-gives-away)).

Inside the container the console runs as its own user (uid 10001), which is given the socket's group.

## Stopping, starting, removing

| Command | The console | Its data | The firewall and agents |
| --- | --- | --- | --- |
| `docker restart controlclaw-console-console-1` | restarts | kept | keep running; the console finds them again |
| `controlclaw console down` | removed | kept (volume `controlclaw-console-data`) | keep running, with no console to report to; they find it again after `console up`, at the same address |
| `controlclaw console down --purge` | removed | deleted | stops the console and reads its database: refused while it still manages any agent or firewall, on this machine, a server over SSH or at Hetzner, or when the database cannot be read (the console is then started again). Delete the agents in the console first. `--force` asks nothing and leaves them running with nobody to manage them. It also removes the console relay. If `trust-ca` was run, it says that this machine still trusts the purged console's authority, and to run `untrust-ca` |
| `controlclaw console up` | started again, a newer image when the CLI is newer | kept | |

**One console per data volume.** The console holds a lock on its volume for as long as it runs. A
second container started on the same volume is refused. After an unclean stop (`docker kill`, the
machine losing power) the lock goes with the process, and the next start goes on as usual.

`console down` leaves the agents running on purpose: stopping the console must not stop the agents
from working. To stop them too, stop each agent in the console first.

With `--quick-tunnel`, `console down` leaves the tunnel running, so its address stays the one the
boxes call. `console down --purge`, or a restart of Docker or of the machine, starts it again with a
new address: the boxes made before cannot reach the console after that. With your own address
nothing changes.

`controlclaw console status` shows the console, its address, and the containers it made.
`controlclaw console logs [--follow]` shows its log. The log has the setup token while there is no
account: keep it to yourself.

## Confirmation codes

The firewall on this machine asks for no confirmation codes: the console holds this machine's Docker
socket, so a code would protect nothing. Changes to rules, channels, logins and the firewall apply at
once, and Activity says that no code was needed. The firewall decides this from its own image. See
[`self-hosted.md`](../../apps/saas/docs/features/self-hosted.md#confirmation-codes-and-the-recovery-key).
The recovery key is asked for only when backups are turned on, since a Docker agent has no encrypted
disk.

## What is kept where

- **The data volume** `controlclaw-console-data` (`/data` in the container): the database (PGlite,
  `/data/db`, with its nightly backups in `/data/db-backups`), and the console's two secrets in
  `/data/secrets.env`, made on the first start when not given: `BETTER_AUTH_SECRET` (sessions) and
  `SECRETS_ENCRYPTION_KEY` (every secret the console stores). Lose the volume and the console cannot
  manage its agents again. Back it up with the agents stopped, or copy the nightly backup.
- **The CLI's folder** (`~/.config/controlclaw/console`, or `/etc/controlclaw/console` as root): the
  Compose file, `console.env` and `console.json`. Both hold what you passed through from the shell,
  such as `SMTP_URL` with its password and `GITHUB_TOKEN`: they are readable by you alone (0600).
  Run every `console` command as the same user (with sudo, or without): another user has no record
  of the console, and `console up` refuses rather than start it again under a new install id.
  Values are written in single quotes, taken as they are (a `$` or a `#` in a password stays). A value
  with a single quote or a line break is refused.
- **The certificate authorities** (`/data/ca`, owner only): the callback's and the pages', with their
  keys, and the relay's certificate. A new volume means new authorities: the old boxes' callback and
  the trust `trust-ca` added no longer match.
- **The install id** (`CC_INSTALL_ID`): the label on every container the console makes. It is in
  `console.json` and in the volume (`/data/install-id`), and the console refuses to start with
  another one.
- The image holds no secret. `BETTER_AUTH_SECRET` and `SECRETS_ENCRYPTION_KEY` given in the
  environment on the first start are the ones kept in the file; given later, they override it.

## 4. Agents' pages on this machine

With **Only this machine**, an agent's pages (Chat, Screen, Files) are at `https://<agent>.localhost`
and its widget site at `https://sandbox.<agent>.localhost`. The firewall's own pages are at
`https://<firewall>.localhost`.

- **The front proxy** publishes `127.0.0.1:443` only, no port 80 and nothing on your network. Port 443
  on this machine's loopback must be free. The check of This machine tries it before the first agent:
  when another program holds it (a local dev proxy that answers every `*.localhost` name, for
  example), the welcome page, the Docker server's card, the agent's page and Problems say so, and
  Chat, Screen and Files stay off rather than open the other program's page. Stop that program
  (`sudo lsof -nP -iTCP:443 -sTCP:LISTEN` names it), then press **Check again**.
- **The certificates** come from the console's second certificate authority, which can sign names
  under `.localhost` only, and no IP address. Each box gets a certificate for its own names when it
  is created, valid 397 days, and the console renews it 90 days before its end. The authority's key
  stays in the console's volume; each box holds only its own key.
- **Trust the authority once** on this machine:

  ```bash
  npx controlclaw console trust-ca
  ```

  - **macOS:** adds it to your login keychain, trusted for websites only (macOS asks for your
    password). It then has the console sign a test certificate for another name, inside the
    console's container, and checks that macOS refuses it. If macOS accepted it, the trust is taken
    back and the command fails.
  - **Linux:** adds it to your browsers' store (`~/.pki/nssdb`, for Chrome and Chromium; it needs
    `certutil`, in `libnss3-tools`). With `sudo`, it goes in the system's store instead
    (`/usr/local/share/ca-certificates`), for curl and other tools. Firefox has its own store: import
    the file it names under Settings, Certificates, Authorities.
  - Or download it from the console (Docker servers, Only this machine) and add it yourself.

  `controlclaw console untrust-ca` takes back what `trust-ca` added, from the same place.
- **Names under `.localhost`** reach this machine in Chrome, Firefox and Safari on macOS 26. A
  system that does not send them to itself needs a line per agent in `/etc/hosts`, such as
  `127.0.0.1 atlas.localhost sandbox.atlas.localhost`. `trust-ca` checks this on macOS and says so.
- **From other machines** nothing of this works: they do not trust the authority, do not resolve the
  names, and the proxy listens on loopback only. Turn on Remote access with Tailscale (Settings,
  Docker servers) to open the console and the agents' pages from your other devices, at `ts.net`
  names with Let's Encrypt certificates
  ([`tailscale.md`](../../apps/saas/docs/features/tailscale.md#remote-access-to-a-console-on-one-machine)).

### What trusting it means

The authority's key is in the console's volume. Someone who has that volume, or controls the
console, can sign a certificate for any name under `.localhost` that your browser trusts. They cannot
sign one for any other site or address: Chrome, Firefox and Safari (SecTrust) refuse a certificate
outside the authority's name constraint, which was checked before this shipped. Whoever controls the
console already controls this machine (the Docker socket), so that adds nothing.

## macOS

The console's commands use only `docker` and `docker compose`, and keep their files in your home
folder, so they work the same on a Mac with Docker Desktop. Agents need the arm64 box image (above).
Docker Desktop must let containers use the default socket (Settings → Advanced, "Allow the default
Docker socket to be used", on by default).

## Known problems

- **Chat on an agent with no pages** (Agents' pages: No public address) does nothing when pressed.

## Building the image yourself

`scripts/console-image/build.sh` runs on Linux and on macOS (its bash 3.2 and BSD tools).

```bash
scripts/console-image/build.sh --load                  # controlclaw-console:dev, this machine's platform
npx controlclaw console up --image controlclaw-console:dev --quick-tunnel
```

The image is built from the open source edition of the console: the private paths are removed and
the build refuses a tree that has one (`apps/saas/docker/check-open.mjs`).
