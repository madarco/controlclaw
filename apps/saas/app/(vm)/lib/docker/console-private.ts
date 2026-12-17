/**
 * A console with nothing public (docs/features/docker-agents.md, "A console with nothing public"),
 * as data: when it applies, the relay's names and config, and what a box is given. The Docker calls
 * are in `console-private.server.ts`. Everything here is unit tested.
 *
 * The console runs as a container on the same Docker as its boxes (`controlclaw console up`) with
 * no public address. Boxes on "This machine" then call it back at `https://console.controlclaw.internal`,
 * which is a small relay: the front proxy's HAProxy image, on each organization's `outside` network
 * at a fixed address and on the console's own network, terminating TLS with a certificate from the
 * console's callback CA and passing the boxes' paths only to the console. The console itself never
 * joins `outside`.
 */
import { isSelfHosted } from "@/lib/runtime-env";
import { addressIn } from "./docker-box";
import { PRIVATE_CONSOLE_NAME } from "./console-ca";

export { PRIVATE_CONSOLE_NAME };

/** The private callback, as boxes are given it. */
export const PRIVATE_CALLBACK_URL = `https://${PRIVATE_CONSOLE_NAME}`;

/** The relay's address on an organization's `outside` /24 (Docker gives the firewall a low one). */
export const RELAY_HOST = 253;

/** The relay's address on an `outside` subnet. */
export function relayAddressOn(outsideSubnet: string): string {
  return addressIn(outsideSubnet, RELAY_HOST);
}

/**
 * The paths boxes call on the console; the relay refuses every other one. Prefixes end in `/`, and
 * the MCP endpoint is matched whole, so `/api/mcp/agents` is not it.
 */
export const RELAY_PATH_PREFIXES = ["/api/vm-agent/", "/api/internal/ready-pool/"] as const;
export const RELAY_EXACT_PATHS = ["/api/mcp/agent"] as const;

type Env = Record<string, string | undefined>;

/**
 * Whether this console has a private callback for boxes on its own Docker: self-hosted, in the
 * console image (`CC_CONSOLE_CONTAINER`, with its network named in `CC_CONSOLE_NETWORK`), and no
 * public address for boxes (`VM_CALLBACK_BASE_URL` and `NEXT_PUBLIC_APP_URL` unset). The cloud is
 * never self-hosted, so it never gets here.
 */
export function privateCallbackEnabled(env: Env = process.env): boolean {
  if (!isSelfHosted(env)) return false;
  if (!env.CC_CONSOLE_CONTAINER?.trim() || !env.CC_CONSOLE_NETWORK?.trim()) return false;
  return !env.VM_CALLBACK_BASE_URL?.trim() && !env.NEXT_PUBLIC_APP_URL?.trim();
}

/** The relay's container and volume on the host, by install. */
export function relayNames(install8: string): { container: string; volume: string } {
  return { container: `cc-${install8}-console-relay`, volume: `cc-${install8}-console-relay` };
}

export const RELAY_CONFIG_DIR = "/var/lib/haproxy";
export const RELAY_CONFIG_FILE = `${RELAY_CONFIG_DIR}/haproxy.cfg`;
export const RELAY_PEM_FILE = `${RELAY_CONFIG_DIR}/relay.pem`;
export const RELAY_LOADED_FILE = `${RELAY_CONFIG_DIR}/loaded.cfg`;

/** Where the console listens on its own network (the Compose service and its port). */
export function consoleUpstream(env: Env = process.env): string {
  const host = env.CC_CONSOLE_SERVICE?.trim() || "console";
  const port = Number(env.PORT) || 3000;
  return `${host}:${port}`;
}

/**
 * The relay's HAProxy config. TLS for the one name, HTTP/1.1, the boxes' paths and nothing else,
 * to the console by its name on the console's network (Docker's resolver, so a restarted console
 * is found again). The certificate's fingerprint is in a comment, so a renewed certificate is a
 * new config and gets reloaded.
 */
export function relayConfig(o: { upstream: string; certFingerprint: string }): string {
  return [
    "# The console relay: boxes on this machine call the console back here (console.controlclaw.internal).",
    `# certificate ${o.certFingerprint}`,
    "global",
    "  log stdout format raw local0 notice",
    "  ssl-default-bind-options ssl-min-ver TLSv1.2",
    "defaults",
    "  mode http",
    "  log global",
    "  option httplog",
    "  timeout connect 5s",
    "  timeout client 5m",
    "  timeout server 5m",
    "  timeout http-request 30s",
    "resolvers docker",
    "  nameserver dns 127.0.0.11:53",
    "  hold valid 10s",
    "frontend callback",
    `  bind :443 ssl crt ${RELAY_PEM_FILE} alpn http/1.1`,
    `  http-request deny deny_status 421 unless { req.hdr(host),field(1,:) -i ${PRIVATE_CONSOLE_NAME} }`,
    // The path as the console will read it: HAProxy compares the raw one, and Next.js resolves dot
    // segments, encoded dots and backslashes, so `/api/vm-agent/../auth/...` would pass a prefix and
    // land elsewhere. Any of those, or an empty segment, is refused before the prefix is read.
    "  http-request deny deny_status 400 if { path -m sub /. } || { path -m sub // } || { path -m sub \\\\ } || { path -i -m sub %2e } || { path -i -m sub %2f } || { path -i -m sub %5c }",
    `  http-request deny deny_status 403 unless { path_beg ${RELAY_PATH_PREFIXES.join(" ")} } || { path ${RELAY_EXACT_PATHS.join(" ")} }`,
    // The boxes' paths take GET, and POST with JSON. Next runs a server action named in Next-Action
    // on any path it serves, a not-found one under these prefixes too (checked against Next 16): its
    // action and router headers are refused, and so is any other method or body type.
    "  http-request deny deny_status 405 unless METH_GET || METH_POST",
    "  http-request deny deny_status 400 if { req.hdr_cnt(next-action) gt 0 } || { req.hdr_cnt(rsc) gt 0 } || { req.hdr_cnt(next-router-state-tree) gt 0 } || { req.hdr_cnt(next-router-prefetch) gt 0 } || { req.hdr_cnt(next-router-segment-prefetch) gt 0 } || { req.hdr_cnt(next-url) gt 0 }",
    // Next's internal headers too (it strips or ignores them standalone; refused all the same).
    "  http-request deny deny_status 400 if { req.hdr_names,lower -m reg (^|,)(x-middleware-|x-invoke-) } || { req.hdr_cnt(x-nextjs-data) gt 0 } || { req.hdr_cnt(next-resume) gt 0 }",
    // Exactly one Content-Type, read whole (req.hdr splits on commas and matches any value; Node
    // keeps the first header): application/json, its parameters and no second type.
    "  http-request deny deny_status 400 if METH_POST !{ req.hdr_cnt(content-type) eq 1 }",
    "  http-request deny deny_status 400 if METH_POST !{ req.fhdr(content-type),lower -m reg ^application/json[[:blank:]]*(;[^,]*)?$ }",
    "  default_backend console",
    "backend console",
    `  server console ${o.upstream} resolvers docker init-addr last,libc,none`,
    "",
  ].join("\n");
}

/**
 * The relay's `docker create` arguments (after `create --name … --label …`). Port 443 is bound
 * without a capability: the namespace's own unprivileged-port floor is lowered to 443. Nothing is
 * published on the host.
 */
export function relayRunArgs(o: { consoleNetwork: string; volume: string; image: string }): string[] {
  return [
    "--network", o.consoleNetwork,
    "--restart", "unless-stopped",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m",
    "--sysctl", "net.ipv4.ip_unprivileged_port_start=443",
    // On the console's network and organizations' `outside`: it never routes between them.
    "--sysctl", "net.ipv4.ip_forward=0",
    "--memory", "128m",
    "--pids-limit", "128",
    "--volume", `${o.volume}:${RELAY_CONFIG_DIR}`,
    o.image,
    "haproxy", "-f", RELAY_CONFIG_FILE,
  ];
}

/**
 * What a box on This machine gets from a private callback: its vars, and the name added to its
 * `/etc/hosts` (`--add-host`). The role uses the vars only on the box container image.
 */
export function privateBoxVars(o: { caPem: string; pagesCaPem: string; relayIp: string; browserOrigin: string }): Record<string, string> {
  return {
    cc_console_ca_pem: o.caPem,
    // The firewall checks its agents' `.localhost` certificates with it (it calls them by name).
    cc_console_pages_ca_pem: o.pagesCaPem,
    cc_console_relay_ip: o.relayIp,
    cc_console_browser_origin: o.browserOrigin,
    // Remote access with Tailscale may put this box's pages on the owner's tailnet (tailscale.md): the
    // role's Serve site and helper, on the box container image only. Never sent anywhere else.
    cc_tailnet_serve: "true",
  };
}

/** The `--add-host` entry that points the console's private name at the relay. */
export function privateAddHost(relayIp: string): string {
  return `${PRIVATE_CONSOLE_NAME}:${relayIp}`;
}

/** Where a box keeps the console's callback CA (the role writes the same file). */
export const BOX_CONSOLE_CA_FILE = "/etc/controlclaw/console-ca.pem";

/** The console's address in the owner's browser (`BETTER_AUTH_URL`), as an origin; null when unusable. */
export function browserOrigin(env: Env = process.env): string | null {
  try {
    return new URL(env.BETTER_AUTH_URL ?? "").origin;
  } catch {
    return null;
  }
}

/** The label a box image carries with what it can do (scripts/box-image/build.sh, from its marker). */
export const FEATURES_LABEL = "com.controlclaw.features";
/** What a private callback and `.localhost` pages need from the box image (its role and its Rust). */
export const PRIVATE_FEATURE = "console-private";

/** What the private feature check is asked about: which image, and why it matters here. */
export type PrivateImageCheck = {
  image: string;
  /** The image's label, split; null when `docker image inspect` could not read it. */
  labelled: string[] | null;
  /** The host-built `base` image: it runs the role from its repo at create and carries no label. */
  builtOnHost: boolean;
  /** The operator's own `DOCKER_BOX_IMAGE`, not a release's image. */
  own: boolean;
  /** The new agent's image, or the image the organization's firewall was made from. */
  of: "agent" | "firewall";
  /** The console has no public address (else only the `.localhost` pages need it). */
  privateCallback: boolean;
};

/**
 * Why a box made from this image cannot use the private callback or `.localhost` pages: its label
 * (`FEATURES_LABEL`, written at its build from what was really installed, never a version number)
 * does not list `console-private`, or could not be read. Null when usable.
 */
export function privateFeatureProblem(c: PrivateImageCheck): string | null {
  // `labelled`: the image's label, not a box's reported features (software.test.ts reads those).
  if (c.builtOnHost || c.labelled?.includes(PRIVATE_FEATURE)) return null;
  const need = c.privateCallback ? "call this console back on its private name" : "serve its pages at a .localhost name";
  const instead = c.privateCallback ? " Or give the console a public address (controlclaw console up --public-url or --quick-tunnel)." : "";
  if (c.of === "firewall")
    return `This organization's firewall was made from the box image ${c.image}, which cannot ${need}${c.labelled === null ? " (its label could not be read)" : ""}. Delete the organization's agents and its firewall, then create the agent again: a new firewall is made from the current image.${instead}`;
  if (c.labelled === null)
    return `Could not read the labels of the box image ${c.image} (docker image inspect failed), so it is not known whether it can ${need}. Nothing was made. Try again, and check the image on this machine.`;
  if (c.own)
    return `The box image ${c.image} (DOCKER_BOX_IMAGE) does not say it can ${need}: it has no label ${FEATURES_LABEL}=${PRIVATE_FEATURE}. Build it with scripts/box-image/build.sh from a role that has tasks/console-private.yml, which adds the label, or unset DOCKER_BOX_IMAGE to use the release's image.${instead}`;
  return `The box image ${c.image} cannot ${need}: it was built before that existed. Update the console to a release whose box image can.${instead}`;
}

/** The features a box image's label lists (`FEATURES_LABEL`, comma-separated); empty when none. */
export function parseFeatures(label: string): string[] {
  return label.trim() === "<no value>" ? [] : label.split(",").map((f) => f.trim()).filter(Boolean);
}
