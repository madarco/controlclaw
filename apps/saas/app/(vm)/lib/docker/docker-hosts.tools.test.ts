/**
 * What each Docker host tool returns, on each surface (WebMCP and the public MCP run `callTool`; the
 * agents' MCP gets request tools), and which surfaces each is on (docs/plans/docker-provider.md §8,
 * the review of PR 889, findings 1 and 2).
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/docker"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { callTool } from "@/lib/tools/catalog-tool";
import type { CatalogTool, ToolClient } from "@/lib/tools/types";
import { agentCatalogTools } from "@/lib/mcp/agent-catalog.server";
import { tools } from "./docker-hosts.tools";
import type { DockerHostView } from "./docker-hosts.types";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB1ItOsxxGafNo99NQ8TkTnMOsSgNSEg+JwJ4fwLfig5 controlclaw-console-abc";
const host: DockerHostView = {
  id: "h1",
  name: "Agents",
  kind: "ssh",
  address: "agents.example.com",
  port: 22,
  user: "controlclaw",
  where: "ssh://controlclaw@agents.example.com",
  publicKey: KEY,
  setup: ["sudo useradd -m -G docker -p '*' controlclaw", `echo '${KEY}' | sudo -H -u controlclaw sh -c '…'`],
  hostKey: { type: "ssh-ed25519", fingerprint: "SHA256:7nHgwGfQP679jfiKnE6msE/ke8PhfFc8YNyR9yza2Hk", command: "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub", trustedAt: "2026-12-03T15:00:00.000Z" },
  lastCheck: { ok: true, problem: null, serverVersion: "29.1.3", composeVersion: "2.40.3", arch: "x86_64", os: "Ubuntu", rootless: false, freeSubnetPairs: 120, ms: 400 },
  lastCheckedAt: "2026-12-03T15:00:00.000Z",
  publicNames: { mode: "sslip", ip: "203.0.113.7" },
  domainSuffix: "203-0-113-7.sslip.io",
  createdAt: "2026-12-03T15:00:00.000Z",
};
const scan = { type: "ssh-ed25519", fingerprint: host.hostKey!.fingerprint, command: host.hostKey!.command, trusted: "none" as const };

/** A client whose procedures answer the shapes the real ones do, and record what was called. */
function fakeClient(called: string[]): ToolClient {
  const proc = (name: string, answer: unknown) => async () => {
    called.push(name);
    return answer;
  };
  return {
    dockerHosts: {
      list: proc("list", { enabled: true, hosts: [host], use: { [host.id]: { agents: 2, boxes: 3, localAgentHost: null } } }),
      addLocal: proc("addLocal", host),
      addSsh: proc("addSsh", host),
      scanKey: proc("scanKey", scan),
      trustKey: proc("trustKey", host),
      check: proc("check", host),
      setPublicNames: proc("setPublicNames", { host, proxyProblem: null }),
      remove: proc("remove", { ok: true }),
    },
    dockerBoxes: {
      setMemory: proc("setMemory", { id: "vm1", ramGb: 8 }),
      state: proc("state", { id: "vm1", state: "running", memoryMb: 8192, privateIp: "172.31.20.10", container: "cc-x-atlas", dockerInside: false }),
    },
  } as unknown as ToolClient;
}

const tool = (name: string): CatalogTool => {
  const t = tools.find((x) => x.name === name);
  assert.ok(t, name);
  return t as unknown as CatalogTool;
};
const options = { memberRole: "owner" as const, organizationId: "org" };

async function run(name: string, input: unknown) {
  const called: string[] = [];
  const out = await callTool(tool(name), fakeClient(called), input as never, options);
  // No answer ever carries a private key.
  assert.ok(!JSON.stringify(out).includes("PRIVATE KEY"), `${name} returned a private key`);
  return { out: out as Record<string, unknown>, called };
}

test("surfaces: trusting a key and this machine are not on the public MCP", () => {
  const surfaces = Object.fromEntries(tools.map((t) => [t.name, [...t.surfaces].sort().join(",")]));
  assert.deepEqual(surfaces, {
    docker_hosts_list: "public,webmcp",
    docker_host_add_local: "webmcp",
    docker_host_add_ssh: "public,webmcp",
    docker_host_scan_key: "public,webmcp",
    docker_host_trust_key: "webmcp",
    docker_host_check: "public,webmcp",
    docker_host_set_public_names: "public,webmcp",
    docker_host_remove: "public,webmcp",
    agents_docker_memory: "public,webmcp",
    agents_docker_state: "public,webmcp",
  });
});

test("WebMCP and the public MCP: each tool answers what the person needs next", async () => {
  const list = await run("docker_hosts_list", {});
  assert.deepEqual(list.called, ["list"]);
  const hosts = list.out.hosts as Record<string, unknown>[];
  assert.equal(hosts.length, 1);
  assert.deepEqual(hosts[0].setup, host.setup);
  assert.deepEqual(hosts[0].hostKey, host.hostKey);
  assert.deepEqual(hosts[0].lastCheck, host.lastCheck);
  assert.equal(hosts[0].publicKey, KEY);
  assert.equal(hosts[0].agents, 2);

  const added = await run("docker_host_add_ssh", { name: "Agents", address: "agents.example.com", port: 22, user: "controlclaw" });
  assert.deepEqual(added.called, ["addSsh"]);
  assert.deepEqual(added.out.setup, host.setup);
  assert.equal(added.out.publicKey, KEY);
  assert.match(String(added.out.next), /setup lines/);

  const scanned = await run("docker_host_scan_key", { id: "h1" });
  assert.deepEqual(scanned.out, scan);

  const checked = await run("docker_host_check", { id: "h1" });
  assert.deepEqual(checked.out, { id: "h1", name: "Agents", lastCheck: host.lastCheck, checkNotes: [], lastCheckedAt: host.lastCheckedAt });
  // Docker Desktop: the line about its memory, in words the agent can pass on.
  const desktop = { ...host, lastCheck: { ...host.lastCheck, os: "Docker Desktop", desktopMemoryBytes: 16_753_000_000 } };
  const { checkNotes } = await import("./docker-arch");
  assert.deepEqual(checkNotes(desktop.lastCheck), ["This is Docker Desktop: the agents and the firewall share its virtual machine's 15.6 GB of memory. Change it in Docker Desktop's settings, under Resources."]);

  const named = await run("docker_host_set_public_names", { id: "h1", names: { mode: "sslip", ip: "203.0.113.7" } });
  assert.deepEqual(named.called, ["setPublicNames"]);
  assert.deepEqual(named.out, { id: "h1", publicNames: host.publicNames, domainSuffix: "203-0-113-7.sslip.io", proxyProblem: null });
  assert.equal(hosts[0].domainSuffix, "203-0-113-7.sslip.io");

  const removed = await run("docker_host_remove", { id: "h1" });
  assert.deepEqual(removed.out, { ok: true, id: "h1" });

  const memory = await run("agents_docker_memory", { id: "vm1", gb: 8 });
  assert.deepEqual(memory.out, { id: "vm1", ramGb: 8 });
  const state = await run("agents_docker_state", { id: "vm1" });
  assert.equal(state.out.state, "running");
  assert.equal(state.out.memoryMb, 8192);
});

test("trusting a key and adding this machine answer with the page and call nothing", async () => {
  for (const [name, input] of [
    ["docker_host_trust_key", { id: "h1", fingerprint: host.hostKey!.fingerprint }],
    ["docker_host_add_local", {}],
  ] as const) {
    const r = await run(name, input);
    assert.deepEqual(r.called, [], `${name} called a procedure`);
    assert.match(String(r.out.openInBrowser), /\/settings\/private-cloud$/);
    assert.ok(String(r.out.why).length > 20);
  }
});

test("the agents' MCP: only requests (a server, an agent's memory)", () => {
  const defs = agentCatalogTools({ id: "vm1", organizationId: "org", name: "atlas" } as never, tools);
  assert.deepEqual(defs.map((d) => d.name), ["request_docker_host_add_ssh", "request_agents_docker_memory"]);
  assert.match(defs[0].description, /Nothing changes until a person approves it/);
});
