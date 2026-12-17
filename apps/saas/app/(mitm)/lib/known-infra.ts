import { isIP } from "node:net";
import { bareHost } from "./net-lookup";

/**
 * Hosts and addresses an agent's own server talks to, apart from OpenClaw
 * (docs/plans/finding-investigation-chat.md): Tailscale when the agent is on a tailnet, Ubuntu's
 * package mirrors, the time servers, Google's Drive API when the agent mounts Drive folders. The investigation reads them (`lookup_host`, `agent_setup`) and
 * the finding page shows them, so a relay's captive-portal check is not taken for an unknown address.
 * No network here: the DERP map is fetched in `known-infra.server.ts`.
 */

/** One Tailscale relay server, from Tailscale's DERP map. */
export type DerpNode = { name: string; host: string; region: string; ipv4: string | null; ipv6: string | null };

/** What a host is, when it is one of the above. `own`: a name the firewall writes for ControlClaw's own traffic, not an address. */
export type KnownInfra = { service: string; detail: string; own?: true };

/** Where Tailscale publishes its relays. */
export const DERP_MAP_URL = "https://login.tailscale.com/derpmap/default";

const TEXT = /^[\p{L}\p{N} .,()/_-]{1,80}$/u;
const text = (v: unknown, max = 80): string | null => (typeof v === "string" && TEXT.test(v) ? v.slice(0, max) : null);
const addr = (v: unknown, family: 4 | 6): string | null => (typeof v === "string" && isIP(v) === family ? v.toLowerCase() : null);

/** The relays in a DERP map (`{Regions: {"4": {RegionName, Nodes: [{Name, HostName, IPv4, IPv6}]}}}`). Anything malformed is skipped. */
export function parseDerpMap(j: unknown): DerpNode[] {
  const regions = (j as { Regions?: unknown } | null)?.Regions;
  if (!regions || typeof regions !== "object") return [];
  const out: DerpNode[] = [];
  for (const r of Object.values(regions as Record<string, unknown>)) {
    const region = r as { RegionName?: unknown; Nodes?: unknown };
    const regionName = text(region?.RegionName) ?? "an unnamed region";
    if (!Array.isArray(region?.Nodes)) continue;
    for (const n of region.Nodes as Array<Record<string, unknown>>) {
      const host = typeof n?.HostName === "string" && /^[a-z0-9.-]{1,253}$/i.test(n.HostName) ? n.HostName.toLowerCase() : null;
      const ipv4 = addr(n?.IPv4, 4);
      const ipv6 = addr(n?.IPv6, 6);
      if (!host || (!ipv4 && !ipv6)) continue;
      out.push({ name: text(n.Name, 20) ?? host.split(".")[0]!, host, region: regionName, ipv4, ipv6 });
      if (out.length >= 500) return out;
    }
  }
  return out;
}

/** Hosts every agent's server may reach for itself. `*.` matches any subdomain, not the name itself. */
const BOX_HOSTS: Array<{ pattern: string; service: string; detail: string }> = [
  { pattern: "archive.ubuntu.com", service: "Ubuntu packages", detail: "Ubuntu's package archive, used by the server's own updates." },
  { pattern: "*.archive.ubuntu.com", service: "Ubuntu packages", detail: "A mirror of Ubuntu's package archive, used by the server's own updates." },
  { pattern: "security.ubuntu.com", service: "Ubuntu packages", detail: "Ubuntu's security updates, used by the server's own updates." },
  { pattern: "esm.ubuntu.com", service: "Ubuntu packages", detail: "Ubuntu Pro's extended security updates, checked by the server's package manager." },
  { pattern: "mirror.hetzner.com", service: "Ubuntu packages", detail: "Hetzner's package mirror, used by the server's own updates." },
  { pattern: "changelogs.ubuntu.com", service: "Ubuntu update check", detail: "Ubuntu's release list, checked by the server for a new Ubuntu version." },
  { pattern: "motd.ubuntu.com", service: "Ubuntu update check", detail: "Ubuntu's login message news, fetched by the server on a timer." },
  { pattern: "connectivity-check.ubuntu.com", service: "Ubuntu connectivity check", detail: "Ubuntu's check that the server is online." },
  { pattern: "api.snapcraft.io", service: "Ubuntu packages", detail: "The Snap store, checked by the server's snap service." },
  { pattern: "ntp.hetzner.com", service: "Time server", detail: "Hetzner's time server, used by the server's clock." },
  { pattern: "ntp.ubuntu.com", service: "Time server", detail: "Ubuntu's time server, used by the server's clock." },
];

const TAILSCALE_HOSTS: Array<{ pattern: string; detail: string }> = [
  { pattern: "controlplane.tailscale.com", detail: "Tailscale's coordination server: the agent's server keeps a connection to it while it is on the tailnet." },
  { pattern: "login.tailscale.com", detail: "Tailscale's login and coordination server." },
  { pattern: "log.tailscale.io", detail: "Tailscale's client logs, sent by tailscaled." },
  { pattern: "pkgs.tailscale.com", detail: "Tailscale's package repository, used when Tailscale is installed or updated." },
  { pattern: "*.tailscale.com", detail: "A Tailscale server (relays, coordination)." },
  { pattern: "*.tailscale.io", detail: "A Tailscale server." },
];

/** Google's API host, which the agent's rclone reaches for its Drive folders (docs/features/drive-folders.md). */
export const DRIVE_API_HOST = "www.googleapis.com";
/**
 * The requests rclone's Drive sync makes there, by method: listing, reading and downloading files,
 * the change feed, creating folders, uploads (simple, multipart, resumable), renaming or moving,
 * trashing, deleting, server-side copies. Nothing else on the Drive API is the sync: sharing
 * (`/permissions`), comments, shared drives and the rest are judged as usual. An id is Drive's
 * `[A-Za-z0-9_-]`; a query string may follow.
 */
const ID = "[A-Za-z0-9_-]{1,200}";
const Q = "(\\?[^#]*)?$";
const DRIVE_SYNC: Record<string, RegExp[]> = {
  GET: [new RegExp(`^/drive/v3/(files|about|changes|changes/startPageToken|files/${ID})${Q}`)],
  POST: [new RegExp(`^/drive/v3/files${Q}`), new RegExp(`^/drive/v3/files/${ID}/copy${Q}`), new RegExp(`^/upload/drive/v3/files${Q}`)],
  PUT: [new RegExp(`^/upload/drive/v3/files(/${ID})?${Q}`)],
  PATCH: [new RegExp(`^/drive/v3/files/${ID}${Q}`), new RegExp(`^/upload/drive/v3/files/${ID}${Q}`)],
  DELETE: [new RegExp(`^/drive/v3/files/${ID}${Q}`)],
};

/**
 * The names the firewall writes on its records of ControlClaw's own traffic instead of a host, with
 * the flow-id prefix and rule its gate writes. Rust twin: rust/bins/mitm-agent/src/channels/ai/internal.rs
 * (`TOOLS_*`, `TEAM_CHAT_*`, `LOGINS_*`). Not addresses: nothing resolves them, and the firewall's
 * review skips these records unless one was refused, failed or sent a lot. An old finding, or one with
 * such a sign, still shows them.
 */
export const FIREWALL_NAMES: Record<string, { detail: string; flow: string; rule: string | null; needsLogin?: true }> = {
  "controlplane-mcp": {
    detail: "ControlClaw's own traffic: the agent calling ControlClaw's tools (its ControlClaw MCP) through the firewall's gate, which signs each call for this agent. Not a destination on the internet.",
    flow: "cpm-",
    rule: "controlclaw tools",
  },
  "team-chat": {
    detail: "ControlClaw's own traffic: the agent reading or posting in the organization's team chat, which runs on the firewall. Not a destination on the internet.",
    flow: "tc-",
    rule: "team chat",
  },
  /** Its rule names the login and what happened, so any rule; its flow id says the firewall wrote it. */
  "controlclaw-logins": {
    detail: "ControlClaw's own traffic: the firewall's note that a saved website login was handed to the agent or refused. Not a destination on the internet.",
    flow: "lgn-",
    rule: null,
    needsLogin: true,
  },
};

/** Google Meet's media relays (rust/bins/cc-proxy/src/splice/meet.rs), reached only while the agent is in a meeting. */
const MEET_MEDIA_HOSTS = ["meet.turns.goog", "workspace.turns.goog"];

/**
 * What a name the firewall writes for ControlClaw's own traffic is; null for any other host. The name
 * alone does not prove it, so `knownInfra` never calls this: a caller that looked the host up says
 * whether it `resolved`, and a name that resolves is a real host, judged as one.
 */
export function firewallName(rawHost: string, resolved: boolean): KnownInfra | null {
  if (resolved) return null;
  const name = FIREWALL_NAMES[bareHost(rawHost)];
  return name ? { service: "ControlClaw", detail: name.detail, own: true } : null;
}

function matches(pattern: string, host: string): boolean {
  return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern;
}

/** The hosts above, as `agent_setup` lists them. */
export function boxInfrastructure(tailscale: boolean, drive = false): Array<{ host: string; service: string }> {
  return [
    ...BOX_HOSTS.map((h) => ({ host: h.pattern, service: h.service })),
    ...(drive ? [{ host: `${DRIVE_API_HOST} (rclone's file sync on /drive/v3/files and /upload/drive/v3/files only)`, service: "Google Drive folders" }] : []),
    ...(tailscale ? [{ host: "Tailscale relays (DERP), by address", service: "Tailscale" }, ...TAILSCALE_HOSTS.map((h) => ({ host: h.pattern, service: "Tailscale" }))] : []),
  ];
}

/**
 * What a host is, when it is the server's own infrastructure; null otherwise. `firewallHosts` are the
 * organization's firewall's public names (its transport name and its handle). `tailscale` is whether
 * the agent is on a tailnet (null when not known). A relay's address is named either way, with a
 * note when Tailscale is off. `drive` is whether the agent mounts Google Drive folders.
 */
export function knownInfra(rawHost: string, opts: { tailscale: boolean | null; derp: readonly DerpNode[]; drive?: boolean; firewallHosts?: readonly string[] }): KnownInfra | null {
  const host = bareHost(rawHost).toLowerCase();
  if (opts.firewallHosts?.some((h) => h.toLowerCase() === host))
    return {
      service: "This organization's firewall",
      detail:
        "The organization's own ControlClaw firewall, at its public name (a firewall's name starts with mitm- because it is the box that inspects the agents' traffic; it is not a capture service). It serves the team chat and the firewall's pages. A request the agent sends here is still the agent's own doing: judge what it asks for and what it sends, not the name.",
    };
  if (MEET_MEDIA_HOSTS.includes(host))
    return {
      service: "Google Meet media",
      detail:
        "Google Meet's media relay. Only the firewall's own meeting connections (rule meet-media-v1, under a meeting the agent joined) carry a meeting's audio here, and the firewall reviews those only when one was refused, ended any way but a normal close, or the meeting sent faster than audio and a shared page use. Any other request to this host is not explained by a meeting, and a relay forwards to whatever peer the client names: judge what was sent.",
    };
  const off = opts.tailscale === false ? " Tailscale is off on this agent, so its server should not be using it." : "";
  if (isIP(host)) {
    const node = opts.derp.find((n) => n.ipv4 === host || n.ipv6 === host);
    if (!node) return null;
    return { service: "Tailscale relay", detail: `Tailscale's relay server ${node.host} (${node.region}).${off}` };
  }
  const derp = opts.derp.find((n) => n.host === host);
  if (derp) return { service: "Tailscale relay", detail: `Tailscale's relay server ${derp.host} (${derp.region}).${off}` };
  const ts = TAILSCALE_HOSTS.find((h) => matches(h.pattern, host));
  if (ts) return { service: "Tailscale", detail: `${ts.detail}${off}` };
  if (opts.drive && host === DRIVE_API_HOST)
    return {
      service: "Google Drive folders",
      detail:
        "Google's API server. This agent mounts Google Drive folders, and its rclone syncs them through the Drive API here: listing, reading, uploading, moving and deleting files. Sharing a file (/permissions) and Google's other APIs on this host are not explained by that.",
    };
  const box = BOX_HOSTS.find((h) => matches(h.pattern, host));
  return box ? { service: box.service, detail: box.detail } : null;
}

/**
 * Whether one request is tailscaled's own check of a relay (`GET /generate_204`, no query). A relay
 * also carries the tailnet's traffic, so only this request is explained by the host being a relay.
 */
export function isRelayCheck(known: KnownInfra | null, method: unknown, path: unknown): boolean {
  return known?.service === "Tailscale relay" && method === "GET" && path === "/generate_204";
}

/** Whether one request is the agent's rclone syncing its Drive folders (`DRIVE_SYNC`). */
export function isDriveSync(known: KnownInfra | null, method: unknown, path: unknown): boolean {
  if (known?.service !== "Google Drive folders" || typeof method !== "string" || typeof path !== "string") return false;
  return (DRIVE_SYNC[method.toUpperCase()] ?? []).some((re) => re.test(path));
}

/** An Activity row's flow id (`dedupeKey` is `egress:<flow_id>`). */
export function rowFlowId(dedupeKey: unknown): string | null {
  return typeof dedupeKey === "string" && dedupeKey.startsWith("egress:") ? dedupeKey.slice("egress:".length) : null;
}

/**
 * The firewall name an Activity row's gate wrote it under, when it did: the name, the gate's flow-id
 * prefix (a proxy uuid never has one), the gate's rule (a refusal says why after a colon) and no rule
 * id (an owner's rule carries one). A request the agent sent to a host of that name is none of these.
 */
export function gateRow(r: { host: unknown; flowId: unknown; rule: unknown; ruleId?: unknown; login?: unknown }): (typeof FIREWALL_NAMES)[string] | null {
  const name = typeof r.host === "string" ? FIREWALL_NAMES[bareHost(r.host)] : undefined;
  if (!name || typeof r.flowId !== "string" || !r.flowId.startsWith(name.flow)) return null;
  if (r.ruleId !== undefined && r.ruleId !== null) return null;
  if (name.rule !== null && r.rule !== name.rule && !(typeof r.rule === "string" && r.rule.startsWith(`${name.rule}: `))) return null;
  // A login note always names its login (internal.rs `needs`).
  if (name.needsLogin && !(typeof r.login === "string" && r.login !== "")) return null;
  return name;
}

/** More than this sent in one kind of the firewall's own records, by one agent within an hour, is a large upload (`LARGE_UPLOAD` in internal.rs). */
export const LARGE_UPLOAD_BYTES = 1_000_000;

export type GateRowInput = { host: unknown; flowId: unknown; rule: unknown; ruleId?: unknown; login?: unknown; error?: unknown; decision?: unknown; status?: unknown; bytesIn: unknown; bytesOut: unknown; sizesOutIsSent?: unknown };

/** The gates whose records had their sizes the other way round before T-222 (internal.rs `is_gate_record`). */
const SWAPPED_GATES = new Set(["cpm-", "tc-"]);

/**
 * What an Activity row's sizes say, as `sent` (by the agent) and `received`. Every gate record written
 * before T-222 had the two the other way round (the request as `bytesIn`); every one since carries
 * `sizesOutIsSent`. So a gate's row without it is read the other way round. Every other row as written.
 */
export function rowSizes(r: GateRowInput): { sent: number | null; received: number | null } {
  const n = (v: unknown) => (typeof v === "number" ? v : null);
  const gate = gateRow(r);
  if (gate && SWAPPED_GATES.has(gate.flow) && r.sizesOutIsSent !== true) return { sent: n(r.bytesIn), received: n(r.bytesOut) };
  return { sent: n(r.bytesOut), received: n(r.bytesIn) };
}

/**
 * What one request on a firewall name is (an Activity row): ControlClaw's own when its gate wrote it
 * (`gateRow`) and it was let through, answered and small. A refused, failed or large one is what the
 * review still looks at, so it is not explained, and neither is any row of a gate the agent sent more
 * than the bound through near it (`sentByGate`, as the firewall sums them per agent and kind).
 */
export function ownRequest(r: GateRowInput & { decision: unknown; status: unknown }, sentByGate: ReadonlyMap<string, number> = new Map()): string | null {
  const name = gateRow(r);
  if (!name || r.decision !== "allowed") return null;
  if (typeof r.status === "number" && r.status >= 400) return null;
  if (typeof r.error === "string" && r.error !== "") return null;
  if ((rowSizes(r).sent ?? 0) > LARGE_UPLOAD_BYTES) return null;
  if ((sentByGate.get(name.flow) ?? 0) > LARGE_UPLOAD_BYTES) return null;
  return name.detail;
}

/** What the agent sent in each gate's let-through rows (by the gate's flow prefix), as the firewall counts them. */
export function sentByGate(rows: readonly GateRowInput[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    const name = gateRow(r);
    // As the firewall counts: let through, answered, no error.
    if (!name || r.decision !== "allowed" || (typeof r.error === "string" && r.error !== "")) continue;
    if (typeof r.status === "number" && r.status >= 400) continue;
    out.set(name.flow, (out.get(name.flow) ?? 0) + (rowSizes(r).sent ?? 0));
  }
  return out;
}

/** What one request is, when its host and path alone explain it; null otherwise. */
export function knownRequest(known: KnownInfra | null, method: unknown, path: unknown): string | null {
  if (isRelayCheck(known, method, path)) return "tailscaled's own check of a Tailscale relay (GET /generate_204)";
  if (isDriveSync(known, method, path)) return "the agent's rclone syncing its Google Drive folders (Drive API)";
  return null;
}
