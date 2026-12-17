# Private cloud

A self-hosted console (`SELF_HOSTED=true`) can create agents in Docker: on the machine the console
runs on, or on another server it reaches over SSH. **Private cloud** (`/settings/private-cloud`, in
the sidebar under Firewall) is where those servers are added and checked. Owners and admins only.
The page was called Docker servers; `/settings/docker-servers` redirects to it.

New agent then creates agents on them ([`docker-agents.md`](docker-agents.md)), from release
1.57.0 on amd64 servers, and on arm64 servers once the release's image has an arm64 build. The plan is
[`docs/plans/docker-provider.md`](../../../../docs/plans/docker-provider.md).

ControlClaw's cloud never offers it (owner, 2026-12-03): the page answers 404 there, the tools are on
no surface, and the procedures refuse. `DOCKER_AGENTS_ENABLED=false` turns it off on a self-hosted
console too; there, removing a host still works, so turning it off does not strand the console's
keys to those servers.

## What a Docker host gives away

- **It is root on that machine.** Using Docker, through the `docker` group or its socket, is the same
  as being root there. Use a machine for agents only.
- **Agents on one server share its kernel.** At Hetzner each agent is its own VM. On a Docker server
  every agent, its firewall and ControlClaw's agents run on one kernel. A container escape, or a
  flaw in ControlClaw's agent there, reaches every agent on that server and the firewall's secrets.
  To keep agents apart from each other, use one server per agent, or Hetzner.

The page says both in one line above the list. Learn more opens the longer version. New agent does
not repeat them.

## The page

From the top:

- **The servers.** One row each: the name (and `user@address` for a server over SSH), Ready, Needs
  attention or Not checked yet, how many agents run there, and its architecture. Check and Remove sit
  on the right. A problem shows under the row in one sentence, with what to do. Details, closed by
  default, lists the connection, the SSH key (with Compare again), Docker and Compose versions, the
  box image and what it is built for, the room left for firewalls, and on Docker Desktop its memory.
- **Agent addresses.** One line per server ("Agents open at name.localhost on this computer") and
  Change, which opens the four choices (below). A server over SSH shows here once its key is trusted.
- **The certificate notice**, at the top of Agent addresses, only when this browser cannot open an
  agent's `.localhost` pages: `controlclaw console trust-ca`, or Download certificate. The page asks
  one agent's `.localhost` name (as the agent pages do, `PagesTrustCheck.tsx`), so the notice needs an
  agent on This machine under Only this computer. With no such agent it never shows.
- **Remote access** with Tailscale ([`tailscale.md`](tailscale.md)), when This machine is on the list
  and the console runs in its container.
- **Add a server** is a dialog in two steps: the name, address, port and user, then Next makes the
  console's key and shows the lines to run on the server; step 2 shows the key the server shows, to
  compare and trust. A server whose key is not trusted yet stays on the list with Trust its key.
- The empty page offers Add this machine and Add a server over SSH. With servers on the list and no
  This machine, Add this machine is next to Add a server.

The **Agents page** says where the agents run, from the servers' names: "They run on This machine
and Office Mac mini. Private cloud →". Only on a self-hosted console whose agents all run in Docker
(with one at Hetzner the line would be wrong for it); the link only for owners and admins.

## This machine

**Add this machine** adds the console's own Docker, on the page only (an owner or admin presses
it). It is whatever the console's `DOCKER_HOST` names, or `unix:///var/run/docker.sock`: a socket, or
`tcp://` with `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH`, which are passed on. An `ssh://`
`DOCKER_HOST` is refused: add that server on Private cloud, so its key is pinned.

- The console on the host: the user it runs as must be in the `docker` group.
- The console in a container: mount `/var/run/docker.sock` into it. That gives the console root on
  the host.

## A server over SSH

1. **Add a server**: a name, the address, the SSH port and a user (`controlclaw` by default; root is
   refused). Next makes an Ed25519 key pair for it and adds the server to the list. The private key
   is kept encrypted with `SECRETS_ENCRYPTION_KEY` and never shown.
2. **On the server, as root**, run the two lines the dialog shows:

   ```
   sudo useradd -m -G docker -p '*' controlclaw
   echo 'restrict,command="docker system dial-stdio" ssh-ed25519 AAAA… controlclaw-console-…' | sudo -H -u controlclaw sh -c '…>> ~/.ssh/authorized_keys…'
   ```

   `restrict,command="docker system dial-stdio"` means the key can only talk to Docker's API: no
   shell, no files, no port forwarding. `-p '*'` unlocks the account without a password: `useradd`
   leaves it locked, and an sshd that runs without PAM refuses a locked account.
3. **Trust its key** (step 2, Next). The console reads the key the server shows (`ssh-keyscan`) and
   shows its fingerprint, with the command that prints the same one on the server
   (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). Compare them, then press **They match,
   trust this key**. The console reads the key again and trusts it only if the fingerprint is
   still the one you compared.
4. **Check.** The console checks the server at once (below).

Closing the dialog after step 1 keeps the server on the list, with Trust its key.

### Every connection

The console runs the `docker` CLI with `DOCKER_HOST=ssh://user@address:port`. For each use it makes
a folder only it can read (`cc-docker-<pid>-*`, in `/tmp`), with the key, the trusted host key as the only
known one, and an ssh config: `StrictHostKeyChecking yes`, `BatchMode yes`, a 10 s connect timeout,
keep-alives every 15 s, and one shared connection (`ControlMaster`) for all the calls.

- **It fails closed.** `docker` runs with a `PATH` that holds only the folder's `ssh` (the real one
  with these settings) and a link to `docker`, so no other `ssh` can be found. Before the first call
  the console runs that `ssh` once; if it cannot (the folder is on a mount with `noexec`), the call
  is refused: "The console cannot run its SSH settings from /tmp". Set `CC_DOCKER_SSH_DIR` to a
  folder on a mount that runs programs. Keep its path short: the connection's socket goes in it.
  `docker` must be Docker's own program: a script (such as podman's `docker` shim) cannot find what
  it calls on that `PATH`, and is refused with a sentence.
- **It is removed** when the calls end, when the console exits or gets SIGTERM or SIGINT, and, after
  a crash or a kill -9, at the next start: the `cc-docker-*` folders of the console's OS user whose
  process is gone. Another console process of the same user keeps its own.

**A changed host key** is refused, and nothing runs: "The SSH key of … changed since it was trusted".
Open the server's Details, press Compare again, check the key on the server, and trust it again.

## The check

**Check** connects and looks for what agents will need:

| Checked | Why |
| --- | --- |
| Docker 28 or later on the host | the agents' network needs `gateway_mode_ipv4: isolated` |
| Not rootless | the same |
| Linux containers on amd64 or arm64 | the box image is built for those two |
| The box image a create would use has a build for the server's architecture | read from the registry (`docker manifest inspect`, no pull); an arm64 server whose image has none is "not ready", with the reason ([`docker-agents.md`](docker-agents.md)). Details names the image and its platforms |
| Docker Compose 2.24.4 or later **on the console's machine** | Compose runs where the `docker` CLI runs, also for a server over SSH |
| Free networks in `172.31.0.0/16` | each organization's firewall takes two /24s |

The result is kept on the host and shown on its row: Ready, or Needs attention with what is wrong in
a sentence. On Docker Desktop, Details adds the memory of Desktop's virtual machine, which every agent
there shares (New agent does not show it). An arm64 server whose image has no arm64 build says: "The box image has no arm64 build
yet, so agents can't start here. Use an amd64 server, or wait for a release with an arm64 build." (A
check stored before keeps its older sentence until it runs again.)

## Agents' pages: names and the front proxy

Each agent serves its own pages (Open, Screen, Files, sign-in) at its own name, with its own key and
certificate, as at Hetzner. One Docker host holds many agents, and only one program can have the
host's ports 80 and 443. So the console runs one small proxy per host, the **front proxy**, and
**Agent addresses**, Change, sets how the agents on each server are named:

| Choice | Names | Needs |
| --- | --- | --- |
| Only this computer (This machine only) | `<agent>.localhost` | port 443 free on this machine's 127.0.0.1, and the console's certificate authority trusted here once (`controlclaw console trust-ca`) |
| Your domain | `<agent>.agents.example.com` | a wildcard record `*.agents.example.com A <the server's address>`, ports 80 and 443 open |
| sslip.io, for a quick try | `<agent>.203-0-113-7.sslip.io` | the server's public IPv4 address, ports 80 and 443 open to the internet |
| No address | none | nothing; the agents have no pages |

The dialog shows only the chosen one's explanation. When it changes, it says that agents already
there keep their address, or, for No address, that they lose their pages.

- **An agent keeps its name.** The setting is for new agents. An agent's name is on its row from
  the day it is created (`vm.domain_suffix`), as at Hetzner. With No address it is named
  under `.internal`, which is never routed, also after the host gets a public address. That goes
  for the organization's firewall too, which is made once: made under No address, its own
  pages (Logs, Doctor, Website logins) have no address until it is deleted with its agents and
  made again.
  `VM_DOMAIN_SUFFIX` plays no part on a Docker host.
- **Names the proxy cannot route are refused.** An agent name such as `my--bot` (two hyphens after
  the first two characters) or `bot-` (a hyphen at the end) is allowed at Hetzner but refused for a
  create on a host with sslip.io or a domain, before anything is made: it would have no pages. The
  check covers the widget site's address too (`sandbox.<name>.<suffix>`, 8 characters longer), and
  the name `sandbox` itself is refused on every Docker host: it is the first part of every agent's
  widget address, and an agent of that name could claim another agent's widget address once the
  host's domain is changed to one under that agent's name.
- **sslip.io is shared.** Let's Encrypt's weekly limit for `sslip.io` is shared with everyone who uses
  it, so a new agent may wait for its certificate (Caddy then tries ZeroSSL). The browser treats
  every `sslip.io` name as one site. Use your own domain for real use.
- **No address** (a laptop, a machine on your network only): no front proxy runs and ports
  80 and 443 stay free. The console still reaches each agent through its firewall. To open an
  agent's pages from your own devices, turn on Tailscale Serve on that agent.
- **Only this machine** (the default the first run sets on a console with nothing public): the front
  proxy publishes `127.0.0.1:443` alone, no port 80 and nothing on the network. Each box's
  certificate comes from the console's pages CA, which can sign names under `.localhost` only and no
  address, and needs no ACME email. The console renews them daily when within 90 days of their end
  (the `docker-certs` job). A server over SSH cannot pick it: `.localhost` reaches only the machine
  the browser runs on. Details: [`docker-agents.md`](docker-agents.md#a-console-with-nothing-public).
- **Between Only this machine and a public name** (sslip.io or a domain), the setting is refused while
  agents of the other kind are on the host, with their names: the front proxy serves `.localhost` names
  on loopback only, or public names on the network, never both. A proxy on the network never routes a
  `.localhost` name, so an agent named for this machine cannot be reached from the network by naming
  it in SNI.
- **Changing to No address** removes the front proxy at once, so every agent's public pages
  on that host stop.

### What the front proxy does

- **443 by SNI, as TLS passthrough.** It reads the name in the TLS hello and passes the bytes to
  that agent. It holds no key and sees no page. Each agent's Caddy has its own certificate.
- **80 by Host**, so Let's Encrypt's HTTP-01 check reaches the agent that asked for the
  certificate. Everything else on 80 gets the agent's own redirect to HTTPS.
- **An unknown name is refused** on both ports (443: the connection is closed; 80: 404). There is
  no default agent.
- **Each agent has two names:** its own and `sandbox.<its name>`, where OpenClaw's widgets run in a
  site of their own (the role's widget sandbox, on by default). Both go to the same agent, which
  asks for a certificate for each. The firewall has one.
  - With sslip.io both names resolve by themselves.
  - With your domain, the wildcard `*.agents.example.com` covers one level only, so it does not
    cover `sandbox.atlas.agents.example.com`. Add a record for each agent's sandbox name (or
    `*.atlas.agents.example.com`). Without it everything else works and widgets do not load. A
    sandbox name one level down (`sandbox-atlas`) would need a change to the role.
- **Names come from the console's rows only**, addresses from the containers this console labelled.
  A container without a row, a name two boxes claim, an address outside the agents' networks, a
  name that is not plain ASCII (no IDN, no `xn--`), a name under `.internal` (an agent made while the
  host had no public address): not routed. The console writes the whole config
  again with `syncFrontProxyRoutes(hostId)`, which an agent's create and teardown call (see
  "When the console syncs it" below).
- **A reload drops nothing.** The new config is checked with `haproxy -c` first (before the first
  start too, by a throwaway run of the same image). The old process keeps its open connections
  (noVNC, terminals) for up to an hour while the new one takes new ones. Nothing is reloaded when
  the config is the one last loaded; a sync that stopped before the reload is reloaded by the next.

### Why it cannot join two organizations

The front proxy is the only container on every organization's internal agents network. It sits at
the last address of each (`.254` of the /24), and the agents' UFW lets 80 and 443 in from that
address only. It must not become a way from one organization's agents to another's:

- It loads the config that refuses a network before it joins that network, so it is never on a
  network its running config lets in. The source rule names every agents network of this console
  on the host, joined or not.
- It serves only connections that arrived through the host's published ports, on its own front
  network. A connection from an agents network is refused before any name is read, so an agent
  cannot name another organization's agent to it.
- It does not route: IP forwarding is off in its container, and reverse-path filtering is on.
- The live test checks each of these from a container with `NET_ADMIN` on one organization's
  network: naming the other's agent to the proxy, routing to the proxy's front address, routing to
  the other network through the proxy. All three fail.

### What it runs as

HAProxy 3.2 (the official Alpine image, pinned by digest), the same as our proxy box at Hetzner
(`docs/infrastructure.md`, The proxy box). It listens on 8080 and 8443 inside the container, which
the host publishes as 80 and 443, so it runs as the unprivileged `haproxy` user with every
capability dropped, `no-new-privileges`, a read-only root, 256 MB and 256 processes. Its config is
on its own volume. Its container, network and volume are `cc-<install8>-frontproxy`,
`cc-<install8>-front` and `cc-<install8>-frontproxy`, labelled with `bot.controlclaw.role=frontproxy`
(the labels are the one table in `docker-box.ts`)
and this console's install. The console removes them when no agent is left on the host. A hash of how it is run (the image pin,
the flags) is a label on the container: when a newer console runs it differently, the next sync
replaces it, and its open connections end.

### One console per server

Two consoles on one host would both want 80 and 443. When another console's front proxy is on the
host, the console refuses with: "This Docker server's ports 80 and 443 are used by another
ControlClaw console. Use one console per server." It never touches the other console's objects:
everything it reads or removes carries its own install label. When something that is not a console
holds 80 or 443, it says the ports are taken.

### When the console syncs it

`syncFrontProxyRoutes(hostId)` reads the rows and the host, and writes the whole state again. It is
called after an agent's container has started (its address is known then) and after a box is
removed. When a box is torn down, the order is: remove the box's container, sync (the proxy leaves
the organization's agents network when no box is left on it), then remove the organization's
networks. A network the proxy is still on cannot be removed. When that sync fails, Docker refuses
the agents network and both are kept, whole. Every later sync (the periodic one too) removes an
organization's networks once no box of this console is on them and no row of that organization is
left on the host, whatever left them there: a failed sync, a firewall's row still there during its
own sync, or one removal that failed.

- A box that is turned off keeps its route, at the fixed address it was created with: it answers
  again when it is turned on, with no sync in between.
- A host where no choice was made yet (every host added before this setting) counts as **No public
  address**: no front proxy runs there until an owner picks sslip.io or a domain.
- Add each server once. Two entries for one Docker (This machine and the same server over SSH)
  share one front proxy and each applies its own setting to it.
- One sync runs at a time per host in the console's process. Two console processes on one database
  are not kept apart; a self-hosted console is one process.
- Every ten minutes the console's own scheduler (`docker-front-proxy`, with `JOBS_RUNNER=local`)
  syncs each host again, so a sync that failed in a create, a delete or a setting change is retried.
- A failed sync is logged and the next one puts it right: each sync starts from the rows, not from
  what the last one did.

## For agents and connected apps

The tools, on a self-hosted console only:

| Tool | WebMCP | Public MCP | Agents' MCP |
| --- | --- | --- | --- |
| `docker_hosts_list` | yes | yes | no |
| `docker_host_add_ssh` | yes | yes | a request a person approves |
| `docker_host_scan_key` | yes | yes | no |
| `docker_host_check` | yes | yes | no |
| `docker_host_set_public_names` | yes | yes | no |
| `docker_host_remove` | yes | yes | no |
| `docker_host_trust_key` | answers with the page | no | no |
| `docker_host_add_local` | answers with the page | no | no |

Trusting a key is a person's, after comparing the fingerprint with the one the server prints: a
model could otherwise add an address, read its key and trust it in three calls. Adding this machine
gives the console root on it, so it is a person's too. Each tool answers what comes next: the setup
lines, the fingerprint, the check's result.

## What the console needs on its own machine

`docker` with the Compose plugin, `ssh`, `ssh-keyscan` and `ssh-keygen` (OpenSSH's client). The
check names the one that is missing.

## Removing

**Remove** forgets the server and the console's key for it. Nothing on the server changes and no
agent is deleted: take the key out of the user's `authorized_keys` there yourself. A server with
boxes on it cannot be removed. When it is gone for good, the dialog's checkbox also forgets the agents
and the firewall that were on it ([`docker-agents.md`](docker-agents.md)).

## Standalone parity

None. A standalone firewall's panel has no Private cloud page: the firewall is itself the machine,
and `controlclaw up --all` already gives it its agent in Docker (plan §16).

## Code

- `app/(vm)/lib/docker/docker-target.ts`: the SSH files, host keys, versions, free subnets, the error
  sentences (unit tested).
- `app/(vm)/lib/docker/docker-target.server.ts`: `DockerTarget` for this machine and over SSH, the
  check, `ssh-keyscan` and `ssh-keygen`.
- `app/(vm)/lib/docker/docker-hosts.server.ts`: the `docker_host` table's rows; `docker-hosts.rpc.ts`
  and `docker-hosts.tools.ts`.
- `app/(vm)/components/PrivateCloudPage.tsx` (the page), `AddServerDialog.tsx`,
  `AgentAddressesDialog.tsx`, `PrivateCloudParts.tsx`; `app/(tailscale)/components/RemoteAccessSection.tsx`.
  Every state is at `/demo/private-cloud` (the dialogs one at a time, from the buttons at the top).
  The design: `theme/Private Cloud.html` (PR 912).
- `lib/docker-agents.ts`: the switch.
- `app/(vm)/lib/docker/front-proxy.ts`: the front proxy's config from the routes, the names and
  addresses it accepts (unit tested, also with `haproxy -c`); `front-proxy.server.ts`:
  `syncFrontProxyRoutes(hostId)`, the container, its networks, the reload and the removal;
  `fake-docker.testkit.ts`: the fake Docker the DB tests share.
- `app/(vm)/lib/docker/ssh-folders.server.ts`: where the connection folders go, removed on exit and
  swept at start-up (`instrumentation.ts`).
- Tests: `docker-target.test.ts` (unit), `docker-hosts.tools.test.ts` (each tool's answer and
  surfaces), `ssh-wrapper.test.ts` (fails closed; its header has the noexec run), and
  `docker-hosts.e2e.test.ts` (DB; with `DOCKER_E2E_SSH=host:port` it also trusts a real sshd's key),
  `front-proxy.e2e.test.ts` (DB and Docker, with `DOCKER_E2E_FRONT_PROXY=1`: two organizations'
  stand-in agents, the isolation probes, a reload under load, a second console; its header has the
  run with Let's Encrypt staging on a server over SSH).
