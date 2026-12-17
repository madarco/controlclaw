import "server-only";
import { promises as dns } from "node:dns";
import { isIP } from "node:net";
import { eq, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { netLookupCache } from "@/lib/db/schema/ai-finding-review";
import {
  bareHost,
  clean,
  cymruOriginName,
  isPrivateAddress,
  parseCymruOrigin,
  parseRdapAsn,
  parseRdapDomain,
  parseRdapIp,
  rdapBaseForAsn,
  rdapBaseForDomain,
  rdapBaseForIp,
  registrableCandidates,
  type Bootstrap,
  type HostInfo,
} from "./net-lookup";

/**
 * The lookups behind a finding's host details (docs/plans/ai-log-review-agent.md, stage 3). They run
 * here, in the console, never on the firewall or an agent box, and never contact the host itself:
 *
 * - DNS through the console's resolver: A/AAAA for a name, PTR for an address, and Team Cymru's
 *   IP-to-ASN service (`origin.asn.cymru.com`, `asn.cymru.com`, TXT records).
 * - RDAP: IANA's bootstrap files (`data.iana.org/rdap/*.json`) say which registry to ask; then that
 *   registry (Verisign, RIPE, ARIN, …) for the domain, the address or the AS.
 *
 * Answers are kept in `net_lookup_cache` for every organization (they are public): 7 days, a "not
 * found" for 1 day, an error for 1 hour. At most two requests at a time to one RDAP server, 5 s each,
 * and a 429 keeps us off that server for 10 minutes.
 */

const DAY = 86_400_000;
const TTL = { ok: 7 * DAY, missing: DAY, error: 3_600_000, bootstrap: DAY };
const TIMEOUT_MS = 5000;
const PER_SERVER = 2;
const BACKOFF_MS = 10 * 60_000;
const UA = "ControlClaw-LogReview/1 (+https://controlclaw.com)";

type Cached<T> = { ok: true; value: T } | { ok: false; why: "missing" | "error" };

async function readCache<T>(key: string): Promise<Cached<T> | null> {
  const row = await db.query.netLookupCache.findFirst({ where: eq(netLookupCache.key, key) });
  if (!row || row.expiresAt.getTime() < Date.now()) return null;
  return row.value as Cached<T>;
}

async function writeCache<T>(key: string, value: Cached<T>, ttl: number): Promise<void> {
  const expiresAt = new Date(Date.now() + ttl);
  await db
    .insert(netLookupCache)
    .values({ key, value: value as Record<string, unknown>, expiresAt })
    .onConflictDoUpdate({ target: netLookupCache.key, set: { value: value as Record<string, unknown>, expiresAt } });
}

/** Look up through the cache. `run` returns the value, null for "not found", or throws. */
export async function cached<T>(key: string, run: () => Promise<T | null>, okTtl = TTL.ok): Promise<Cached<T>> {
  const hit = await readCache<T>(key);
  if (hit) return hit;
  let out: Cached<T>;
  let ttl: number;
  try {
    const v = await run();
    out = v === null ? { ok: false, why: "missing" } : { ok: true, value: v };
    ttl = v === null ? TTL.missing : okTtl;
  } catch {
    out = { ok: false, why: "error" };
    ttl = TTL.error;
  }
  await writeCache(key, out, ttl).catch(() => {});
  return out;
}

/** Drop expired answers (the daily prune). */
export async function pruneNetLookupCache(): Promise<number> {
  const res = await db.delete(netLookupCache).where(lt(netLookupCache.expiresAt, sql`now()`)).returning({ key: netLookupCache.key });
  return res.length;
}

// ---- RDAP over HTTP, politely ----

const inFlight = new Map<string, number>();
const backoffUntil = new Map<string, number>();

async function slot(server: string): Promise<() => void> {
  for (let i = 0; (inFlight.get(server) ?? 0) >= PER_SERVER; i++) {
    if (i > 50) throw new Error("RDAP server busy");
    await new Promise((r) => setTimeout(r, 100));
  }
  inFlight.set(server, (inFlight.get(server) ?? 0) + 1);
  return () => inFlight.set(server, Math.max(0, (inFlight.get(server) ?? 1) - 1));
}

/** GET a JSON document; null on 404. Only https, only RDAP servers named by IANA's bootstrap or IANA itself. */
export type FetchJson = (url: string) => Promise<unknown | null>;

/** The registries IANA's bootstrap files name, and IANA itself: the only hosts a lookup or a redirect may reach. */
const rdapHosts = new Set<string>(["data.iana.org"]);

function noteRdapHosts(boot: Bootstrap) {
  for (const [, urls] of boot.services) {
    for (const u of urls) {
      try {
        rdapHosts.add(new URL(u).hostname);
      } catch {
        /* not a URL */
      }
    }
  }
}

/** https, a name (never an address) and a registry IANA names. */
function allowedRdapUrl(url: string): URL {
  const u = new URL(url);
  if (u.protocol !== "https:" || isIP(u.hostname.replace(/^\[|\]$/g, "")) !== 0 || !rdapHosts.has(u.hostname)) throw new Error("not an RDAP server");
  return u;
}

const MAX_REDIRECTS = 3;

export const fetchJson: FetchJson = async (url) => {
  let u = allowedRdapUrl(url);
  // A registry may send us to another (ARIN to RIPE for a transferred range): each hop is checked.
  for (let hop = 0; ; hop++) {
    const server = u.host;
    if ((backoffUntil.get(server) ?? 0) > Date.now()) throw new Error("RDAP server asked us to wait");
    const release = await slot(server);
    let res: Response;
    try {
      res = await fetch(u, {
        headers: { accept: "application/rdap+json, application/json", "user-agent": UA },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: "manual",
      });
    } finally {
      release();
    }
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get("location");
      if (!to || hop >= MAX_REDIRECTS) throw new Error("RDAP redirect not followed");
      u = allowedRdapUrl(new URL(to, u).href);
      continue;
    }
    return readRdap(res, server);
  }
};

async function readRdap(res: Response, server: string): Promise<unknown | null> {
  {
    if (res.status === 404) return null;
    if (res.status === 429) {
      backoffUntil.set(server, Date.now() + BACKOFF_MS);
      throw new Error("RDAP rate limited");
    }
    if (!res.ok) throw new Error(`RDAP ${res.status}`);
    const text = await res.text();
    if (text.length > 512 * 1024) throw new Error("RDAP answer too large");
    return JSON.parse(text) as unknown;
  }
}

const BOOTSTRAP = { dns: "https://data.iana.org/rdap/dns.json", ipv4: "https://data.iana.org/rdap/ipv4.json", ipv6: "https://data.iana.org/rdap/ipv6.json", asn: "https://data.iana.org/rdap/asn.json" } as const;
const bootMemo = new Map<string, { at: number; boot: Bootstrap }>();

async function bootstrap(kind: keyof typeof BOOTSTRAP, get: FetchJson): Promise<Bootstrap | null> {
  const memo = bootMemo.get(kind);
  if (memo && Date.now() - memo.at < TTL.bootstrap) return memo.boot;
  const r = await cached<Bootstrap>(`rdap:bootstrap:${kind}`, async () => (await get(BOOTSTRAP[kind])) as Bootstrap | null, TTL.bootstrap);
  if (!r.ok || !Array.isArray(r.value?.services)) return null;
  noteRdapHosts(r.value);
  bootMemo.set(kind, { at: Date.now(), boot: r.value });
  return r.value;
}

// ---- DNS ----

function withTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("DNS timeout")), TIMEOUT_MS))]);
}

const notFound = (e: unknown) => ["ENOTFOUND", "ENODATA", "NXDOMAIN"].includes((e as { code?: string })?.code ?? "");

export type Resolver = {
  reverse(ip: string): Promise<string[]>;
  resolve4(name: string): Promise<string[]>;
  resolve6(name: string): Promise<string[]>;
  resolveTxt(name: string): Promise<string[][]>;
};

const systemResolver: Resolver = dns;

async function dnsOrNull<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await withTimeout(f());
  } catch (e) {
    if (notFound(e)) return null;
    throw e;
  }
}

// ---- One host ----

export type LookupDeps = { get?: FetchJson; resolver?: Resolver };

async function asnOf(ip: string, d: Required<LookupDeps>): Promise<{ asn: number; asName: string | null; country: string | null } | null> {
  const name = cymruOriginName(ip);
  if (!name) return null;
  const origin = await cached(`asn:ip:${ip}`, async () => {
    const txt = await dnsOrNull(() => d.resolver.resolveTxt(name));
    return txt?.[0] ? parseCymruOrigin(txt[0].join("")) : null;
  });
  if (!origin.ok) return null;
  const { asn, country } = origin.value;
  const asName = await cached(`asn:name:${asn}`, async () => {
    const boot = await bootstrap("asn", d.get);
    const base = boot && rdapBaseForAsn(boot, asn);
    if (base) {
      const j = await d.get(`${base}autnum/${asn}`);
      if (j) return parseRdapAsn(j);
    }
    // Cymru's own AS description: `"24940 | DE | ripencc | 2002-06-03 | HETZNER-AS, DE"`.
    const txt = await dnsOrNull(() => d.resolver.resolveTxt(`AS${asn}.asn.cymru.com`));
    return txt?.[0] ? clean(txt[0].join("").split("|")[4]) : null;
  });
  return { asn, asName: asName.ok ? asName.value : null, country };
}

/** Everything we can say about one host. Never throws: what failed is listed in `missing`. */
export async function lookupHost(rawHost: string, deps: LookupDeps = {}): Promise<HostInfo> {
  const d: Required<LookupDeps> = { get: deps.get ?? fetchJson, resolver: deps.resolver ?? systemResolver };
  const host = bareHost(rawHost);
  const kind = isIP(host) ? "ip" : "name";
  const info: HostInfo = { host, kind, addresses: [], ptr: null, owner: null, network: null, range: null, country: null, asn: null, asName: null, domain: null, registrar: null, registered: null, missing: [] };
  const miss = (what: string) => info.missing.push(what);

  if (kind === "ip") info.addresses = [host];
  else {
    const a = await cached(`dns:a:${host}`, async () => {
      const [v4, v6] = await Promise.all([dnsOrNull(() => d.resolver.resolve4(host)), dnsOrNull(() => d.resolver.resolve6(host))]);
      const all = [...(v4 ?? []), ...(v6 ?? [])].slice(0, 4);
      return all.length ? all : null;
    }, DAY);
    if (a.ok) info.addresses = a.value;
    else miss(a.why === "missing" ? "The name does not resolve" : "DNS did not answer");

    const domain = await cached(`rdap:domain:${host}`, async () => {
      const boot = await bootstrap("dns", d.get);
      if (!boot) throw new Error("no bootstrap");
      for (const name of registrableCandidates(host)) {
        const base = rdapBaseForDomain(boot, name);
        if (!base) continue;
        const j = await d.get(`${base}domain/${encodeURIComponent(name)}`);
        if (j) return parseRdapDomain(j);
      }
      return null;
    });
    if (domain.ok) Object.assign(info, domain.value);
    else miss(domain.why === "missing" ? "No registry record for the domain" : "The domain registry did not answer");
  }

  const ip = info.addresses[0];
  if (!ip) return info;
  if (isPrivateAddress(ip)) {
    info.network = "Private address";
    return info;
  }
  const [ptr, net, asn] = await Promise.all([
    cached(`dns:ptr:${ip}`, async () => {
      const names = await dnsOrNull(() => d.resolver.reverse(ip));
      return names?.[0] ? clean(names[0]) : null;
    }),
    cached(`rdap:ip:${ip}`, async () => {
      const boot = await bootstrap(isIP(ip) === 6 ? "ipv6" : "ipv4", d.get);
      const base = boot && rdapBaseForIp(boot, ip);
      if (!base) return null;
      const j = await d.get(`${base}ip/${ip}`);
      return j ? parseRdapIp(j) : null;
    }),
    asnOf(ip, d).catch(() => null),
  ]);
  if (ptr.ok) info.ptr = ptr.value;
  if (net.ok) Object.assign(info, net.value);
  else miss(net.why === "missing" ? "No registry record for the address" : "The address registry did not answer");
  if (asn) {
    info.asn = asn.asn;
    info.asName = asn.asName;
    info.country ??= asn.country;
  } else miss("No AS number for the address");
  return info;
}

/** The hosts of one finding, at most five, looked up side by side. */
export async function lookupHosts(hosts: readonly string[], deps: LookupDeps = {}): Promise<HostInfo[]> {
  return Promise.all([...new Set(hosts.map(bareHost))].slice(0, 5).map((h) => lookupHost(h, deps)));
}
