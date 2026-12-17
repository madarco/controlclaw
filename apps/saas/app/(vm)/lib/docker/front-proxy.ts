/**
 * The front proxy of a Docker host (docs/plans/docker-provider.md §3.5): one HAProxy container per
 * host that publishes the host's `:443` and `:80` and hands each connection to the agent that owns
 * the name, by SNI on 443 (TLS passthrough: each agent keeps its own key and certificate) and by
 * Host on 80 (so Let's Encrypt's HTTP-01 reaches the agent). This file is the part with no process
 * or network: names, addresses and the config. The calls are in `front-proxy.server.ts`.
 *
 * Why HAProxy: our proxy box at Hetzner is HAProxy doing exactly this (docs/infrastructure.md
 * §4.4b), its SNI and Host routing are built in (Caddy needs the layer4 plugin, a custom build),
 * the official image is about 15 MB compressed and runs as an unprivileged user, and a reload
 * (`USR2` to the master) hands the listening sockets to the new worker while the old one finishes
 * its open connections.
 *
 * Client-safe (no Node modules): the schema of the Private cloud page uses the name checks.
 */

/** HAProxy 3.2 (LTS), the official Alpine image, pinned by its multi-arch digest. */
export const FRONT_PROXY_IMAGE = "haproxy:3.2-alpine@sha256:6e68cf7542cc9e23f052ce6bf95af9d3373685fe1f766caa58a6620188f34099";

/** Inside the container it listens on high ports, so it needs no capability at all. */
export const INNER_HTTPS_PORT = 8443;
export const INNER_HTTP_PORT = 8080;

/** The config lives on the proxy's own volume (the image makes this folder the haproxy user's). */
export const CONFIG_DIR = "/var/lib/haproxy";
export const CONFIG_FILE = `${CONFIG_DIR}/haproxy.cfg`;
export const NEXT_CONFIG_FILE = `${CONFIG_DIR}/next.cfg`;
/** A copy of the config the running proxy was last told to load: a sync compares with this one. */
export const LOADED_CONFIG_FILE = `${CONFIG_DIR}/loaded.cfg`;

export function frontProxyNames(install8: string) {
  return {
    container: `cc-${install8}-frontproxy`,
    network: `cc-${install8}-front`,
    volume: `cc-${install8}-frontproxy`,
  };
}

/** What a second console on the same host is told (one console per Docker host). */
export const OTHER_CONSOLE =
  "This Docker server's ports 80 and 443 are used by another ControlClaw console. Use one console per server.";

// ---------------------------------------------------------------------------------------------
// Addresses

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isIPv4(s: string): boolean {
  const m = IPV4.exec(s);
  return !!m && m.slice(1).every((o) => Number(o) <= 255 && String(Number(o)) === o);
}

function toInt(ip: string): number {
  return ip.split(".").reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
}

function toIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** `[first, last]` of an IPv4 CIDR, or null when it is not one. */
export function cidrRange(cidr: string): [number, number] | null {
  // The whole string: anything after the prefix (a second `/`, a space, a line) is not a CIDR. The
  // subnets go into the config as they are.
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr);
  if (!m) return null;
  const [, ip, bits] = m;
  const n = Number(bits);
  if (!isIPv4(ip) || n > 32) return null;
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
  const start = (toInt(ip) & mask) >>> 0;
  return [start, (start + 2 ** (32 - n) - 1) >>> 0];
}

export function inCidr(ip: string, cidr: string): boolean {
  const r = cidrRange(cidr);
  if (!r || !isIPv4(ip)) return false;
  const v = toInt(ip);
  return v >= r[0] && v <= r[1];
}

/**
 * The front proxy's fixed address on an organization's agents network: the last usable address of
 * the subnet (`.254` of a /24). Agents take addresses from the bottom, and their UFW lets 80 and
 * 443 in from this address alone.
 */
export function proxyAddressOn(subnet: string): string | null {
  const r = cidrRange(subnet);
  return r && r[1] - r[0] >= 3 ? toIp(r[1] - 1) : null;
}

/**
 * The front network's subnet: a free /24 in 172.31.0.0/16, taken from the top so it stays out of
 * the way of the organizations' pairs, which are taken from the bottom (`freeSubnetPairs`).
 */
export function pickFrontSubnet(used: string[]): string | null {
  for (let c = 255; c >= 16; c--) {
    // 251 and 252 are `controlclaw up --local`'s.
    if (c === 251 || c === 252) continue;
    const net = `172.31.${c}.0/24`;
    const [lo, hi] = cidrRange(net)!;
    if (!used.some((u) => {
      const r = cidrRange(u.trim());
      return !!r && r[0] <= hi && lo <= r[1];
    })) return net;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Names

/**
 * A name the proxy routes: lower-case ASCII letters, digits and hyphens, in dot-separated labels of
 * 1 to 63 characters, 253 in all, at least two labels. Nothing else reaches the config: no IDN
 * (Unicode or `xn--`), no wildcard, no underscore, no trailing dot, no space or line break.
 */
export function isRoutableHostname(name: string): boolean {
  if (name.length > 253 || name !== name.toLowerCase()) return false;
  const labels = name.split(".");
  if (labels.length < 2) return false;
  return labels.every((l) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l) && !/^xn--/.test(l) && !/^[a-z0-9]{2}--/.test(l));
}

/**
 * The suffix a new agent on a host gets from the host's setting: `203-0-113-7.sslip.io`, the
 * owner's domain, or null (no public names).
 */
export function domainSuffixOf(n: { mode: "sslip"; ip: string } | { mode: "domain"; domain: string } | { mode: "local" } | { mode: "none" } | null | undefined): string | null {
  if (n?.mode === "sslip") return sslipSuffix(n.ip);
  if (n?.mode === "domain") return n.domain;
  if (n?.mode === "local") return LOCAL_SUFFIX;
  return null;
}

/** This machine's own names (`local`): `<agent>.localhost`, which browsers send to this machine. */
export const LOCAL_SUFFIX = "localhost";

/** The first label of every agent's widget site: `sandbox.<agent's name>` (the role's Caddyfile). */
export const WIDGET_SANDBOX_LABEL = "sandbox";

/**
 * Names under `.internal` (the name space ICANN keeps for private use) are never routed: an agent
 * created on a host with no public address is named there, and keeps no public pages if the host
 * later gets one.
 */
export const PRIVATE_SUFFIX = "internal";

/** The `sslip.io` suffix for a public IPv4 address: `203-0-113-7.sslip.io` (own-cloud-key.md §4). */
export function sslipSuffix(ip: string): string {
  return `${ip.replaceAll(".", "-")}.sslip.io`;
}

// ---------------------------------------------------------------------------------------------
// The config

/** One box the proxy may route to: a name from its row, the address its container has on its org's agents network. */
export type FrontProxyRoute = { vmId: string; hostname: string; address: string | null };

export type FrontProxyConfigInput = {
  /** The front network's subnet. Only connections that arrive there (the published ports) are served. */
  frontSubnet: string;
  /**
   * Every agents subnet of this console on the host, joined or not. A connection from any of them is
   * refused, and a route's address must be in one of them.
   */
  agentSubnets: string[];
  routes: FrontProxyRoute[];
  /**
   * The proxy publishes on this machine's loopback only (Agents' pages: Only this machine). Then it
   * routes `.localhost` names only; otherwise it never routes one: a `.localhost` agent must not be
   * reachable from the network by naming it in SNI.
   */
  loopbackOnly?: boolean;
};

export type FrontProxyConfig = {
  cfg: string;
  routed: { vmId: string; hostname: string; address: string }[];
  skipped: { vmId: string; hostname: string; reason: string }[];
};

/**
 * The HAProxy config for the routes. Pure: the same routes give the same text, in name order.
 *
 * - A route is kept only when its name is routable, its address is IPv4 inside one of
 *   `agentSubnets` and is not the subnet's first, last or the proxy's own, and no other box claims
 *   the same name. Everything else is skipped with a reason, never guessed.
 * - A connection is refused unless its destination is on the front network (it came in through the
 *   published ports) and its source is not an agents network. An agent can reach the proxy's
 *   address on its own network, and could name another organization's agent in SNI or Host: these
 *   two rules are what stop it.
 * - An unknown name is refused: no default backend.
 */
export function buildFrontProxyConfig(input: FrontProxyConfigInput): FrontProxyConfig {
  if (!proxyAddressOn(input.frontSubnet)) throw new Error(`not a front subnet: ${input.frontSubnet}`);
  // Refused, not dropped: a subnet left out of the source rule would be a network let in.
  const agentSubnets = [...new Set(input.agentSubnets)].sort();
  for (const s of agentSubnets) if (!proxyAddressOn(s)) throw new Error(`not an agents subnet: ${JSON.stringify(s)}`);

  const skipped: FrontProxyConfig["skipped"] = [];
  const candidates: { vmId: string; hostname: string; address: string }[] = [];
  const seen = new Set<string>();
  for (const r of input.routes) {
    const hostname = r.hostname.trim();
    const key = `${r.vmId}\n${hostname}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const skip = (reason: string) => skipped.push({ vmId: r.vmId, hostname, reason });
    if (!isRoutableHostname(hostname)) {
      skip("the name is not a plain ASCII host name");
      continue;
    }
    if (hostname.endsWith(`.${PRIVATE_SUFFIX}`)) {
      skip("the agent has no public name");
      continue;
    }
    const local = hostname.endsWith(`.${LOCAL_SUFFIX}`);
    if (local && !input.loopbackOnly) {
      skip("the name is for this machine only, and this proxy is not on its loopback");
      continue;
    }
    if (!local && input.loopbackOnly) {
      skip("this proxy serves this machine's .localhost names only");
      continue;
    }
    if (!r.address) {
      skip("no address yet");
      continue;
    }
    const subnet = agentSubnets.find((s) => inCidr(r.address!, s));
    if (!subnet) {
      skip("the address is not on an agents network");
      continue;
    }
    const [first, last] = cidrRange(subnet)!;
    const a = toInt(r.address);
    if (a === first || a === last || a === first + 1 || r.address === proxyAddressOn(subnet)) {
      skip("the address is the network's own, its gateway's or the proxy's");
      continue;
    }
    candidates.push({ vmId: r.vmId, hostname, address: r.address });
  }

  // A name two boxes claim goes to neither.
  const owners = new Map<string, Set<string>>();
  for (const c of candidates) owners.set(c.hostname, (owners.get(c.hostname) ?? new Set()).add(c.vmId));
  const routed = candidates
    .filter((c) => {
      if ((owners.get(c.hostname)?.size ?? 0) > 1) {
        skipped.push({ vmId: c.vmId, hostname: c.hostname, reason: "another box has the same name" });
        return false;
      }
      return true;
    })
    .sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0));

  const sni = "req.ssl_sni,lower";
  const host = "req.hdr(host),field(1,:),lower";
  const guard = [
    `    tcp-request connection reject unless { dst ${input.frontSubnet} }`,
    ...(agentSubnets.length ? [`    tcp-request connection reject if { src ${agentSubnets.join(" ")} }`] : []),
  ];

  const lines = [
    "# Written by the ControlClaw console: the front proxy of this Docker host. Do not edit it:",
    "# the console writes it again from its rows (syncFrontProxyRoutes) after a box is made or removed.",
    "global",
    "    log stdout format raw local0 notice",
    // With 256 MB for the container: at most about 30 kB per connection, buffers included.
    "    maxconn 4096",
    // A reload leaves the old worker to finish its connections (noVNC, terminals) for up to an hour.
    "    hard-stop-after 1h",
    "",
    "defaults",
    "    log global",
    "    option dontlognull",
    "    timeout connect 5s",
    "    timeout client 1h",
    "    timeout server 1h",
    "    timeout tunnel 1h",
    "    timeout client-fin 30s",
    "    timeout server-fin 30s",
    "    timeout http-request 10s",
    "",
    "frontend https_in",
    "    mode tcp",
    `    bind :${INNER_HTTPS_PORT}`,
    ...guard,
    "    tcp-request inspect-delay 5s",
    "    tcp-request content reject unless { req.ssl_hello_type 1 }",
    ...routed.map((r) => `    acl known ${sni} -m str ${r.hostname}`),
    routed.length ? "    tcp-request content reject unless known" : "    tcp-request content reject",
    ...routed.map((r, i) => `    use_backend tls_${i} if { ${sni} -m str ${r.hostname} }`),
    "    default_backend refuse_tcp",
    "",
    "frontend http_in",
    "    mode http",
    `    bind :${INNER_HTTP_PORT}`,
    ...guard,
    ...routed.map((r) => `    acl known ${host} -m str ${r.hostname}`),
    routed.length ? "    http-request deny deny_status 404 unless known" : "    http-request deny deny_status 404",
    ...routed.map((r, i) => `    use_backend http_${i} if { ${host} -m str ${r.hostname} }`),
    "    default_backend refuse_http",
    "",
    "backend refuse_tcp",
    "    mode tcp",
    "",
    "backend refuse_http",
    "    mode http",
    "    http-request deny deny_status 404",
    "",
  ];
  routed.forEach((r, i) => {
    lines.push(`# ${r.hostname} (${r.vmId.replace(/[^A-Za-z0-9_-]/g, "")})`);
    lines.push(`backend tls_${i}`, "    mode tcp", `    server box ${r.address}:443`, "");
    lines.push(`backend http_${i}`, "    mode http", `    server box ${r.address}:80`, "");
  });
  return { cfg: lines.join("\n"), routed, skipped };
}
