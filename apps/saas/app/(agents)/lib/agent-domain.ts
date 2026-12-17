/**
 * Where an agent's public hostname comes from. Client-safe: the create dialog shows the suffix a
 * new agent will get (handed to it by `AgentDomainProvider`), and the server writes the same value on
 * the row.
 *
 * A box's hostname is `<vm.name>.<vm.domainSuffix>`, and the suffix is stored per box because it
 * outlives any default: a box keeps the name its certificate, bookmarks, channel webhooks and OAuth
 * callbacks were made for. Boxes created before T-105 are `<handle>.vm.controlclaw.com` forever;
 * new ones get `NEXT_PUBLIC_VM_DOMAIN_SUFFIX` (`ccl.bot` in production). The proxy box routes every
 * suffix it is told to allow (`cc-domain` label, see `hostLabels`), and a dev environment points
 * the variable at its own domain with no code change.
 */

import { isSelfHosted } from "@/lib/runtime-env";
import { ProvisioningError } from "@/app/(vm)/lib/provisioning-error";

/** The suffix of every box created before T-105, and the default when nothing is configured. */
export const LEGACY_DOMAIN_SUFFIX = "vm.controlclaw.com";

// One or more DNS labels, lowercase. No leading dot: it is also a Hetzner label value, which must
// start and end with an alphanumeric.
const SUFFIX_RE = /^(?=.{1,63}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** Normalise a configured suffix (`.ccl.bot`, `CCL.BOT` → `ccl.bot`); `null` if it is not one. */
export function parseDomainSuffix(value: string | undefined | null): string | null {
  const v = (value ?? "").trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  return SUFFIX_RE.test(v) ? v : null;
}

type DomainEnv = Record<string, string | undefined>;

/**
 * The suffix configured for new boxes, read when a request runs. Server only: `SELF_HOSTED` and
 * `VM_DOMAIN_SUFFIX` do not reach the browser, where the create forms get the value from
 * `AgentDomainProvider` instead.
 *
 * - In the cloud: `VM_DOMAIN_SUFFIX` when it is a valid domain, else `NEXT_PUBLIC_VM_DOMAIN_SUFFIX`,
 *   else the legacy suffix, as before. The `NEXT_PUBLIC_` one is read by its full name on purpose:
 *   Next inlines that form when it builds, so the server keeps reading exactly what it read before.
 *   The cloud does not set `VM_DOMAIN_SUFFIX`, so nothing changes there.
 * - On a self-hosted console: `VM_DOMAIN_SUFFIX` only, from `env`, never the value built into the
 *   image (that would be ours) and never the legacy fallback. `null` when it is unset or invalid
 *   (docs/plans/own-cloud-key.md §4).
 */
export function agentDomainSuffix(env: DomainEnv = process.env): string | null {
  const runtime = env.VM_DOMAIN_SUFFIX?.trim() ? env.VM_DOMAIN_SUFFIX : undefined;
  const fromRuntime = parseDomainSuffix(runtime);
  if (runtime && !fromRuntime) console.warn(`[agent-domain] VM_DOMAIN_SUFFIX=${JSON.stringify(runtime)} is not a domain`);
  if (isSelfHosted(env)) return fromRuntime;
  if (fromRuntime) return fromRuntime;
  const built = process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX;
  const parsed = parseDomainSuffix(built);
  if (parsed) return parsed;
  if (built) console.warn(`[agent-domain] NEXT_PUBLIC_VM_DOMAIN_SUFFIX=${JSON.stringify(built)} is not a domain; using ${LEGACY_DOMAIN_SUFFIX}`);
  return LEGACY_DOMAIN_SUFFIX;
}

/** The suffix a box created now gets. A self-hosted console without one refuses the create. */
export function defaultDomainSuffix(env: DomainEnv = process.env): string {
  const suffix = agentDomainSuffix(env);
  if (!suffix) {
    throw new ProvisioningError("This console has no domain for its agents. Set VM_DOMAIN_SUFFIX to the domain their names go under, then try again.");
  }
  return suffix;
}

/** The suffix the create forms show before the server has said otherwise: the one built in. */
export const BUILT_IN_DOMAIN_SUFFIX = parseDomainSuffix(process.env.NEXT_PUBLIC_VM_DOMAIN_SUFFIX) ?? LEGACY_DOMAIN_SUFFIX;

/** What a hostname is built from: the handle and the suffix the box was created with. */
export type HostedBox = { name: string; domainSuffix: string; transportName?: string | null };

/** Public hostname of a box, e.g. `marcobot.ccl.bot`. */
export const agentHostname = (box: HostedBox) => `${box.transportName ?? box.name}.${box.domainSuffix}`;

export const handleCertificatePending = (box: { name: string; transportName?: string | null; handleCertificateReadyAt?: unknown }) =>
  !!box.transportName && box.transportName !== box.name && !box.handleCertificateReadyAt;

export const handleHostname = (box: HostedBox) => `${box.name}.${box.domainSuffix}`;

/**
 * Where a browser, or anything outside the box, reaches a box's own pages: `https://<its name>`.
 * The one place agent links are built (Open, Chat, the agent's address, Files, the brain's MCP
 * address, webhooks), so a way of reaching boxes that changes the origin (another port, a tailnet
 * name) is added here once. `name: "handle"` is the box's handle name (`handleHostname`), which
 * Chat uses. Calls from the console to the box itself (`vm-command.ts`) are not links and do not
 * go through here.
 */
export function agentPagesOrigin(box: HostedBox, opts: { name?: "agent" | "handle"; tailnet?: string | null } = {}): string {
  // Remote access with Tailscale (a self-hosted console; docs/features/tailscale.md): a box whose
  // pages Tailscale Serve answers at its tailnet name is opened there, from any device on the
  // tailnet. The caller passes it only for links a person opens (`tailnetPagesNames`); one name per
  // machine, so the handle name is the same. Anything but a `ts.net` name is ignored.
  const tailnet = opts.tailnet?.trim().toLowerCase().replace(/\.$/, "");
  if (tailnet && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/.test(tailnet)) return `https://${tailnet}`;
  return `https://${opts.name === "handle" ? handleHostname(box) : agentHostname(box)}`;
}

/** Our console's registrable domain. A box under it is the same *site* as the console. */
export const CLOUD_CONSOLE_SITE = "controlclaw.com";

type SiteEnv = Record<string, string | undefined>;

/** A DNS name of two labels or more: each label 1 to 63 characters, 253 in all. */
const isHostName = (v: string) =>
  v.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(v);

/**
 * The site the console is served from, for `sharesConsoleSite`. Server only, like `agentDomainSuffix`.
 *
 * In the cloud it is always ours, `controlclaw.com`. A self-hosted console takes `CONSOLE_SITE`
 * when the owner sets it (their registrable domain, such as `example.co.uk`). Otherwise it does not
 * guess: it is the console's exact host name, so only boxes under that name count as the same
 * site. A guess from the last labels would be wrong under `co.uk`, and under a name shared with
 * strangers (`*.vercel.app`, `*.sslip.io`) it would join other people's hosts to ours. `null` when
 * the console has no name: no address yet, or an IP.
 */
export function consoleSite(env: SiteEnv = process.env): string | null {
  if (!isSelfHosted(env)) return CLOUD_CONSOLE_SITE;
  const explicit = env.CONSOLE_SITE?.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (explicit && isHostName(explicit)) return explicit;
  const url = env.NEXT_PUBLIC_APP_URL?.trim() || env.BETTER_AUTH_URL?.trim();
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    // An address has no site of its own to share with a box's name.
    if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return null;
    return isHostName(host) ? host : null;
  } catch {
    return null;
  }
}

/**
 * Whether the browser treats this box and the console as one site. A `ccl.bot` box is not, and
 * whatever the console does with a box's cookies from its own page stops working for it: the file
 * explorer's direct fetch is refused as cross-site (apps/saas/docs/features/files.md).
 */
export const sharesConsoleSite = (box: Pick<HostedBox, "domainSuffix">, env: SiteEnv = process.env) => {
  const site = consoleSite(env);
  return !!site && (box.domainSuffix === site || box.domainSuffix.endsWith(`.${site}`));
};

/**
 * The Hetzner labels the proxy box routes by: it builds `<cc-host>.<cc-domain>` and only for a
 * `cc-domain` on its own allow-list (`cc-proxy-routes.py` in controlclaw-ansible). A box without
 * `cc-domain` is routed under the legacy suffix, which is every box created before T-105.
 */
export const hostLabels = (box: HostedBox) => ({ "cc-host": box.transportName ?? box.name, "cc-domain": box.domainSuffix, ...(box.transportName && box.transportName !== box.name ? { "cc-host-alias": box.name } : {}) });
