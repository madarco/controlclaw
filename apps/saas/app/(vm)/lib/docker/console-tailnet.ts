/**
 * The console on the owner's tailnet (docs/features/tailscale.md, "Remote access to a console on one
 * machine"), as data: the Tailscale container's names, its run arguments, its Serve config and how
 * its status is read. The Docker calls are in `console-tailnet.server.ts`.
 *
 * The console runs in a container and cannot run `tailscale serve` on the host. So it runs Tailscale
 * itself, in a container next to it (as the console relay): on the console's network only, in
 * userspace networking (no `/dev/net/tun`, no capability, the same on Docker Desktop and Linux), its
 * state in a volume. Tailscale Serve answers `https://<node>.<tailnet>.ts.net` with a Let's Encrypt
 * certificate and passes every request to the console. Nothing is published on the host.
 */

/** tailscale/tailscale v1.106.4, by its index digest (amd64 and arm64). */
export const TAILSCALE_IMAGE = "tailscale/tailscale:v1.106.4@sha256:f35eb2bb8142b452a8f3bd04b163406200c3a28cb11437b539efdec9bad23a9c";

/**
 * The tags the console asks for when it mints a key (an OAuth client). The owner's ACL names them:
 * members reach the console and the agents' and firewall's pages on 443; nothing tagged reaches
 * anything.
 */
export const TAILNET_TAGS = {
  console: "tag:controlclaw-console",
  agent: "tag:controlclaw-agent",
  firewall: "tag:controlclaw-firewall",
} as const;
export type TailnetRole = keyof typeof TAILNET_TAGS;

/**
 * The OAuth client's own tag. No machine carries it: it owns the three above in the tailnet policy,
 * which is what lets the client make a key with any one of them (Tailscale lets a client tag a key
 * only with its own tags as a whole, or with tags they own; a tag does not own itself).
 */
export const TAILNET_CLIENT_TAG = "tag:controlclaw";

/** The default node name of the console on the tailnet. */
export const DEFAULT_NODE_NAME = "controlclaw";

/** A node name Tailscale keeps as it is: one DNS label, lowercase. */
export const NODE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The Tailscale container and its state volume, by install. */
export function tailnetNames(install8: string): { container: string; volume: string } {
  return { container: `cc-${install8}-console-tailscale`, volume: `cc-${install8}-console-tailscale` };
}

export const TS_STATE_DIR = "/var/lib/tailscale";
export const TS_SERVE_FILE = `${TS_STATE_DIR}/serve.json`;
/** containerboot's socket, in the tmpfs: the root filesystem is read-only. */
export const TS_SOCKET = "/tmp/tailscaled.sock";

/**
 * Tailscale Serve's config: HTTPS on 443 for the node's own name (containerboot fills
 * `${TS_CERT_DOMAIN}`), every path to the console on its network. Never Funnel: the console stays
 * off the internet.
 */
export function serveConfig(upstream: string): string {
  const site = "${TS_CERT_DOMAIN}:443";
  return `${JSON.stringify(
    {
      TCP: { "443": { HTTPS: true } },
      Web: { [site]: { Handlers: { "/": { Proxy: `http://${upstream}` } } } },
      AllowFunnel: { [site]: false },
    },
    null,
    2,
  )}\n`;
}

/**
 * The container's `docker create` arguments (after `create --name … --label …`). Userspace
 * networking, so no capability and no device; the root filesystem read-only, state in the volume.
 * The auth key is not here: it is given once, at the first start (`TS_AUTHKEY` in `authEnv`), and
 * kept out of the spec hash, so a new key never replaces a container that is already on the tailnet.
 */
export function tailnetRunArgs(o: { consoleNetwork: string; volume: string; image: string; hostname: string }): string[] {
  return [
    "--network", o.consoleNetwork,
    "--restart", "unless-stopped",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,nosuid,size=16m",
    "--memory", "256m",
    "--pids-limit", "256",
    "--volume", `${o.volume}:${TS_STATE_DIR}`,
    "--env", "TS_USERSPACE=true",
    "--env", `TS_STATE_DIR=${TS_STATE_DIR}`,
    "--env", `TS_SOCKET=${TS_SOCKET}`,
    "--env", `TS_SERVE_CONFIG=${TS_SERVE_FILE}`,
    "--env", `TS_HOSTNAME=${o.hostname}`,
    // MagicDNS on the console would not change where it calls its boxes, but nothing needs it.
    "--env", "TS_ACCEPT_DNS=false",
    "--env", "TS_AUTH_ONCE=true",
    o.image,
  ];
}

/** What the console reads of `tailscale status --json`. */
export type TailnetStatus = {
  /** `Running` once on the tailnet; `NeedsLogin` without a usable key. */
  backendState: string;
  /** The node's MagicDNS name, without the trailing dot; null before it has one. */
  dnsName: string | null;
  /** The tailnet has HTTPS certificates on (`CertDomains`): Serve cannot answer HTTPS otherwise. */
  httpsOn: boolean;
  /** The node's tailnet addresses. */
  ips: string[];
};

/** `tailscale status --json`, read; null when it is not that. */
export function parseTailnetStatus(raw: string): TailnetStatus | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  const o = j as { BackendState?: unknown; Self?: { DNSName?: unknown; TailscaleIPs?: unknown }; CertDomains?: unknown };
  if (typeof o.BackendState !== "string") return null;
  const dns = typeof o.Self?.DNSName === "string" ? o.Self.DNSName.replace(/\.$/, "") : "";
  const ips = Array.isArray(o.Self?.TailscaleIPs) ? o.Self.TailscaleIPs.filter((x): x is string => typeof x === "string") : [];
  return {
    backendState: o.BackendState,
    dnsName: dns && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(dns) ? dns.toLowerCase() : null,
    httpsOn: Array.isArray(o.CertDomains) && o.CertDomains.length > 0,
    ips,
  };
}

/** A `ts.net` name as a browser origin; null for anything else (nothing else is ever taken). */
export function tailnetOrigin(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name.trim().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/.test(n)) return null;
  return `https://${n}`;
}

/** Which kind of Tailscale credential a pasted value is; null when it is neither. */
export function credentialKind(secret: string): "oauth" | "authkey" | null {
  const s = secret.trim();
  if (/^tskey-client-[A-Za-z0-9]+-[A-Za-z0-9]+$/.test(s)) return "oauth";
  if (/^tskey-auth-[A-Za-z0-9]+-[A-Za-z0-9]+$/.test(s)) return "authkey";
  return null;
}

/**
 * The body of Tailscale's create-key call (`POST /api/v2/tailnet/-/keys`): one machine, once,
 * pre-approved, tagged, valid ten minutes. Not ephemeral: Tailscale removes an ephemeral machine
 * that is offline for a while, and a stopped agent or a sleeping console host would come back with
 * no name. The console removes the machines it made instead (`deleteTailnetDevice`).
 */
export function mintKeyBody(role: TailnetRole, description: string): Record<string, unknown> {
  return {
    capabilities: {
      devices: {
        create: { reusable: false, ephemeral: false, preauthorized: true, tags: [TAILNET_TAGS[role]] },
      },
    },
    expirySeconds: 600,
    // Tailscale takes letters, digits, spaces and dashes, up to 50.
    description: description.replace(/[^A-Za-z0-9 -]/g, "-").slice(0, 50),
  };
}
