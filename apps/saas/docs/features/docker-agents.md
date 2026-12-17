# Agents in Docker

A self-hosted console (`SELF_HOSTED=true`) can create agents as containers on a Docker host:
the machine the console runs on, or a server it reaches over SSH. Add and check the host first
on **Private cloud** ([`private-cloud.md`](private-cloud.md)).

They are full agents: the same Ansible role builds them as builds a box at Hetzner, so Screen,
Doctor, templates, backups and updates work as they do there. The plan is
[`docs/plans/docker-provider.md`](../../../../docs/plans/docker-provider.md).

ControlClaw's cloud never offers it (owner, 2026-12-03). There, the dialog does not ask for Docker
hosts at all, and `createAgent` refuses a Docker host. No cloud row has `provider: "docker"`.

## Which image, and where it runs

Creating agents in Docker is on for every self-hosted console with Docker on (from release 1.57.0;
`DOCKER_AGENTS_ENABLED=false` turns the whole feature off).

- **The image of the release new agents get.** A new box is created from
  `ghcr.io/madarco/controlclaw-box:<release>`, where the release is the one a new box gets: the
  release of the commit an Update installs now, read as the update dialogs read it (GitHub). So a
  box made from the image and its first Update are the same release. That is the Ansible role's
  release, not the console's own version.
- **Pulled first.** The image is pulled once per host, about 3.5 GB, before anything else is made:
  the first create on a host takes that long, and a second create meanwhile does not time out
  waiting for a firewall.
- **From 1.57.0 on, a day after it is made.** A release reaches new agents as it reaches updates: once
  its commit is a day old (on a self-hosted console the 24-hour rule always applies). So on the day
  1.57.0 is made, and before, a create is refused before anything is made: "The release new agents
  get, 1.56.2, has no box image: agents in Docker need release 1.57.0 or later. A release reaches new
  agents a day after it is made, as it reaches updates." `DOCKER_BOX_IMAGE` set to
  `ghcr.io/madarco/controlclaw-box:1.57.0` works on that day too.
- **An earlier image when a release has none.** A release made without its image (or whose image is
  not out yet): the console takes the newest earlier release whose image the registry serves, from
  that release's own list, never below 1.57.0, and its log says which image it used. It tries the five
  newest at most (the release and the four before it). A box made from
  it updates to the release new agents get with its first Update. When none is served, the create is
  refused at the pull with nothing made: "The box image … is not published or not public, nor is an
  earlier release's down to 1.57.0." Only a tag the registry does not have ("manifest unknown") moves
  on to an earlier release (containerd's image store, Docker 29's default, says "failed to resolve
  reference … not found"). A package the registry refuses as a whole ("denied", "unauthorized": GHCR's
  answer for a private package; containerd says "error from registry: denied") is said at once, since
  every tag would be refused the same way. Any
  other failure of the pull, the daemon's own "permission denied" included, stops the create and is
  said as it is. A box made from an earlier image is that release whole: its first boot runs the role
  from the image's own commit. When the console cannot read the release (GitHub does not
  answer), the create is refused with a sentence that says so. Every refusal reaches the person in
  New agent and `agents_create`.
- **`DOCKER_BOX_IMAGE`** names another image (a mirror, or a build of your own), and `base` (in any
  case) builds a small base image on the host and runs the whole role at create time, about 9
  minutes, for developing the role. Unset or empty means the release's image: before 1.57.0 an empty
  value meant the base image. `base` is built on the host from Ubuntu's own image, so it is
  always the host's architecture; on arm64 the role it runs must be one with the arm64 change (the
  release that ships the arm64 image, or a branch with it), or the first boot stops at `Rust | x86_64
  or aarch64`'s older form, `Rust | x86_64 only`.
- **amd64 and arm64.** A release's image is one index with an amd64 and an arm64 build. 1.57.0's
  is amd64 only. A host runs agents when the image a create would use has a build for its
  architecture. Any other architecture is refused.
  - **The check** reads the image's platforms from the registry with `docker manifest inspect`: a few
    kilobytes, no pull. The `docker` CLI asks the registry itself, from the console's machine and
    with its login, as `docker pull` takes its login from there too. An arm64 server whose image has
    no arm64 build is "not ready": "The server is arm64, and the box image … has no arm64 build.
    Check the server again once a release has an arm64 image, or use an amd64 server." With
    `DOCKER_BOX_IMAGE` set, the sentence says to set it to an image with an arm64 build. The card
    names the image and its platforms. When the platforms cannot be read (no network, a private
    image), the host is not refused. For a server over SSH, an image on `localhost` is not read: the
    console's machine would read its own registry, not the server's.
  - **The check's answer is advice.** It is kept as a fact (the image and its platforms), and the
    page, `docker_hosts_list` and New agent say "not ready" from it. A create on that host is not
    refused for it (`agents_create`, or a check from before the release had an arm64 image): its own
    pull decides.
  - **The create** does not rely on the check, which may be older than the release. The pull's own
    answer for an index with no build for the host ("no matching manifest for linux/arm64/v8 in the
    manifest list entries", in both image stores) passes over that image for an earlier release's,
    as for a missing tag, and the arm64 sentence is said when none has one. After the pull the
    console compares the image's architecture with the host's (`docker image inspect`), whatever the
    image's source: a single-platform image of another architecture is pulled without a word, and a
    copy someone pulled by hand may be for another platform. A wrong image the create pulled is
    removed again; one that was on the host before (Docker said so) is never removed. When Docker
    cannot say whether the image is there (a timeout), the create stops. The firewall and the agent
    are created from the image id that was checked, so a tag moved in between cannot slip another
    image in; the row keeps the image's name.
  - **Why it matters:** the amd64 image under emulation on an arm64 host (Rosetta on a Mac) starts
    systemd, and every service it starts exits 255. It never boots an agent.
  - A server checked before arm64 servers could run agents kept its old refusal. It shows "This
    server was checked before arm64 servers could run agents. Check it again." on Private cloud, in
    `docker_hosts_list` and in New agent.
- **Docker Desktop** (a Mac): the check adds one line, the memory of Desktop's virtual machine, which
  the agents and the firewall share: "This is Docker Desktop: the agents and the firewall share its
  virtual machine's 15.6 GB of memory." Docker Desktop's settings change it (Resources). It shows in
  the server's Details on Private cloud and in `docker_hosts_list` and `docker_hosts_check`, not in
  New agent. Nothing else differs: the spike of 2026-12-04 ran a firewall and an agent from an arm64 image there with no
  failed task.
- **Update works from 1.57.0.** A box made from the 1.57.0 image updates in place (`cc-reprovision`),
  as at Hetzner, to later releases, whose role has the container mode. The live run of 2026-12-04
  checked a create, the egress lock, the pages, Stop, Start, memory, delete and an update run on
  this box's Docker and on a server over SSH.

## Creating one

**New agent** shows **Where it runs** when the console has a Docker host that passed its check:

- ControlClaw's machines (Hetzner), when the console creates those;
- each ready Docker host.

With a Docker host picked, the dialog shows no size or location: the agent gets the default size's
memory, changed afterwards on its Docker panel. The name it gets is under the host's own setting
(`<handle>.203-0-113-7.sslip.io`, the owner's domain, or `.internal`). A **Docker inside the agent**
box appears (below). The `agents_create` tool takes the
same choice as `dockerHostId`.

The dialog does not repeat what Private cloud says about the server: the shared kernel and Docker
Desktop's memory. Its one note is for a server whose image read had no build for it (above).

What happens on Create:

1. **The organization's firewall,** on its first Docker agent. It is a container built by the same
   role (`box_role: mitm`), on two networks the console makes for the organization on that host:
   - `agents`: internal, with no address for the host;
   - `outside`: a normal bridge.

   An organization has one firewall, so all its Docker agents are on that host. An organization
   whose firewall is at Hetzner, or one it runs, gets no Docker agents.
2. **The agent,** a container on `agents` only. It is connected to `outside` for its first boot
   alone, to reach GitHub and apt.
3. **The first boot** runs the role inside the container as cloud-init runs it at Hetzner: the vars
   file, `ansible-pull`, and progress reports to the console. The box registers with its bootstrap
   token and reports ready.
4. **On its first `/ready`** the console disconnects the agent from `outside`, as it applies the
   egress firewall at Hetzner. From then on its only way out is the firewall.

### The egress lock holds without anyone looking

- **The row records it.** Once `outside` is disconnected, the row says so (`docker.egressLocked`),
  and nothing checks it again. Docker does not reattach a network on start or restart.
- **A failed lock** on `/ready`, the status poll or the sweep stops the agent's container and locks
  it while it is stopped. The agent is then shown in error. One already in error, off or left being
  deleted keeps its status and message, but its container is stopped all the same: a first boot that
  failed leaves it running.
- **A host that does not answer, or a stop that does not take.** Then nothing can be enforced, so
  it is said instead, at once from `/ready`, the poll or the sweep:
  - the row records since when and why (`docker.egressPendingSince`, `egressPendingWhy`);
  - the agent's card reads **Needs help**, through the **docker_egress_unlocked** Problem ("Its way
    out is not locked to the firewall yet: its Docker host does not answer", with Open Docker
    servers; or, when the host answers and Docker would not stop it, "… and Docker on its host would
    not stop it", with Open agent), which the Overview, Doctor and `problems_list` list too;
  - its Docker panel says the same in red.

  Not for an agent that is off: a stopped container has no way out.

  The sweep keeps trying. Once the lock takes, the mark goes and the Problem closes.
- **Start** locks first, while the container is stopped, and refuses to start when the lock fails.
- **A first boot that runs past 45 minutes** without `/ready`: the agent is stopped and locked, and
  Start refuses it, since it could not finish with its egress locked. Delete it and create it again.
  A container that is gone before it finished setting up closes the agent out the same way.
- **A delete that died midway** leaves a row in `deleting`: after 30 minutes the sweep locks its
  container too.
- **The sweep** (`docker-egress`, every two minutes, on the console's own scheduler with
  `JOBS_RUNNER=local`; not in the cloud's cron list) does all of this for every agent whose egress is
  not locked yet, whether or not anyone has its page open.
  - It runs on every self-hosted console, also with `DOCKER_AGENTS_ENABLED=false`, since agents made
    before that keep running.
  - Each host's agents in turn, the hosts side by side, so one host that does not answer does not
    hold up the others.
  - A console with agents in Docker and no `JOBS_RUNNER=local` says at start that nothing keeps them
    locked.

The box image is the release's (above). With `DOCKER_BOX_IMAGE=base` the console builds a small
base image on the host (Ubuntu 24.04 with systemd) instead, and the whole role runs at create time.

### Docker inside the agent

Templates that run containers need Docker inside the agent, which runs only with `--privileged`:
root on the host if anything in it escapes. It is off by default, set per agent in the New agent
dialog, and never through a tool.

## What a container is given

From spike 5 (plan §2), the least that runs systemd and the role:

| Given | Why |
| --- | --- |
| a private cgroup namespace, `CAP_SYS_ADMIN`, AppArmor off, `/run` and `/run/lock` as tmpfs | systemd as PID 1, remounting its own cgroup subtree writable |
| `NET_ADMIN` | UFW, the metadata guard, the egress capture, all in the container's own network namespace |
| `/dev/fuse` | Drive folders |
| a memory limit, `--restart unless-stopped` | a stopped agent stays stopped after the host reboots |

With its container mode (F0, not merged yet), the role skips what a container cannot do: swap (the
host's), loading Chrome's AppArmor profile (Chrome keeps its setuid sandbox), the clock (the host's),
and disk encryption (the disk is the owner's; owner, 2026-12-03). Until then the console passes
`swap_size_mb: 0` and `disk_encryption: false` itself, and the role still stops at Chrome's profile.

With no encrypted disk, an agent or firewall in Docker never reports one. The console knows this from
`vm.provider` (`hasEncryptedDisk` in `app/(vm)/lib/disk-pairing.ts`). Its card never says "Pairing
its disk" or "Disk may be locked", its page and the firewall's have no Encrypted disk section, and
Stop, Restart and Hard reboot ask nothing about the disk.

Each container also gets a CPU limit from its size (about one CPU per 2 GB, as Hetzner's machines
pair them; the firewall 2; never more than the host has, which the check reads), a process limit (8192, the firewall 2048), and no swap on top of its
memory (`--memory-swap` equal to `--memory`). On a shared kernel one agent must not starve the
others or the firewall.

**Isolation.** Each agent container holds `SYS_ADMIN` with AppArmor off. OpenClaw runs as the
`controlclaw` user inside, not as root, so a compromise is one privilege escalation away from root
in the box, and from there `SYS_ADMIN` reaches the host. Every agent on one server, and its
firewall, share that server's kernel. Hetzner gives each agent a machine of its own.

## The console's calls to a box

At Hetzner the console calls an agent at `https://<name>/__cc/agent/…`. For a box in Docker it
makes the same signed call inside the box instead: `docker exec <container> curl` to the vm-agent
on loopback, after the container's labels are checked. The token and the body go on curl's stdin
(`curl -K -`), not on a command line. The answer comes back whole, with its own content type (the
screen's thumbnail is an image). So
this works with no public name and on a host with no public address. Each call opens its own
Docker connection, which over SSH costs about half a second.

## Lifecycle

| Action | On a box in Docker |
| --- | --- |
| Stop, Start (the agent's power) | `docker stop`, `docker start`. Start locks the egress first and refuses when that fails, and refuses an agent whose first boot ran out of time (delete and create it again). The firewall can be stopped and started too; its agents have no way out meanwhile. The system admin panel's Stop and Start take the same checks as for a box at Hetzner: no Stop while it is created, in its first boot or deleted (with the stop's reason recorded; a box in error is stopped too, since its container may still run), no Start for a suspended organization or one whose plan has ended |
| Hard reboot | `docker restart` |
| Memory | the Docker panel on the agent's page, or `agents_docker_memory`: 2, 4, 8, 16 or 32 GB, no restart (`docker update`). **Change size** is not offered |
| Delete | the container, by its labels. The firewall goes with the last agent as at Hetzner, and then the organization's networks |
| Status | on the status poll of an agent in `running`, the console reads Docker: a container gone from its host shows the agent in error, one stopped outside the console shows it stopped unexpectedly |
| Updates | in place, by `cc-reprovision`, as at Hetzner |
| Snapshots | not yet: "Snapshots of agents in Docker are not available yet. Backups are." |
| Host reboot | Docker starts every container again, except the ones that were stopped |

The console changes, calls into or removes a container only when its labels name this install and
the agent's row. Another console's containers on the same host are left alone.

A host that is gone for good cannot delete its boxes. **Remove** on Private cloud (and
`docker_host_remove` with `forgetBoxes`) then forgets the agents and the firewall that were on it,
through the usual delete with the container left out. Each forgotten agent is a `vm.delete` event
with the reason. Only when the host does not answer three tries over about a minute: one that answers
has its agents deleted from their pages. The containers, if any are left, stay where they are.

## Names and TLS

The agents' own pages (Open, Screen, Files) need a name and a certificate. The front proxy on each
Docker host does that (stage F4, its own doc). The console calls `syncFrontProxyRoutes(hostId)`
after each create and delete. Until it exists, the console's calls go into the box (above), and
the pages are not reachable from a browser.

## A console with nothing public

`controlclaw console up` with no `--public-url` and no `--quick-tunnel`: nothing listens on the
network or the internet, and boxes on **This machine** still work. Owner's view:
[`quickstart-console.md`](../../../../docs/standalone/quickstart-console.md#nothing-public-the-default).

**When it applies** (`privateCallbackEnabled`): a self-hosted console in its image
(`CC_CONSOLE_CONTAINER`, its Compose network in `CC_CONSOLE_NETWORK`), no `VM_CALLBACK_BASE_URL`
and no `NEXT_PUBLIC_APP_URL`, for a box on This machine. An organization's agents follow its
firewall: a firewall made with the private callback gives its agents the same one, also after the
console gets a public address. A server over SSH keeps needing a public address and is refused
without one, as before.

**The callback.**

- Boxes are given `https://console.controlclaw.internal` and `--add-host` for it, pointing at the
  **console relay**: the front proxy's HAProxy image, run by the console (`console-private.server.ts`),
  on the console's network and on each organization's `outside` network at `.253`. It publishes
  nothing, binds 443 inside its own network namespace (`ip_unprivileged_port_start`, no capability),
  terminates TLS for that one name and passes `/api/vm-agent/`, `/api/mcp/agent` and
  `/api/internal/ready-pool/` to `console:3000`. Any other name is 421, any other path 403. A path
  with dot segments, empty segments, a backslash or an encoded dot, slash or backslash is 400. Only
  GET and POST pass (405 otherwise). A POST needs exactly one `Content-Type`, `application/json` and
  its parameters, nothing after a comma. Next's own headers (`Next-Action`, `RSC`, the router's,
  `x-middleware-*`, `x-invoke-*`, `x-nextjs-data`, `next-resume`) are 400: Next would run a server
  action posted to a not-found path under these prefixes. An agent's MCP client that ends its
  session with DELETE gets 405, which the MCP spec allows.
- The console never joins `outside`: its port would be open to every firewall, and to agents during
  their first boot.
- **Two CAs**, made at the console's first start in `/data/ca` (the folder 0700, every file 0600),
  P-256, 20 years:
  - **callback**: name-constrained to `console.controlclaw.internal`, every IPv4 and IPv6 address
    excluded. It signs the relay's certificate (397 days, renewed within 90 days of its end).
  - **pages**: constrained to `localhost` and the names under it, every address excluded. It signs
    each box's `.localhost` certificate (Private cloud, Agent addresses, Only this computer).
- The firewall's vars carry the callback CA, the pages CA, the relay's address and the console's
  browser address (`BETTER_AUTH_URL`); an agent's carry the callback CA and the browser address.
  The first boot also gets the CA file, so the progress reports (before the role runs) check the
  relay against it alone.

**On the box** (the role's `console-private.yml`), on the **box container image only**:
`/etc/controlclaw/base-image` must have the line `IMAGE=container`. A cloud VM has that file too
(its base image's provenance), without that line. Every task, template and unit that acts reads the
file itself, inline, never a var or a fact (extra vars beat facts), and an assert stops a run whose
facts were overridden; so a VM ignores every one of these vars, whatever its vars file says. Each CA
is checked with openssl for its one name (and both address ranges excluded), and a relay address or
browser origin of another shape is refused. Then:

- `/etc/controlclaw/console-ca.pem` and `/etc/controlclaw/console-pages-ca.pem`, read by name.
  Neither goes in the system's store: nothing that reads that store calls the console (the first
  boot's progress reporter is given the file, git never talks to it), so apt, curl, git and the
  proxy never trust them;
- the vm-agent and the firewall agent: `CC_CONTROL_PLANE_CA`; the firewall agent also
  `CC_AGENT_PAGES_CA` and `CONSOLE_BROWSER_ORIGIN` (its links: Back to console, a login's link,
  OAuth's return);
- the proxy: `MITM_CONTROL_PLANE_CA` and `MITM_CONTROL_PLANE_ADDR`;
- an update keeps all of it: the CA files stay, and the relay's address and the browser address are
  in `update.conf` and `cc-reprovision`'s list.

**In the Rust**, checked again whatever the role did (`cc_client::private_cp`):

- The settings are used only when `/etc/controlclaw/base-image` has the line `IMAGE=container`;
  anywhere else they are ignored, and that is logged once. That covers the CAs, the relay's address,
  `CONSOLE_BROWSER_ORIGIN` and the `console_browser_origin` key, and the map's `dial_ip`.
- What a client trusts is the certificate that was checked, written out again, never the file's
  bytes: another PEM reader could split the file differently (a second certificate whose lines end in
  a bare CR).
- A CA is refused unless it is one certificate, a CA, with a critical name constraint permitting
  its one name (`console.controlclaw.internal`, or `localhost` for the pages CA; a DNS name constraint
  always covers the names under it too) and
  excluding every IPv4 and IPv6 address. webpki enforces the constraint on top.
- `cc-client` keeps the console's CA beside the firewall CA it trusts: a firewall restore that
  replaces that CA does not drop it.
- The proxy uses the relay's address only when it is a private IPv4 address, not one of the
  firewall's own, and on the subnet of the interface the default route leaves by (the `outside`
  network, never the agents' network). Then the console's name skips DNS, goes to that address on
  443 only, and its certificate is checked against the console's CA alone. That CA is kept out of
  the roots every other site is checked with (the role does not put it in the system's store; any
CA constrained to that name found there is left out all the same).
  `passthrough` is unchanged: a box the firewall does not inspect yet can reach public addresses
  only.

**The firewall reaching its agents.** `/identities` gives an agent in Docker named under
`.localhost` or `.internal` its own address on the agents network (`dial_ip`): looked up by name,
`.localhost` is the firewall itself and `.internal` is nowhere. The firewall calls it there on 443 by
its name (the TLS name and the certificate check are the name's), and the agent's UFW lets 443 in
from its firewall's address on the container image. An agent with a public name (sslip.io, a domain)
is still called by that name, through the front proxy, as before: one made by an older role lets 443
in from the front proxy only.

**Which box image can.** Private mode and `.localhost` pages need a box image whose role and Rust
have this. The image says so itself: its build writes `FEATURES=console-private` into
`/etc/controlclaw/base-image` when the role it ran has `console-private.yml` and its installed
vm-agent reads the new settings, and `scripts/box-image/build.sh` copies it to the label
`com.controlclaw.features`. A create in private mode, or with `.localhost` pages, reads that label
first and is refused without it, before anything is made. No version number is involved. The `base`
image built on the host runs the role at create from its repo, so it carries no label and is let
through.
- **Your own image** (`DOCKER_BOX_IMAGE`) without the label: the refusal says to build it with
  `scripts/box-image/build.sh` from a role that has `console-private.yml`, or to unset
  `DOCKER_BOX_IMAGE`. A label is the image's own word: whoever puts an image on the host already
  runs code in its boxes.
- **The organization's firewall** is checked the same way, by the image its container was made from
  (by id, whatever its tag says now). A firewall made from an older image, on a host later switched to
  Only this machine, cannot reach `.localhost` agents. The refusal says to delete the organization's
  agents and its firewall; the next agent makes a new firewall from the current image.

### Who gains what

| If this is compromised | It gains from this change |
| --- | --- |
| An agent | Nothing. After the egress lock it is on the agents network only; the relay is not there. It reaches the console only through its firewall's inspected control-plane path, the same paths as in the cloud. During its first boot it is on `outside` and can reach the relay's 443, as a cloud box reaches controlclaw.com before its lock. It holds its own `.localhost` key, which is good for its own names. |
| A firewall | The relay's 443 on `outside`, with the boxes' paths only: what it had at the public address. The pages CA's certificate, not its key: it can check its agents' pages, not sign any. It cannot point the proxy at another address: the address is checked to be on its own `outside` subnet. |
| The console | Nothing new. It holds both CAs' keys, so it could sign a `.localhost` name a browser here trusts or a callback certificate for the relay; it already has the Docker socket, which is root on the machine. Neither CA can sign another name or an address, and browsers enforce that (checked in Chrome, Chromium, Firefox and macOS SecTrust). |

## No confirmation codes, no recovery key

- **Codes.** The firewall of a Docker agent asks for no confirmation codes. The console holds this
  Docker's socket, so it is root on the firewall and the agents already, and a code would protect
  nothing. The firewall decides this from its own image marker (`IMAGE=container`), never from the
  console: it makes the code as usual and answers it to the console (`sentVia: "container:<code>"`),
  which confirms at once. The code dialogs, the rules panels, website logins, secrets, webhooks and
  `change_status` on MCP confirm by themselves and say "No code needed". Activity says so, and the
  rules and logins a firewall keeps get an Activity row for these changes (only here). What an agent
  asks for over MCP is still a request a person approves. The reasoning, and what a compromised cloud
  control plane could try, are in
  [`security-design.md`](../../../../docs/security-design.md#docker-boxes-of-a-self-hosted-console-no-confirmation-codes).
  A firewall from before this release sends codes to people as before.
- **New agent** does not mention a code for the model when the organization's firewall is in Docker
  on this console, or when it has no firewall yet and a Docker server is picked. One limit: a
  container firewall from before this release still sends that code, and the dialog does not say so.
- **The recovery key.** A Docker box has no encrypted disk, so New agent does not ask for the key for
  an agent in Docker. It is made and shown when backups are turned on (Settings, Backups), and asked
  for before an agent on Hetzner.

## The agents' pages port

The front proxy needs `127.0.0.1:443` on This machine (80 and 443 elsewhere). The host's check
tries it before the first agent (a short-lived container with the same publish), and each sync of
the proxy records whether it got it (`lastCheck.pages` on the host). When another program holds it:

- the welcome page shows the sentence and **Check again**, and Create stays off;
- the Docker server's card shows it;
- the agent's page shows it, and Chat stays off; Open, Chat, Screen and Files are refused with it
  (`openLink`), from every button and from MCP;
- the Problem `docker_pages_port_taken` opens for that host, and closes when a check or a sync finds
  the port free.

## For agents and connected apps

- `agents_create` takes `dockerHostId`.
- `agents_docker_memory` and `agents_docker_state` work on an agent in Docker. On the agents' own
  MCP, changing the memory is a request a person approves.
- Docker inside is not a tool input.

## What production sees

Nothing. Every path here is behind `provider === "docker"` or `dockerAgentsEnabled()`, which is
false in the cloud. The migration adds an enum value and two nullable columns. A console with
nothing public is also behind `privateCallbackEnabled()`, which needs a self-hosted console; the
`/identities` field `dial_ip` is only for `provider === "docker"` rows; and the Rust uses its new
settings only on the box container image.

## Code

- `app/(vm)/lib/docker/docker-box.ts`: names, labels, the container's arguments, the base image,
  the first-boot script, the tar of first-boot files, the call into a box.
- `app/(vm)/lib/docker/docker-box.server.ts`: the image, the networks, containers, and the
  `BoxProvider` for Docker (`box-provider.ts`).
- `app/(vm)/lib/docker/docker-provision.server.ts`: the firewall and the agent, the egress lock,
  power, memory, teardown, the calls into a box.
- `app/(vm)/lib/docker/docker-boxes.rpc.ts`: memory and state.
- `app/(vm)/components/DockerPlacement.tsx`, `DockerBoxPanel.tsx`.
- The Docker branches in `vm-ready.server.ts`, `vm-teardown.ts`, `provisioning.ts`
  (`teardownOrgMitmBoxIfIdle`), `pause.server.ts`, `hard-reboot.server.ts`, `resize.server.ts`,
  `snapshots.server.ts`, `vm-command.ts`, `vm.rpc.ts` and `create-agent.server.ts`.
- Tests:
  - `docker-box.test.ts` (unit; the tar checked with `tar`, the curl config with `curl`);
  - `docker-provision.e2e.test.ts` (DB, against a fake Docker);
  - `docker-hosts.tools.test.ts`.
