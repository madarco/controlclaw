import { CONSOLE, PUBLIC, catalogTool, consolePage, emptyInput } from "@/lib/tools/catalog-tool";
import { addSshHostSchema, dockerMemorySchema, hostIdSchema, removeHostSchema, setPublicNamesSchema, trustHostKeySchema } from "./docker-hosts.schema";
import type { DockerHostView } from "./docker-hosts.types";
import { checkNotes } from "./docker-arch";

/**
 * Docker hosts on a self-hosted console (docs/plans/docker-provider.md §8).
 *
 * - On WebMCP and the public MCP: list, add a server, look at its key, check, remove.
 * - Trusting a server's key and adding this machine are a person's, on the page. Those two tools are
 *   on WebMCP only and answer with the page: trusting a key needs a person who compared its
 *   fingerprint on the server, and this machine gives the console root on it with nothing a person
 *   would see first.
 * - On the agents' MCP only adding a server, as a request a person approves. The rest are left off
 *   it: list, scan and check are the owner's view (addresses, public keys, the setup lines) and give
 *   an agent nothing to act on, and removing a host is a person's.
 *
 * Every tool has a `select`: without one a result keeps only the change fields, and these answers
 * are what the person needs next (the setup lines, the fingerprint, the check). A host's view holds
 * no private key.
 */

const PAGE = "/settings/private-cloud";

/** What a tool returns of a host: the view, as the page shows it. */
function hostOut(h: DockerHostView) {
  return {
    id: h.id,
    name: h.name,
    kind: h.kind,
    where: h.where,
    address: h.address,
    port: h.port,
    user: h.user,
    publicKey: h.publicKey,
    setup: h.setup,
    hostKey: h.hostKey,
    lastCheck: h.lastCheck,
    /** What the check adds beside ready or not (Docker Desktop's memory). */
    checkNotes: checkNotes(h.lastCheck),
    lastCheckedAt: h.lastCheckedAt,
    publicNames: h.publicNames,
    domainSuffix: h.domainSuffix,
  };
}

export const tools = [
  catalogTool({
    name: "docker_hosts_list",
    surfaces: PUBLIC,
    description:
      "The Docker hosts this self-hosted console can create agents on: this machine, and servers over SSH. For each: where it is, whether its SSH key is trusted (with the fingerprint), the lines to run on the server, what the last check found, and how many agents run there. The page is Private cloud.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: true,
    call: (client, _input, options) => client.dockerHosts.list(undefined, options),
    select: (r) => ({ hosts: r.hosts.map((h) => ({ ...hostOut(h), agents: r.use[h.id]?.agents ?? 0 })) }),
  }),
  catalogTool({
    name: "docker_host_add_local",
    surfaces: CONSOLE,
    description:
      "Adding the console's own machine as a Docker host is done by a person on the Private cloud page: it gives the console root on that machine. Answers with the page to open.",
    input: emptyInput,
    permission: "manageFirewall",
    readOnly: true,
    call: async () => consolePage(PAGE, "On Private cloud, press Add this machine, then Check. The console needs Docker access there, which is root on that machine."),
    select: (r) => r,
  }),
  catalogTool({
    name: "docker_host_add_ssh",
    surfaces: PUBLIC,
    description:
      "Add a server the console reaches over SSH as a Docker host. The console makes a key pair and answers with the lines to run on the server as root: a user in the docker group (root on that server), and the key limited to Docker's API. Then a person compares the server's SSH key on the Private cloud page and trusts it. Agents on one server share its kernel.",
    input: addSshHostSchema,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    agent: {
      target: "requestedBy",
      self: "request",
      what: "Add a server your console creates agents on in Docker, over SSH",
      title: (input) => `Add a Docker server: ${input.name}`,
    },
    call: (client, input, options) => client.dockerHosts.addSsh({ name: input.name, address: input.address, port: input.port, user: input.user }, options),
    select: (h) => ({ ...hostOut(h), next: `Run the setup lines on the server as root, then compare and trust its SSH key on ${PAGE}.` }),
  }),
  catalogTool({
    name: "docker_host_scan_key",
    surfaces: PUBLIC,
    description:
      "Read the SSH key a server shows now, with its fingerprint, the command that prints the same fingerprint on the server, and whether it is the trusted one. Trusts nothing: a person trusts a key on the Private cloud page.",
    input: hostIdSchema,
    permission: "manageFirewall",
    readOnly: true,
    call: (client, input, options) => client.dockerHosts.scanKey(input, options),
    select: (s) => ({ type: s.type, fingerprint: s.fingerprint, command: s.command, trusted: s.trusted }),
  }),
  catalogTool({
    name: "docker_host_trust_key",
    surfaces: CONSOLE,
    description:
      "Trusting a server's SSH key is done by a person on the Private cloud page, after comparing the fingerprint with the one the server prints. Answers with the page to open; trusts nothing.",
    input: trustHostKeySchema,
    permission: "manageFirewall",
    readOnly: true,
    call: async () =>
      consolePage(PAGE, "On Private cloud, press Trust its key on that server (or Compare again under its Details), compare the key with the one the server prints, then press They match, trust this key."),
    select: (r) => r,
  }),
  catalogTool({
    name: "docker_host_check",
    surfaces: PUBLIC,
    description:
      "Connect to a Docker host and check it: Docker 28 or later, Docker Compose 2.24.4 or later on the console's machine, not rootless, the architecture (amd64 or arm64) and whether the box image a create would use has a build for it (read from the registry, not pulled), and free networks. On Docker Desktop it also says how much memory its virtual machine has for every agent. The result is kept on the host.",
    input: hostIdSchema,
    permission: "manageFirewall",
    readOnly: false,
    call: (client, input, options) => client.dockerHosts.check(input, options),
    select: (h) => ({ id: h.id, name: h.name, lastCheck: h.lastCheck, checkNotes: checkNotes(h.lastCheck), lastCheckedAt: h.lastCheckedAt }),
  }),
  catalogTool({
    name: "docker_host_set_public_names",
    surfaces: PUBLIC,
    description:
      "Set how agents on a Docker host are named and reached from the internet: `sslip` with the server's public IPv4 address (`<agent>.<ip-with-dashes>.sslip.io`, no DNS needed), `domain` with a domain that has a wildcard record to the server (`<agent>.<domain>`), or `none` for a server with no public address (no public pages; the console reaches the agents through their firewall). Agents keep the name they were created with. `none` takes down the server's front proxy and every agent's public pages there.",
    input: setPublicNamesSchema,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    call: (client, input, options) => client.dockerHosts.setPublicNames(input, options),
    select: (r) => ({ id: r.host.id, publicNames: r.host.publicNames, domainSuffix: r.host.domainSuffix, proxyProblem: r.proxyProblem }),
  }),
  catalogTool({
    name: "docker_host_remove",
    surfaces: PUBLIC,
    description:
      "Remove a Docker host from the console, with the console's key for it. Nothing on the host is changed. A host with agents is refused, unless it is gone for good (it does not answer) and forgetBoxes: true forgets its agents and firewall too. Ask the person first.",
    input: removeHostSchema,
    permission: "manageFirewall",
    readOnly: false,
    consequential: true,
    call: (client, input, options) => client.dockerHosts.remove({ id: input.id, ...(input.forgetBoxes ? { forgetBoxes: true } : {}) }, options),
    select: (r, input) => ({ ok: r.ok, id: input.id }),
  }),
  catalogTool({
    name: "agents_docker_memory",
    surfaces: PUBLIC,
    description:
      "Change the memory limit of an agent in Docker (2, 4, 8, 16 or 32 GB), with no restart. Docker agents only; an agent at Hetzner changes size with agents_resize.",
    input: dockerMemorySchema,
    permission: "manageAgents",
    readOnly: false,
    agent: { target: "id", self: "request", peer: "request", what: "Change the memory limit of an agent in Docker", title: (input, t) => `Memory of ${t}: ${input.gb} GB` },
    call: (client, input, options) => client.dockerBoxes.setMemory(input, options),
    select: (r) => ({ id: r.id, ramGb: r.ramGb }),
  }),
  catalogTool({
    name: "agents_docker_state",
    surfaces: PUBLIC,
    description: "What Docker says about an agent in Docker: running or stopped, its memory limit, its container and whether it runs --privileged (Docker inside).",
    input: hostIdSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.dockerBoxes.state(input, options),
    select: (r) => r,
  }),
];
