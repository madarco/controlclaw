/**
 * Unit tests for the front proxy's config (docs/plans/docker-provider.md §3.5): names, addresses,
 * collisions, the guard against connections from an organization's network, and the archive the
 * config goes into the container in.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/docker"
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildFrontProxyConfig,
  inCidr,
  isRoutableHostname,
  pickFrontSubnet,
  proxyAddressOn,
  domainSuffixOf,
  sslipSuffix,
  type FrontProxyRoute,
} from "./front-proxy";
import { tarOneFile } from "./docker-tar";
import { publicNamesSchema } from "./docker-hosts.schema";

const FRONT = "172.31.255.0/24";
const A = "172.31.16.0/24";
const B = "172.31.18.0/24";

function build(routes: FrontProxyRoute[], agentSubnets = [A, B]) {
  return buildFrontProxyConfig({ frontSubnet: FRONT, agentSubnets, routes });
}

test("the proxy's address on an agents network is the last usable one", () => {
  assert.equal(proxyAddressOn("172.31.16.0/24"), "172.31.16.254");
  assert.equal(proxyAddressOn("10.1.0.0/16"), "10.1.255.254");
  assert.equal(proxyAddressOn("nonsense"), null);
});

test("the front subnet comes from the top of the pool and skips what is used", () => {
  assert.equal(pickFrontSubnet([]), "172.31.255.0/24");
  assert.equal(pickFrontSubnet(["172.31.255.0/24", "172.31.254.0/24", "172.31.253.0/24"]), "172.31.250.0/24");
  assert.equal(pickFrontSubnet(["172.31.0.0/16"]), null);
});

test("names: plain ASCII host names only", () => {
  for (const ok of ["atlas.203-0-113-7.sslip.io", "a.agents.example.com", `${"a".repeat(63)}.example.com`]) assert.ok(isRoutableHostname(ok), ok);
  for (const bad of [
    "atlas",
    "Atlas.example.com",
    "atlas.example.com.",
    "*.example.com",
    "at las.example.com",
    "atlas.example.com\nbackend evil",
    "at_las.example.com",
    "-atlas.example.com",
    "atlas-.example.com",
    "ätlas.example.com",
    "xn--tlas-loa.example.com",
    "atlas..example.com",
    `${"a".repeat(64)}.example.com`,
    `${"a.".repeat(127)}com`,
    "atlas.example.com:443",
    "atlas.example.com/x",
  ]) {
    assert.equal(isRoutableHostname(bad), false, JSON.stringify(bad));
  }
});

test("sslip.io names carry the address with dashes", () => {
  assert.equal(sslipSuffix("203.0.113.7"), "203-0-113-7.sslip.io");
  assert.ok(isRoutableHostname(`atlas.${sslipSuffix("203.0.113.7")}`));
});

test("many agents: each name gets its backend, sorted, same text every time", () => {
  const routes: FrontProxyRoute[] = [];
  for (let i = 0; i < 200; i++) routes.push({ vmId: `vm${i}`, hostname: `agent${i}.agents.example.com`, address: `172.31.${i % 2 ? 18 : 16}.${10 + (i % 200)}` });
  const one = build(routes);
  const two = build([...routes].reverse());
  assert.equal(one.cfg, two.cfg);
  assert.equal(one.routed.length, 200);
  assert.equal(one.skipped.length, 0);
  assert.match(one.cfg, /use_backend tls_\d+ if \{ req\.ssl_sni,lower -m str agent17\.agents\.example\.com \}/);
  const backend = one.routed.findIndex((r) => r.hostname === "agent17.agents.example.com");
  assert.match(one.cfg, new RegExp(`backend tls_${backend}\\n    mode tcp\\n    server box 172\\.31\\.18\\.27:443`));
  assert.match(one.cfg, new RegExp(`backend http_${backend}\\n    mode http\\n    server box 172\\.31\\.18\\.27:80`));
});

test("long names at the limits are routed", () => {
  const label = "a".repeat(63);
  const name = `${label}.${label}.${label}.${"b".repeat(61)}`;
  assert.equal(name.length, 253);
  const r = build([{ vmId: "v", hostname: name, address: "172.31.16.5" }]);
  assert.equal(r.routed.length, 1);
  assert.ok(r.cfg.includes(name));
});

test("a name two boxes claim goes to neither", () => {
  const r = build([
    { vmId: "v1", hostname: "atlas.agents.example.com", address: "172.31.16.5" },
    { vmId: "v2", hostname: "atlas.agents.example.com", address: "172.31.18.5" },
    { vmId: "v3", hostname: "zeus.agents.example.com", address: "172.31.18.6" },
  ]);
  assert.deepEqual(r.routed.map((x) => x.vmId), ["v3"]);
  assert.deepEqual(r.skipped.map((x) => [x.vmId, x.reason]), [
    ["v1", "another box has the same name"],
    ["v2", "another box has the same name"],
  ]);
  assert.ok(!r.cfg.includes("atlas."));
});

test("the same box listed twice under one name is one route", () => {
  const r = build([
    { vmId: "v1", hostname: "atlas.agents.example.com", address: "172.31.16.5" },
    { vmId: "v1", hostname: "atlas.agents.example.com", address: "172.31.16.5" },
  ]);
  assert.equal(r.routed.length, 1);
});

test("an agent with no address yet is skipped, not guessed", () => {
  const r = build([{ vmId: "v1", hostname: "atlas.agents.example.com", address: null }]);
  assert.equal(r.routed.length, 0);
  assert.equal(r.skipped[0]?.reason, "no address yet");
  assert.match(r.cfg, /    tcp-request content reject\n/);
  assert.match(r.cfg, /    http-request deny deny_status 404\n/);
});

test("IDN and odd characters are refused and never reach the config", () => {
  const evil = ["ätlas.example.com", "xn--tlas-loa.example.com", "a.example.com\n    server x 1.1.1.1:443", "a.example.com }", "A.EXAMPLE.COM"];
  const r = build(evil.map((hostname, i) => ({ vmId: `v${i}`, hostname, address: "172.31.16.5" })));
  assert.equal(r.routed.length, 0);
  assert.equal(r.skipped.length, evil.length);
  assert.ok(!r.cfg.includes("1.1.1.1"));
  assert.ok(!/xn--|ätlas|EXAMPLE/.test(r.cfg));
});

test("addresses outside the agents networks, or the network's own, are refused", () => {
  const cases: [string, string][] = [
    ["8.8.8.8", "the address is not on an agents network"],
    ["172.31.17.5", "the address is not on an agents network"],
    ["169.254.169.254", "the address is not on an agents network"],
    ["172.31.16.0", "the address is the network's own, its gateway's or the proxy's"],
    ["172.31.16.1", "the address is the network's own, its gateway's or the proxy's"],
    ["172.31.16.254", "the address is the network's own, its gateway's or the proxy's"],
    ["172.31.16.255", "the address is the network's own, its gateway's or the proxy's"],
    ["172.31.16.05", "the address is not on an agents network"],
    ["172.31.16.5:22", "the address is not on an agents network"],
  ];
  for (const [address, reason] of cases) {
    const r = build([{ vmId: "v", hostname: "atlas.agents.example.com", address }]);
    assert.equal(r.routed.length, 0, address);
    assert.equal(r.skipped[0]?.reason, reason, address);
  }
});

test("only the front network is served, and never a connection from an agents network", () => {
  const r = build([{ vmId: "v", hostname: "atlas.agents.example.com", address: "172.31.16.5" }]);
  const guard = `    tcp-request connection reject unless { dst ${FRONT} }\n    tcp-request connection reject if { src ${A} ${B} }`;
  assert.equal(r.cfg.split(guard).length - 1, 2, "both frontends carry the guard");
  assert.ok(!/default_backend tls_|default_backend http_/.test(r.cfg));
  assert.ok(!r.cfg.includes("stats socket"));
});

test("with no agents network the source rule is left out, the destination rule stays", () => {
  const r = build([], []);
  assert.ok(r.cfg.includes(`reject unless { dst ${FRONT} }`));
  assert.ok(!r.cfg.includes("src "));
});

test("the config passes haproxy -c, when haproxy or docker is here", () => {
  const r = build([
    { vmId: "v1", hostname: "atlas.203-0-113-7.sslip.io", address: "172.31.16.5" },
    { vmId: "v2", hostname: "zeus.agents.example.com", address: "172.31.18.9" },
  ]);
  const dir = mkdtempSync(join(tmpdir(), "fp-"));
  try {
    writeFileSync(join(dir, "haproxy.cfg"), r.cfg, { mode: 0o644 });
    chmodSync(dir, 0o755); // the image runs haproxy as its own user
    const haproxy = spawnSync("haproxy", ["-c", "-f", join(dir, "haproxy.cfg")], { encoding: "utf8" });
    if (!haproxy.error) {
      assert.equal(haproxy.status, 0, haproxy.stderr);
      return;
    }
    const image = "haproxy:3.2-alpine";
    if (spawnSync("docker", ["image", "inspect", image]).status !== 0) return; // nothing to check with here
    const run = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${dir}:/c:ro`, image, "haproxy", "-c", "-f", "/c/haproxy.cfg"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the archive is a tar that tar reads back", () => {
  const content = "global\n    log stdout\n";
  const tar = tarOneFile("next.cfg", content);
  assert.equal(tar.length % 512, 0);
  const dir = mkdtempSync(join(tmpdir(), "fp-tar-"));
  try {
    writeFileSync(join(dir, "a.tar"), tar);
    const r = spawnSync("tar", ["-xf", "a.tar"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dir, "next.cfg"), "utf8"), content);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => tarOneFile("../x", ""));
});

test("names under .internal are never routed: agents made with no public name", () => {
  const r = build([{ vmId: "v", hostname: "atlas.docker.internal", address: "172.31.16.5" }]);
  assert.equal(r.routed.length, 0);
  assert.equal(r.skipped[0]?.reason, "the agent has no public name");
});

test("the suffix from a host's setting", () => {
  assert.equal(domainSuffixOf({ mode: "sslip", ip: "203.0.113.7" }), "203-0-113-7.sslip.io");
  assert.equal(domainSuffixOf({ mode: "domain", domain: "agents.example.com" }), "agents.example.com");
  assert.equal(domainSuffixOf({ mode: "none" }), null);
  assert.equal(domainSuffixOf(null), null);
});

test("a subnet with anything after the prefix is not a subnet, and never reaches the config", () => {
  const evil = "172.31.18.0/24/ }\n    default_backend tls_0\n    #";
  assert.throws(() => buildFrontProxyConfig({ frontSubnet: FRONT, agentSubnets: [A, evil], routes: [] }), /not an agents subnet/);
  assert.throws(() => buildFrontProxyConfig({ frontSubnet: `${FRONT} }`, agentSubnets: [A], routes: [] }), /not a front subnet/);
  for (const bad of ["172.31.18.0/24 ", " 172.31.18.0/24", "172.31.18.0/24\n", "172.31.18.0", "172.31.18.0/33", "172.31.18.0/2/4", "172.31.256.0/24"]) {
    assert.equal(proxyAddressOn(bad), null, JSON.stringify(bad));
  }
});

test("names match exactly: a longer or shorter name is another name", () => {
  const r = build([{ vmId: "v", hostname: "atlas.example.com", address: "172.31.16.5" }]);
  assert.match(r.cfg, /-m str atlas\.example\.com \}/);
  assert.ok(!r.cfg.includes("-m end") && !r.cfg.includes("-m beg") && !r.cfg.includes("-m sub") && !r.cfg.includes("-m reg"));
  const two = build([
    { vmId: "v", hostname: "atlas.example.com", address: "172.31.16.5" },
    { vmId: "w", hostname: "atlas.example.com.evil.com", address: "172.31.16.6" },
    { vmId: "x", hostname: "x.atlas.example.com", address: "172.31.16.7" },
  ]);
  assert.equal(two.routed.length, 3);
  for (const [i, r] of two.routed.entries()) assert.match(two.cfg, new RegExp(`use_backend tls_${i} if \\{ req\\.ssl_sni,lower -m str ${r.hostname.replaceAll(".", "\\.")} \\}`));
});

test("# and quotes in a name are refused", () => {
  for (const hostname of ["at#las.example.com", 'at"las.example.com', "at'las.example.com", "atlas.example.com#"]) {
    assert.equal(isRoutableHostname(hostname), false, hostname);
  }
});

test("inCidr", () => {
  assert.ok(inCidr("172.31.16.5", A));
  assert.ok(!inCidr("172.31.17.5", A));
  assert.ok(!inCidr("x", A));
});

test("public names: a public IPv4 for sslip.io, a domain, or none", () => {
  assert.deepEqual(publicNamesSchema.parse({ mode: "sslip", ip: " 203.0.113.10 " }), { mode: "sslip", ip: "203.0.113.10" });
  assert.equal(publicNamesSchema.safeParse({ mode: "sslip", ip: "192.0.47.10" }).success, true);
  assert.deepEqual(publicNamesSchema.parse({ mode: "domain", domain: ".Agents.Example.com" }), { mode: "domain", domain: "agents.example.com" });
  assert.deepEqual(publicNamesSchema.parse({ mode: "none" }), { mode: "none" });
  for (const ip of ["10.0.0.1", "172.20.1.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "192.0.0.8", "1.2.3", "01.2.3.4", "::1"]) {
    assert.equal(publicNamesSchema.safeParse({ mode: "sslip", ip }).success, false, ip);
  }
  for (const domain of ["example", "ex ample.com", "*.example.com", "ëxample.com", "xn--xample-hva.com", "203-0-113-7.sslip.io", "1.2.3.4"]) {
    assert.equal(publicNamesSchema.safeParse({ mode: "domain", domain }).success, false, domain);
  }
});

test(".localhost names only in a proxy on this machine's loopback, and only those there (review of PR 909, finding 3)", () => {
  const routes: FrontProxyRoute[] = [
    { vmId: "v1", hostname: "atlas.localhost", address: "172.31.16.10" },
    { vmId: "v2", hostname: "beacon.agents.example.com", address: "172.31.16.11" },
  ];
  const open = buildFrontProxyConfig({ frontSubnet: FRONT, agentSubnets: [A], routes });
  assert.deepEqual(open.routed.map((r) => r.hostname), ["beacon.agents.example.com"]);
  assert.match(open.skipped.find((s) => s.hostname === "atlas.localhost")!.reason, /this machine only/);
  assert.doesNotMatch(open.cfg, /atlas\.localhost/);
  const local = buildFrontProxyConfig({ frontSubnet: FRONT, agentSubnets: [A], routes, loopbackOnly: true });
  assert.deepEqual(local.routed.map((r) => r.hostname), ["atlas.localhost"]);
  assert.doesNotMatch(local.cfg, /beacon/);
});
