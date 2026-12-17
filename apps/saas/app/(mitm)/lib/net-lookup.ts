/**
 * What a finding's hosts are, from public sources (docs/plans/ai-log-review-agent.md, stage 3): the
 * parsing half, with no network, so the tests run on recorded answers. The lookups themselves are in
 * `net-lookup.server.ts`.
 *
 * Every string here comes from a registry or a DNS answer that whoever runs the host may have
 * written. It is shown as data and cut short; the investigating agent is told it is untrusted.
 */

import { isIP } from "node:net";

/** One host on a finding, as the finding page, the email and the agent show it. */
export type HostInfo = {
  host: string;
  /** `ip` for a literal address, `name` otherwise. */
  kind: "ip" | "name";
  /** The addresses a name resolved to (at most 4), or the address itself. */
  addresses: string[];
  /** Reverse DNS of the first address. */
  ptr: string | null;
  /** The network's owner (RDAP registrant), e.g. `Hetzner Online GmbH`. */
  owner: string | null;
  /** The network's name and range (RDAP), e.g. `CLOUD-NBG1`, `49.12.224.0 - 49.12.239.255`. */
  network: string | null;
  range: string | null;
  country: string | null;
  asn: number | null;
  asName: string | null;
  /** For a name: the registrar and when the domain was registered (RDAP). */
  domain: string | null;
  registrar: string | null;
  registered: string | null;
  /** What could not be looked up, in plain words. */
  missing: string[];
  /** The agent's server's own infrastructure (a Tailscale relay, a package mirror), when it is (`known-infra.ts`). */
  known?: { service: string; detail: string; own?: true } | null;
};

export type PortInfo = { port: number; service: string; description: string };

const TEXT_MAX = 120;

/** A registry string, shown as data: one line, cut short. */
export function clean(s: unknown): string | null {
  if (typeof s !== "string") return null;
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, TEXT_MAX) : null;
}

// ---- RDAP bootstrap (RFC 9224) ----

export type Bootstrap = { services: Array<[string[], string[]]> };

/** The RDAP base URL for a domain's TLD, https first. */
export function rdapBaseForDomain(boot: Bootstrap, domain: string): string | null {
  const labels = domain.toLowerCase().split(".");
  // The longest matching suffix wins (a bootstrap entry can name more than a TLD).
  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join(".");
    for (const [names, urls] of boot.services) if (names.includes(suffix)) return pickUrl(urls);
  }
  return null;
}

function pickUrl(urls: string[]): string | null {
  const u = urls.find((x) => x.startsWith("https://")) ?? null;
  return u ? (u.endsWith("/") ? u : `${u}/`) : null;
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
}

function ipv6ToBigInt(ip: string): bigint {
  const [head, tail] = ip.split("::");
  const parts = (s: string | undefined) => (s ? s.split(":").filter(Boolean) : []);
  let h = parts(head);
  let t = parts(tail);
  // An embedded IPv4 tail.
  const fix = (a: string[]) => {
    const last = a[a.length - 1];
    if (last && last.includes(".")) {
      const n = ipv4ToInt(last);
      return [...a.slice(0, -1), ((n >>> 16) & 0xffff).toString(16), (n & 0xffff).toString(16)];
    }
    return a;
  };
  h = fix(h);
  t = fix(t);
  const all = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  return all.reduce((n, p) => (n << BigInt(16)) + BigInt(parseInt(p || "0", 16)), BigInt(0));
}

/** Whether `ip` is in `cidr` (both of one family). */
export function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split("/");
  const fam = isIP(ip);
  if (!base || fam === 0 || isIP(base) !== fam) return false;
  if (fam === 4) {
    const bits = Number(bitsRaw ?? 32);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((ipv4ToInt(ip) & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
  }
  const bits = BigInt(bitsRaw ?? 128);
  const shift = BigInt(128) - bits;
  return ipv6ToBigInt(ip) >> shift === ipv6ToBigInt(base) >> shift;
}

/** The RDAP base URL for an address (the IPv4 or IPv6 bootstrap file). */
export function rdapBaseForIp(boot: Bootstrap, ip: string): string | null {
  let best: { bits: number; url: string | null } | null = null;
  for (const [cidrs, urls] of boot.services) {
    for (const c of cidrs) {
      if (!inCidr(ip, c)) continue;
      const bits = Number(c.split("/")[1] ?? 0);
      if (!best || bits > best.bits) best = { bits, url: pickUrl(urls) };
    }
  }
  return best?.url ?? null;
}

/** The RDAP base URL for an AS number (`asn.json` lists ranges such as `"1-1876"`). */
export function rdapBaseForAsn(boot: Bootstrap, asn: number): string | null {
  for (const [ranges, urls] of boot.services) {
    for (const r of ranges) {
      const [lo, hi] = r.split("-").map(Number);
      if (lo !== undefined && asn >= lo && asn <= (hi ?? lo)) return pickUrl(urls);
    }
  }
  return null;
}

// ---- RDAP answers ----

type RdapEntity = { roles?: string[]; vcardArray?: [string, Array<[string, unknown, string, unknown]>]; entities?: RdapEntity[] };

function vcard(e: RdapEntity, field: string): string | null {
  const rows = Array.isArray(e.vcardArray?.[1]) ? e.vcardArray![1] : [];
  const row = rows.find((v) => Array.isArray(v) && v[0] === field);
  return row ? clean(row[3]) : null;
}

/** The first entity (depth first) with this role, preferring an organisation. */
function entityWith(list: RdapEntity[] | undefined, role: string): RdapEntity | null {
  const all: RdapEntity[] = [];
  // A registry's answer is not trusted to have the right shape.
  const walk = (l: unknown) => {
    if (!Array.isArray(l)) return;
    for (const e of l as RdapEntity[]) {
      if (!e || typeof e !== "object") continue;
      all.push(e);
      walk(e.entities);
    }
  };
  walk(list);
  const withRole = all.filter((e) => Array.isArray(e.roles) && e.roles.includes(role));
  return withRole.find((e) => vcard(e, "kind") === "org") ?? withRole[0] ?? null;
}

/** An address's network from an RIR's RDAP answer. */
export function parseRdapIp(j: unknown): Pick<HostInfo, "owner" | "network" | "range" | "country"> {
  const o = (j ?? {}) as { name?: string; country?: string; startAddress?: string; endAddress?: string; entities?: RdapEntity[] };
  const owner = entityWith(o.entities, "registrant") ?? entityWith(o.entities, "administrative");
  return {
    owner: owner ? vcard(owner, "fn") : null,
    network: clean(o.name),
    range: typeof o.startAddress === "string" && typeof o.endAddress === "string" ? clean(`${o.startAddress} - ${o.endAddress}`) : null,
    country: clean(o.country)?.slice(0, 2) ?? null,
  };
}

/** A domain's registrar and registration date from a registry's RDAP answer. */
export function parseRdapDomain(j: unknown): Pick<HostInfo, "domain" | "registrar" | "registered"> {
  const o = (j ?? {}) as { ldhName?: string; entities?: RdapEntity[]; events?: Array<{ eventAction?: string; eventDate?: string }> };
  const registrar = entityWith(o.entities, "registrar");
  const reg = Array.isArray(o.events) ? o.events.find((e) => e?.eventAction === "registration")?.eventDate : undefined;
  return {
    domain: clean(typeof o.ldhName === "string" ? o.ldhName.toLowerCase() : null),
    registrar: registrar ? vcard(registrar, "fn") : null,
    registered: reg && !Number.isNaN(Date.parse(reg)) ? new Date(reg).toISOString().slice(0, 10) : null,
  };
}

/** An AS's name from an RDAP autnum answer. */
export function parseRdapAsn(j: unknown): string | null {
  const o = (j ?? {}) as { name?: string; entities?: RdapEntity[] };
  const owner = entityWith(o.entities, "registrant");
  return (owner && vcard(owner, "fn")) ?? clean(o.name);
}

// ---- Team Cymru IP to ASN (DNS) ----

/** The query name for an address: `<reversed>.origin.asn.cymru.com` or `origin6`. */
export function cymruOriginName(ip: string): string | null {
  const fam = isIP(ip);
  if (fam === 4) return `${ip.split(".").reverse().join(".")}.origin.asn.cymru.com`;
  if (fam === 6) {
    const hex = ipv6ToBigInt(ip).toString(16).padStart(32, "0");
    return `${hex.split("").reverse().join(".")}.origin6.asn.cymru.com`;
  }
  return null;
}

/** `"24940 | 49.12.0.0/16 | DE | ripencc | 2019-03-04"` → 24940 and DE. The first AS when several. */
export function parseCymruOrigin(txt: string): { asn: number; country: string | null } | null {
  const [asns, , country] = txt.split("|").map((s) => s.trim());
  const asn = Number(asns?.split(" ")[0]);
  return Number.isInteger(asn) && asn > 0 ? { asn, country: country && /^[A-Z]{2}$/.test(country) ? country : null } : null;
}

// ---- Domains ----

/** The names to ask a registry for, most likely first: the last two labels, then three (`co.uk`). */
export function registrableCandidates(host: string): string[] {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length < 2) return [];
  const two = labels.slice(-2).join(".");
  return labels.length > 2 ? [two, labels.slice(-3).join(".")] : [two];
}

/** True for an address the internet cannot reach, where no registry answers. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    return ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10", "0.0.0.0/8"].some((c) => inCidr(ip, c));
  }
  if (isIP(ip) === 6) return ["::1/128", "fc00::/7", "fe80::/10"].some((c) => inCidr(ip, c));
  return false;
}

/** A name the firewall writes for ControlClaw's own traffic, as a host's details: nothing to look up. */
export function ownHostInfo(host: string): HostInfo {
  return { host: bareHost(host), kind: "name", addresses: [], ptr: null, owner: null, network: null, range: null, country: null, asn: null, asName: null, domain: null, registrar: null, registered: null, missing: [] };
}

/** A host as it appears on a finding: drop a port and IPv6 brackets. */
export function bareHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(1, h.indexOf("]") > 0 ? h.indexOf("]") : undefined);
  if (isIP(h) === 6) return h;
  return h.replace(/:\d+$/, "");
}

// ---- Ports (IANA service names, the ones the review sees) ----

const PORTS: Record<number, [string, string]> = {
  20: ["ftp-data", "FTP data"],
  21: ["ftp", "FTP"],
  22: ["ssh", "SSH remote login"],
  23: ["telnet", "Telnet"],
  25: ["smtp", "Mail transfer (SMTP)"],
  53: ["domain", "DNS"],
  80: ["http", "Web (HTTP)"],
  110: ["pop3", "Mail retrieval (POP3)"],
  123: ["ntp", "Network time (NTP)"],
  143: ["imap", "Mail retrieval (IMAP)"],
  389: ["ldap", "Directory (LDAP)"],
  443: ["https", "Web (HTTPS)"],
  445: ["microsoft-ds", "Windows file sharing (SMB)"],
  465: ["submissions", "Mail submission over TLS"],
  587: ["submission", "Mail submission"],
  636: ["ldaps", "Directory over TLS (LDAPS)"],
  853: ["domain-s", "DNS over TLS"],
  993: ["imaps", "IMAP over TLS"],
  995: ["pop3s", "POP3 over TLS"],
  1080: ["socks", "SOCKS proxy"],
  1194: ["openvpn", "OpenVPN"],
  1433: ["ms-sql-s", "Microsoft SQL Server"],
  1883: ["mqtt", "MQTT messaging"],
  2375: ["docker", "Docker API (unencrypted)"],
  2376: ["docker-s", "Docker API (TLS)"],
  3128: ["ndl-aas", "Often an HTTP proxy (Squid)"],
  3306: ["mysql", "MySQL"],
  3389: ["ms-wbt-server", "Windows Remote Desktop"],
  4444: ["krb524", "Often a remote shell listener"],
  5222: ["xmpp-client", "XMPP chat"],
  5432: ["postgresql", "PostgreSQL"],
  5900: ["rfb", "Remote screen (VNC)"],
  5938: ["teamviewer", "TeamViewer"],
  6379: ["redis", "Redis"],
  6667: ["ircu", "IRC chat"],
  8080: ["http-alt", "Web (HTTP), alternative port"],
  8443: ["pcsync-https", "Web (HTTPS), alternative port"],
  8883: ["secure-mqtt", "MQTT over TLS"],
  9001: ["etlservicemgr", "Often Tor relay traffic"],
  9050: ["tor-socks", "Tor SOCKS proxy"],
  9200: ["wap-wsp", "Often Elasticsearch"],
  11211: ["memcache", "Memcached"],
  27017: ["mongodb", "MongoDB"],
  51820: ["wireguard", "WireGuard VPN"],
};

/** The port's IANA service name and a plain description; `unknown` for one not in the table. */
export function portService(port: number): PortInfo {
  const p = PORTS[port];
  if (p) return { port, service: p[0], description: p[1] };
  return { port, service: "unknown", description: port >= 49152 ? "A dynamic or private port, no registered service" : "No common service on this port" };
}
