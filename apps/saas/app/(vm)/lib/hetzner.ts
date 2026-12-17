import { createHash } from "node:crypto";
import type { operations } from "@controlclaw/hetzner-cloud";
import type { NetworkZone } from "./box-sizes";
import { isLockedSelfHosted, isProductionDeployment, isSelfHosted } from "@/lib/runtime-env";
import { setupCache } from "./cloud-setup-cache";
import { ProvisioningError } from "./provisioning-error";

/** Why a self-hosted console refuses a create with no inert SSH key named. */
export const NO_ACCESS_KEY_MISSING =
  "Set HCLOUD_NO_ACCESS_SSH_KEY to the name of a Hetzner SSH key whose private half you deleted, then try again. Without one, Hetzner gives every new box a root password.";

const HCLOUD_API = "https://api.hetzner.cloud/v1";

type CreateServerBody = operations["create_server"]["requestBody"]["content"]["application/json"];
type CreateServerResponse = operations["create_server"]["responses"]["201"]["content"]["application/json"];
type CreateVolumeBody = operations["create_volume"]["requestBody"]["content"]["application/json"];
type CreateVolumeResponse = operations["create_volume"]["responses"]["201"]["content"]["application/json"];

function getToken(): string {
  const token = process.env.CONTROLCLAW_HCLOUD_TOKEN ?? process.env.HCLOUD_TOKEN;
  if (!token) throw new Error("CONTROLCLAW_HCLOUD_TOKEN environment variable is not set");
  return token;
}

/** A non-2xx answer from the Hetzner API. `code` is Hetzner's error code when the body carried one. */
export class HetznerApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(status: number, body: string) {
    super(`Hetzner API error ${status}: ${body}`);
    this.status = status;
    let code: string | null = null;
    try {
      code = (JSON.parse(body) as { error?: { code?: string } }).error?.code ?? null;
    } catch {
      /* not JSON */
    }
    this.code = code;
  }
}

/**
 * One authenticated call to the Hetzner Cloud API. Exported so the snapshot provider
 * (`snapshot-provider.hetzner.ts`) shares this token handling and error shape rather than
 * repeating it.
 */
export async function hcloudFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${HCLOUD_API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${getToken()}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!res.ok) {
    const body = await res.text();
    throw new HetznerApiError(res.status, body);
  }

  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

// The image is a pure CACHE of the ansible role - packages, the openclaw binary, the service user,
// unit files, and since T-95 the firewall role's packages too. It carries no identity, so one image
// serves every customer and both box roles. `ansible-pull` still runs on every boot, so a stale or
// missing image only costs time, never correctness. Which label a deployment reads - the live one
// or a candidate a developer is trying - is `baseImageLabel()`.
import { BASE_IMAGE_LABEL, FALLBACK_IMAGE, baseImageLabel, baseImageOrder } from "./base-image";

type ImagesResponse = { images?: Array<{ id: number; created: string; status: string; labels?: Record<string, string> }>; meta?: { pagination?: { next_page?: number | null } } };

/** The label selector for "made by this install": `managed-by==controlclaw,cc-install==<id>`. */
export const ownershipSelector = (installId: string) => `managed-by==controlclaw,cc-install==${installId}`;

/** `cloud-setup.server.ts`, loaded only when a create or a delete needs it (it brings the database). */
const setupModule = () => import("./cloud-setup.server");

/** The labels every resource this console creates carries (docs/plans/own-cloud-key.md §2.3). */
async function ownLabels(): Promise<Record<string, string>> {
  return (await setupModule()).ownershipLabels();
}

/** Thrown when a self-hosted console is asked to change or delete something it did not make. */
export class NotOursError extends Error {}

type OwnedKind = "servers" | "networks" | "firewalls" | "volumes" | "ssh_keys" | "images";
const SINGULAR: Record<OwnedKind, string> = { servers: "server", networks: "network", firewalls: "firewall", volumes: "volume", ssh_keys: "ssh_key", images: "image" };

/**
 * Read a resource back and compare its `cc-install` label with this install's (§2.3). Self-hosted, a
 * resource without our label throws `NotOursError`: the project may hold the owner's own servers, and
 * an id from a stale row must never reach one. In the cloud it only logs, at debug for a resource
 * with no label (everything made before labels) and as a warning for one that names another install.
 * A resource that is gone answers with a 404, which is thrown as the change itself would have.
 */
async function checkOwned(kind: OwnedKind, id: number, action: string): Promise<void> {
  const res = await hcloudFetch<Record<string, { labels?: Record<string, string> } | undefined>>(`/${kind}/${id}`);
  const labels = res[SINGULAR[kind]]?.labels ?? {};
  const install = await (await setupModule()).installId();
  if (labels["cc-install"] === install) return;
  const found = labels["cc-install"] ? `install ${labels["cc-install"]}` : "no install label";
  if (isSelfHosted()) throw new NotOursError(`Refusing to ${action} ${SINGULAR[kind]} ${id}: it has ${found}, so this console did not make it.`);
  const line = `[hetzner] ${action} ${SINGULAR[kind]} ${id} with ${found} (this install is ${install})`;
  if (labels["cc-install"]) console.warn(`${line}: made by another console`);
  else console.debug(`${line}: made before labels`);
}

/**
 * Before any call that changes a resource on a self-hosted console: refuse one this console did not
 * make. Does nothing in the cloud, so the cloud makes no extra calls (deletes are the exception, see
 * `deleteOwned`).
 */
export async function assertOwned(kind: OwnedKind, id: number, action: string): Promise<void> {
  if (isSelfHosted()) await checkOwned(kind, id, action);
}

/**
 * Delete one resource after `checkOwned`. Throws `NotOursError` self-hosted; the delete helpers below
 * catch that and leave the resource (see `leaveIfNotOurs`).
 */
export async function deleteOwned(kind: OwnedKind, id: number): Promise<void> {
  await checkOwned(kind, id, "delete");
  await hcloudFetch(`/${kind}/${id}`, { method: "DELETE" });
}

/**
 * Delete through `deleteOwned`, and on a self-hosted refusal leave the resource at Hetzner instead of
 * failing. A teardown then removes its rows and goes on: after a database reset or a changed
 * `CC_INSTALL_ID`, nothing in the project carries this install's label any more, and failing would
 * leave the owner with an agent that can never be deleted. What is left, and why, is logged.
 */
async function deleteOrLeave(kind: OwnedKind, id: number): Promise<void> {
  try {
    await deleteOwned(kind, id);
  } catch (error) {
    if (!(error instanceof NotOursError)) throw error;
    console.error(`[hetzner] ${error.message} It was left at Hetzner; delete it there if it is yours. (Keep CC_INSTALL_ID with the database to avoid this.)`);
  }
}

/**
 * Newest ready base-image snapshot, or the stock Ubuntu image when there is none.
 *
 * Deliberately never throws: a deleted or half-built snapshot must not turn agent creation into
 * an outage. Falling back just means the box installs everything itself, as it did before images
 * existed.
 */
export async function resolveBaseImage(): Promise<string | number> {
  const newest = async (label: string): Promise<number | null> => {
    const images: NonNullable<ImagesResponse["images"]> = [];
    let page: number | null = 1;
    while (page) {
      // Self-hosted: only an image this install built. Another console's, or anyone's, with the
      // same label would otherwise be booted as ours.
      const selector = isSelfHosted() ? `${label},${ownershipSelector(await (await setupModule()).installId())}` : label;
      const res: ImagesResponse = await hcloudFetch<ImagesResponse>(
        `/images?type=snapshot&status=available&label_selector=${encodeURIComponent(selector)}&sort=created:desc&per_page=50&page=${page}`,
      );
      images.push(...res.images ?? []);
      page = res.meta?.pagination?.next_page ?? null;
    }
    return (label === BASE_IMAGE_LABEL ? images.sort(baseImageOrder) : images)[0]?.id ?? null;
  };
  try {
    const label = baseImageLabel();
    const wanted = await newest(label);
    if (wanted) return wanted;
    // A deployment that asked for the candidate and has none: the rebuild cron prunes to the newest
    // two, so a candidate a developer was trying can simply go away. Falling straight to stock
    // Ubuntu there would quietly make every box on that dev server five minutes slower for a reason
    // nobody would connect to the label. The live image is the better answer, and still says so.
    if (label !== BASE_IMAGE_LABEL) {
      const live = await newest(BASE_IMAGE_LABEL);
      if (live) {
        console.warn(`No ${label} snapshot found - falling back to the ${BASE_IMAGE_LABEL} image`);
        return live;
      }
    }
    console.warn(`No ${label} snapshot found - falling back to ${FALLBACK_IMAGE} (slower boot)`);
    return FALLBACK_IMAGE;
  } catch (error) {
    console.warn("Base image lookup failed - falling back to " + FALLBACK_IMAGE, error);
    return FALLBACK_IMAGE;
  }
}

/**
 * Which size becomes which Hetzner server type is decided in `capacity.server.ts`, because the
 * answer depends on the location and on what is in stock there: the `cx` line is eu-central only,
 * and the two `cpx` halves are stocked in opposite places. The catalogue of sizes and locations is
 * `box-sizes.ts`.
 *
 * What used to be here — a `{4: "cx23", 8: "cx33"}` map and a single `{eu: "nbg1"}` location — held
 * only while every agent was one fixed type in one place.
 */

/**
 * A self-hosted server's name: `cc-<handle>`. Hetzner names are DNS labels, at most 63 characters, and
 * a handle may be 63 itself, so a long one keeps its first 50 characters and ends in 8 of its own hash
 * (still unique, still readable). Routing reads labels, not names.
 */
export function selfHostedServerName(name: string): string {
  const prefixed = name.startsWith("cc-") ? name : `cc-${name}`;
  if (prefixed.length <= 63) return prefixed;
  return `${prefixed.slice(0, 54).replace(/-+$/, "")}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
}

/** The firewall `HCLOUD_FIREWALL_ID` names: the owner's, set up for exactly this, so not label-checked. */
const isConfiguredFirewall = (id: number) => process.env.HCLOUD_FIREWALL_ID?.trim() === String(id);

/** One background re-read of the setup at a time. */
let reloadSetup: Promise<void> | null = null;

export function getFirewallId(): number {
  const id = process.env.HCLOUD_FIREWALL_ID?.trim();
  if (id) return parseInt(id, 10);
  // A self-hosted console's own, made on first use (cloud-setup.server.ts) and kept in memory.
  const made = setupCache().defaultFirewallId;
  if (made) return made;
  // Self-hosted, the firewall may have been made after this process read its setup (by a script, or
  // another process). Read the row again in the background; the caller's next try finds it.
  if (isSelfHosted()) {
    reloadSetup ??= setupModule()
      .then((m) => m.loadCloudSetup())
      .catch((error) => console.error("[cloud-setup] could not re-read this console's setup", error))
      .finally(() => (reloadSetup = null));
    throw new Error("This console has no default firewall loaded: it is made with the first agent, and re-read now in case another process made it");
  }
  throw new Error("HCLOUD_FIREWALL_ID environment variable is not set");
}

// Both live in ./ansible-source (a leaf module the console can import to label a box) and are
// re-exported here because every provisioning caller already imports from this file.
export { PROD_ANSIBLE_REPO, DEFAULT_ANSIBLE_REPO } from "./ansible-source";
import { DEFAULT_ANSIBLE_REPO, PROD_ANSIBLE_REPO } from "./ansible-source";

export interface CloudInitOpts {
  /** Override the ansible repo (dev/unsecured only). */
  repoUrl?: string;
  /** Override the ansible branch (dev/unsecured only). */
  branch?: string;
  /**
   * Provisioning progress channel: cloud-init posts Ansible progress and the failure log tail to
   * `url` with `token` (see `POST /api/vm-agent/provision`). Without it the console learns
   * nothing until the box reports ready.
   */
  progress?: { url: string; token: string; vmId: string };
}

export const PROVISION_LOG = "/var/log/ansible-pull.log";

/**
 * Where a box's Ansible extra-vars are written, instead of going on the `ansible-pull` command
 * line. `ansible-pull` prints its own argv before it does anything else, so an inline
 * `-e '<json>'` put the box's bootstrap token — or, on an unsecured box, its private key — into
 * `/var/log/cloud-init-output.log` and into the `ps` table for the length of the run.
 *
 * Root-only, and kept rather than deleted once the play is done: cloud-init holds the same JSON in
 * `/var/lib/cloud/instance/user-data.txt` and the instance metadata hands it out either way, so
 * deleting it protects nothing.
 *
 * It is NOT the way to re-run the play on a box that already exists — `cc-reprovision` is, and it
 * deliberately rebuilds its vars from `/opt/controlclaw/keys` instead. The bootstrap token in here
 * is single-use and already spent, so feeding this file back fails at registration.
 */
export const ANSIBLE_VARS_FILE = "/root/cc-ansible-vars.json";

/**
 * One `write_files` entry, with its content indented into the block scalar.
 *
 * `|2` rather than a bare `|`: without the indicator YAML takes the block's indentation from its
 * first non-empty line, so content whose first line is itself indented would truncate at the first
 * line with less indentation — and a cloud-init that does not parse is a box that boots with no
 * `runcmd` and never calls back. The 2 is the content's indentation relative to `content:`.
 */
function writeFileEntry(path: string, permissions: string, content: string): string {
  const body = content
    .split("\n")
    .map((l) => `      ${l}`)
    .join("\n");
  return `  - path: ${path}
    permissions: "${permissions}"
    owner: root:root
    content: |2
${body}
`;
}

/**
 * The reporter script written onto the box: posts `{ stage, rc, task, tail }` with the
 * provision token. Lines containing either box secret are dropped from the tail. Best effort;
 * never fails the boot.
 */
export function provisionReporter(progress: NonNullable<CloudInitOpts["progress"]>, secrets: string[], caFile?: string): string {
  // A box of a console with nothing public reports to its private name, checked against that CA alone.
  // The cloud's script is unchanged (no context, no ssl import).
  const imports = caFile ? "json, ssl, sys, urllib.request" : "json, sys, urllib.request";
  const context = caFile ? `, context=ssl.create_default_context(cafile=${JSON.stringify(caFile)})` : "";
  return `#!/usr/bin/env python3
import ${imports}
URL = ${JSON.stringify(progress.url)}
TOKEN = ${JSON.stringify(progress.token)}
VM_ID = ${JSON.stringify(progress.vmId)}
SECRETS = [s for s in ${JSON.stringify(secrets)} if s]
stage = sys.argv[1]
rc = int(sys.argv[2]) if len(sys.argv) > 2 else None
try:
    lines = open(${JSON.stringify(PROVISION_LOG)}, errors="replace").read().splitlines()
except OSError:
    lines = []
lines = [l[:300] for l in lines if not any(s in l for s in SECRETS)]
# Only complete task lines: the log may be mid-write when we read it.
task = next((l[6:].split("]")[0] for l in reversed(lines) if l.startswith("TASK [") and "]" in l), None)
body = {"vm_id": VM_ID, "stage": stage, "rc": rc, "task": task, "tail": lines[-40:]}
req = urllib.request.Request(URL, data=json.dumps(body).encode(), method="POST",
    headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
try:
    urllib.request.urlopen(req, timeout=10${context}).read()
except Exception as e:
    print("cc-provision-report:", e, file=sys.stderr)
`;
}

/**
 * Exported for unit tests. The only thing it reads from the environment is `agentSshDebug()`, for
 * the `ssh_debug` var below.
 */
export function buildCloudInit(
  ansibleVars?: Record<string, string>,
  opts: CloudInitOpts = {},
): string {
  // Every box is told whether 22 is open, here rather than at each call site: it is a property of
  // the deployment, not of the box, and the Ansible default is now `false`. A box built by a
  // deployment that never says otherwise locks SSH down — root's `authorized_keys` emptied,
  // `PermitRootLogin no`, `PasswordAuthentication no`, root's password locked. A caller that puts
  // `ssh_debug` in its own vars still wins.
  const vars = ansibleVars && { ssh_debug: String(agentSshDebug()), ...ansibleVars };

  const repoUrl = opts.repoUrl ?? DEFAULT_ANSIBLE_REPO;
  const branchFlag = opts.branch ? ` -C ${opts.branch}` : "";
  const extraVars = vars ? ` -e @${ANSIBLE_VARS_FILE}` : "";
  // `ansible-pull` shallow-clones by default, and a shallow clone needs git's smart HTTP. A dev
  // pair may be built from a branch a developer's own machine is serving as plain files over a
  // tunnel (`scripts/dev-stage-bundles.sh --serve`), where git speaks dumb HTTP and refuses
  // `--depth 1` outright. A full clone of the ansible repo is a few hundred KB, so this costs a
  // dev box nothing; production keeps the shallow clone it has always had.
  const fullFlag = repoUrl === PROD_ANSIBLE_REPO ? "" : " --full";
  const pull = `ansible-pull${fullFlag} -U ${repoUrl}${branchFlag} playbook.yml${extraVars}`;

  const files: string[] = [];
  if (vars) files.push(writeFileEntry(ANSIBLE_VARS_FILE, "0600", JSON.stringify(vars)));

  // Without a progress channel the box reports nothing until it is ready, and the pull is one
  // plain command. With one, Ansible output goes to its own log (the reporter tails it) and is
  // echoed into cloud-init-output.log afterwards so SSH debugging sees the same thing; a
  // background loop reports every 30s while the pull runs, and the final report carries the exit
  // code.
  let runcmd = [
    "ansible-galaxy collection install community.docker community.general ansible.posix",
    pull,
    "touch /root/cloud-init-done",
  ];

  if (opts.progress) {
    const secrets = [opts.progress.token, ansibleVars?.vm_bootstrap_token ?? "", ansibleVars?.vm_private_key ?? ""];
    files.push(writeFileEntry("/usr/local/bin/cc-provision-report", "0700", provisionReporter(opts.progress, secrets)));
    runcmd = [
      "/usr/local/bin/cc-provision-report started",
      "ansible-galaxy collection install community.docker community.general ansible.posix",
      '"(while true; do sleep 30; /usr/local/bin/cc-provision-report running; done) & echo $! > /run/cc-progress.pid"',
      `${pull} > ${PROVISION_LOG} 2>&1; echo $? > /run/cc-ansible-rc`,
      "kill $(cat /run/cc-progress.pid) 2>/dev/null || true",
      `cat ${PROVISION_LOG}`,
      "/usr/local/bin/cc-provision-report finished $(cat /run/cc-ansible-rc)",
      "touch /root/cloud-init-done",
    ];
  }

  const writeFiles = files.length ? `write_files:\n${files.join("")}\n` : "";

  return `#cloud-config
package_update: true

# ansible-core (Ubuntu's own repo) rather than the full \`ansible\` package from the PPA: adding a
# PPA forces a second full \`apt update\`, and \`ansible\` bundles hundreds of collections we do not
# use - we install the three we need explicitly on the next line.
packages:
  - git
  - ansible-core

${writeFiles}runcmd:
${runcmd.map((c) => `  - ${c}`).join("\n")}
`;
}

/** Cloud-init for a mitm box: forces box_role=mitm so the mitmbox role runs. */
export function buildMitmCloudInit(
  ansibleVars: Record<string, string>,
  opts: CloudInitOpts = {},
): string {
  return buildCloudInit({ ...ansibleVars, box_role: "mitm" }, opts);
}

/**
 * The Hetzner SSH key names injected into every box we create.
 *
 * Production sends **no key of ours**. What it sends instead is one throwaway key whose private
 * half was destroyed when it was made (`HCLOUD_NO_ACCESS_SSH_KEY`, Terraform's
 * `hcloud_ssh_key.no_access`), because `ssh_keys: []` is not the harmless choice it looks like:
 * Hetzner then generates a root password for the box and hands it back in the create response
 * (verified against the real API — `[]` returns `root_password: "…"`, one key returns `null`). That
 * password is a live credential for a box nobody is supposed to be able to log into, and it would
 * pass through the control plane on its way to being ignored. A public key nobody holds the other
 * half of is inert, and it stops the password from ever existing.
 *
 * Dev and preview name real keys in `HCLOUD_SSH_KEYS` (comma-separated Hetzner key names) — a dev
 * box you cannot SSH into is not much use. Like `ALLOW_UNSECURED_AGENTS`, that variable is ignored
 * on Vercel production, so a stray value there cannot put a working key back on a customer's box.
 */
export function operatorSshKeys(): string[] {
  const names = (process.env.HCLOUD_SSH_KEYS ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  if (isProductionDeployment()) {
    if (names.length) {
      console.error("HCLOUD_SSH_KEYS is set in production or on a self-hosted console — ignoring, no operator key goes on a production box");
    }
    const noAccess = process.env.HCLOUD_NO_ACCESS_SSH_KEY?.trim() || setupCache().noAccessKeyName;
    if (noAccess) return [noAccess];
    // A self-hosted console refuses rather than give its owner's box a root password. Creates check
    // this first (`assertCreatePrerequisites`), so this only stops a path that forgot to.
    if (isLockedSelfHosted()) throw new ProvisioningError(NO_ACCESS_KEY_MISSING);
    // Not fatal — a missing variable must not stop provisioning — but the box gets a Hetzner root
    // password, and only the Ansible lockdown (`ssh_debug: false`) takes it away again.
    console.error(
      "HCLOUD_NO_ACCESS_SSH_KEY is not set — this box will be created with a Hetzner root password. Set it to the name of a Hetzner key whose private half was destroyed (Terraform's hcloud_ssh_key.no_access in our cloud).",
    );
    return [];
  }
  return names;
}

export async function createServer(opts: {
  /** Bound an allocator call without changing the defaults for existing callers. */
  signal?: AbortSignal;
  name: string;
  serverType: string;
  location: string;
  ansibleVars?: Record<string, string>;
  /** Pre-built cloud-init (e.g. buildMitmCloudInit). Overrides ansibleVars-derived init. */
  cloudInit?: string;
  cloudInitOpts?: CloudInitOpts;
  /** Attach to a Hetzner private network (the per-org egress network). */
  networkId?: number;
  /** Override firewalls (e.g. the egress-restricting firewall for OpenClaw boxes). */
  firewallIds?: number[];
  /** Override the Hetzner SSH key names injected into the box (default: `operatorSshKeys()`). */
  sshKeys?: string[];
  /** Override the image (name or snapshot id). Defaults to the newest base image, else Ubuntu. */
  image?: string;
  /**
   * Hetzner labels. Agent boxes carry `cc-role=agent` + `cc-host=<slug>`: the proxy box polls
   * these (read-only token) to build its SNI route map, so they must be set at create time.
   */
  labels?: Record<string, string>;
}): Promise<CreateServerResponse> {
  // A self-hosted console makes its default firewall and its inert key the first time it needs
  // them; in the cloud both come from the env as before (cloud-setup.server.ts).
  const setup = isSelfHosted() ? await setupModule() : null;
  if (opts.networkId) await assertOwned("networks", opts.networkId, "attach a server to");
  const firewallIds = opts.firewallIds ?? [(await setup?.ensureDefaultFirewall()) ?? getFirewallId()];
  const firewalls = firewallIds.map((id) => ({ firewall: id }));
  if (!opts.sshKeys && setup && isLockedSelfHosted()) await setup.ensureNoAccessKey();
  // `image` accepts a name or a snapshot id; resolveBaseImage returns whichever is available.
  const image = opts.image ?? String(await resolveBaseImage());
  const labels = { ...opts.labels, ...(await ownLabels()) };
  const body: CreateServerBody = {
    // Self-hosted servers are `cc-<handle>`, so they stand apart from the owner's own in the
    // project and an agent's handle cannot collide with one of theirs. Routing reads labels, not names.
    name: isSelfHosted() ? selfHostedServerName(opts.name) : opts.name,
    server_type: opts.serverType,
    image,
    location: opts.location,
    ssh_keys: opts.sshKeys ?? operatorSshKeys(),
    firewalls,
    public_net: {
      enable_ipv4: true,
      enable_ipv6: false,
    },
    ...(opts.networkId ? { networks: [opts.networkId] } : {}),
    labels,
    start_after_create: true,
    user_data: opts.cloudInit ?? buildCloudInit(opts.ansibleVars, opts.cloudInitOpts),
  };

  return hcloudFetch<CreateServerResponse>("/servers", {
    method: "POST",
    signal: opts.signal,
    body: JSON.stringify(body),
  });
}

/**
 * Create a per-org private network. The OpenClaw box(es) + mitm box attach to it.
 *
 * `networkZone` is the whole reason an organisation's agents are confined to one region: a Hetzner
 * subnet belongs to exactly one network zone, and a server can only join a network that has a
 * subnet in its own zone. So this zone, fixed when the org's first box is created, decides every
 * location the org can ever use. See `box-sizes.ts`.
 */
export async function createNetwork(opts: {
  labels?: Record<string, string>;
  name: string;
  ipRange: string;
  networkZone: NetworkZone;
}): Promise<{ network: { id: number; ip_range: string } }> {
  return hcloudFetch("/networks", {
    method: "POST",
    body: JSON.stringify({
      name: opts.name,
      ip_range: opts.ipRange,
      labels: { ...opts.labels, ...(await ownLabels()) },
      subnets: [{ type: "cloud", ip_range: opts.ipRange, network_zone: opts.networkZone }],
    }),
  });
}

export async function deleteNetwork(networkId: number): Promise<void> {
  await deleteOrLeave("networks", networkId);
}

/** A network as the cleanup paths need it: its id and what is attached to it. */
export type NetworkSummary = { id: number; name: string; servers: number[] };

/**
 * Look a network up by its exact name.
 *
 * The exactness is the point. Several control planes can share one Hetzner project, so a `cc-` prefix match
 * could hit a customer's network — but an org network is `cc-<organizationId>`, where the id is a
 * cuid the calling database generated, so an exact name match is proof of ownership. That also makes
 * the network the one reliable handle on a box whose row is gone: a firewall box is named
 * `mitm-<8 chars of its own cuid>`, which nothing can re-derive once the row holding the cuid has
 * been deleted, but it is attached to this network for its whole life.
 */
export async function findNetworkByName(name: string): Promise<NetworkSummary | null> {
  const res = await hcloudFetch<{ networks: NetworkSummary[] }>(`/networks?name=${encodeURIComponent(name)}`);
  return res.networks.find((n) => n.name === name) ?? null;
}

/** One network by id, or `null` if it is already gone. */
export async function getNetworkById(networkId: number): Promise<NetworkSummary | null> {
  try {
    const res = await hcloudFetch<{ network: NetworkSummary }>(`/networks/${networkId}`);
    return res.network;
  } catch (error) {
    if (error instanceof HetznerApiError && error.status === 404) return null;
    throw error;
  }
}

/** Servers carrying a label, e.g. `cc-host==dev-box-a1`. For cleanup that has no id left to go on. */
export async function findServersByLabel(labelSelector: string): Promise<Array<{ id: number; name: string }>> {
  const out: Array<{ id: number; name: string }> = [];
  for (let page: number | null = 1; page; ) {
    const res: { servers: Array<{ id: number; name: string }>; meta?: { pagination?: { next_page?: number | null } } } = await hcloudFetch(
      `/servers?label_selector=${encodeURIComponent(labelSelector)}&per_page=50&page=${page}`,
    );
    out.push(...res.servers);
    page = res.meta?.pagination?.next_page ?? null;
  }
  return out;
}

/**
 * Every firewall in the project. The API filters by exact name or by label, and the per-box firewalls
 * carry neither a label nor a name a caller can match exactly (`cc-ssh-<8>-<t36>` ends in a
 * timestamp), so a caller that kept the row id filters this list itself.
 *
 * It **throws** rather than truncating if the project ever holds more than the cap. A cleanup that
 * reads this list treats "not in the list" as "not there", so a silent page 21 would be a cleanup
 * reporting success over an orphan it never saw.
 */
export async function listFirewalls(): Promise<Array<{ id: number; name: string }>> {
  const out: Array<{ id: number; name: string }> = [];
  const maxPages = 20;
  for (let page = 1; page <= maxPages; page++) {
    const res = await hcloudFetch<{
      firewalls: Array<{ id: number; name: string }>;
      meta?: { pagination?: { next_page?: number | null } };
    }>(`/firewalls?page=${page}&per_page=50`);
    out.push(...res.firewalls);
    if (!res.meta?.pagination?.next_page) return out;
  }
  throw new Error(`more than ${maxPages * 50} firewalls in this project — listFirewalls would truncate`);
}

/**
 * The per-box firewalls applied to a server, by name. `cc-egress-<8>` and `cc-ssh-<8>-<t36>` are the
 * two a box ever carries of its own; anything else applied to it is shared infrastructure
 * (the firewall from Terraform) and belongs to every box in the project, so it is filtered
 * out here rather than at each call site — reading this list is something only cleanup code does, and
 * cleanup code that deleted the shared firewall would take the whole project's rules with it.
 *
 * Read BEFORE the server is deleted. Afterwards nothing points at them.
 */
export async function perBoxFirewallsOn(serverId: number): Promise<Array<{ id: number; name: string }>> {
  const server = await getServer(serverId);
  const ids = (server.server?.public_net?.firewalls ?? [])
    .map((f) => f.id)
    .filter((id): id is number => typeof id === "number");
  const out: Array<{ id: number; name: string }> = [];
  for (const id of ids) {
    const { firewall } = await getFirewall(id);
    if (/^cc-(egress|ssh)-/.test(firewall.name)) out.push({ id: firewall.id, name: firewall.name });
  }
  return out;
}

/**
 * The public IP of the proxy box (Terraform output `proxy_ipv4`). Agent boxes accept 80/443 only
 * from it; the control plane reaches the vm-agent through that same path.
 */
export function getProxyIp(): string {
  const ip = process.env.VM_PROXY_IP;
  if (!ip) throw new Error("VM_PROXY_IP is not set");
  return ip;
}

/**
 * Whether port 22 is open on the boxes this deployment creates: in the egress-lockdown firewall the
 * control plane builds itself (which replaces the Terraform one on secured boxes) and in UFW on the
 * box, which is handed `ssh_debug` from here. Mirrors the Terraform `agent_ssh_debug` flag.
 *
 * **Dev only.** Production must not set `AGENT_SSH_DEBUG`, and if it does the value is ignored:
 * a customer's box has no standing key to reach over that port, so an open 22 there buys nothing
 * and costs a public brute-force surface. Rescue access does not need this flag — a grant opens 22
 * through its own single-rule firewall and its own UFW rule, for the length of the window
 * (docs/infrastructure.md §4.4c).
 */
export function agentSshDebug(): boolean {
  if (process.env.AGENT_SSH_DEBUG !== "true") return false;
  if (isProductionDeployment()) {
    console.error("AGENT_SSH_DEBUG is set in production or on a self-hosted console — ignoring, port 22 stays shut");
    return false;
  }
  return true;
}

export type FirewallRule = {
  direction: "in" | "out";
  protocol: string;
  port: string;
  source_ips?: string[];
  destination_ips?: string[];
};

/**
 * The egress-firewall rule set for a SECURED box (replaces the default firewall on /ready):
 * inbound 80/443 from the proxy box only (dashboard + control plane; the vm-agent's 3102 and 3100 are not public), inbound 22
 * only while AGENT_SSH_DEBUG is on, outbound ONLY to the mitm box's private IP — the egress
 * enforcement crux, applied from outside.
 */
export function egressFirewallRules(
  mitmPrivateIp: string,
  proxyIp: string = getProxyIp(),
  sshDebug: boolean = agentSshDebug(),
): FirewallRule[] {
  return [
    ...(sshDebug ? [{ direction: "in" as const, protocol: "tcp", port: "22", source_ips: ["0.0.0.0/0", "::/0"] }] : []),
    { direction: "in", protocol: "tcp", port: "80", source_ips: [`${proxyIp}/32`] },
    { direction: "in", protocol: "tcp", port: "443", source_ips: [`${proxyIp}/32`] },
    { direction: "out", protocol: "tcp", port: "any", destination_ips: [`${mitmPrivateIp}/32`] },
    { direction: "out", protocol: "udp", port: "any", destination_ips: [`${mitmPrivateIp}/32`] },
  ];
}

/**
 * The disk-unlock pairing port (`docs/plans/disk-encryption.md` §3). An agent reaches its
 * partner's tang gate here, on the private network, and nowhere else.
 */
export const TANG_PORT = 3920;

/**
 * The rule set for an agent under an emergency stop when its own firewall could not be reached
 * (`apps/saas/docs/features/kill-switch.md`).
 *
 * The same two inbound rules as `egressFirewallRules` — the console and the control plane still
 * have to reach the box, because the whole point is that it stays up and can be investigated — and
 * outbound narrowed from "anything to the firewall box" to **the disk-unlock port and nothing
 * else**. So the proxy is gone, and with it every model call, every channel and every fetch; the
 * box can still ask its partner to open its disk when it reboots.
 *
 * Applied at Hetzner, outside the box, which is what makes it worth having: a compromised agent
 * can no more undo this than it can undo the firewall's own lockdown. Port 22 is NOT opened by it,
 * whatever `AGENT_SSH_DEBUG` says — a stop is not the moment to widen anything.
 */
export function killSwitchFirewallRules(mitmPrivateIp: string, proxyIp: string = getProxyIp()): FirewallRule[] {
  return [
    { direction: "in", protocol: "tcp", port: "80", source_ips: [`${proxyIp}/32`] },
    { direction: "in", protocol: "tcp", port: "443", source_ips: [`${proxyIp}/32`] },
    { direction: "out", protocol: "tcp", port: String(TANG_PORT), destination_ips: [`${mitmPrivateIp}/32`] },
  ];
}

/** True when a live Hetzner rule set equals the one we would build now (order-insensitive). */
export function firewallRulesMatch(live: FirewallRule[], wanted: FirewallRule[]): boolean {
  const key = (r: FirewallRule) =>
    `${r.direction}|${r.protocol}|${r.port}|${[...(r.source_ips ?? [])].sort().join(",")}|${[...(r.destination_ips ?? [])].sort().join(",")}`;
  const a = live.map(key).sort();
  const b = wanted.map(key).sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

export async function createEgressFirewall(opts: {
  name: string;
  mitmPrivateIp: string;
}): Promise<{ firewall: { id: number } }> {
  return hcloudFetch("/firewalls", {
    method: "POST",
    body: JSON.stringify({ name: opts.name, rules: egressFirewallRules(opts.mitmPrivateIp), labels: await ownLabels() }),
  });
}

/** Read a firewall (to inspect its current rules). */
export async function getFirewall(firewallId: number): Promise<{ firewall: { id: number; name: string; rules: FirewallRule[] } }> {
  return hcloudFetch(`/firewalls/${firewallId}`);
}

/**
 * Replace a firewall's rules. Used to refresh the outbound target when the mitm box's IP changes,
 * and to narrow or widen a box under the kill switch's fallback.
 */
export async function setFirewallRules(firewallId: number, rules: FirewallRule[]): Promise<void> {
  await assertOwned("firewalls", firewallId, "change the rules of");
  await hcloudFetch(`/firewalls/${firewallId}/actions/set_rules`, {
    method: "POST",
    body: JSON.stringify({ rules }),
  });
}

/** Apply a firewall to a server (adds it to the server's firewall set). */
export async function applyFirewallToServer(firewallId: number, serverId: number): Promise<void> {
  if (!isConfiguredFirewall(firewallId)) await assertOwned("firewalls", firewallId, "apply");
  await assertOwned("servers", serverId, "apply a firewall to");
  await hcloudFetch(`/firewalls/${firewallId}/actions/apply_to_resources`, {
    method: "POST",
    body: JSON.stringify({ apply_to: [{ type: "server", server: { id: serverId } }] }),
  });
}

/** Remove a firewall from a server. Hetzner unions applied firewalls, so the default
 * allow-all-out MUST be removed for the egress firewall to actually restrict egress. */
export async function removeFirewallFromServer(firewallId: number, serverId: number): Promise<void> {
  // The lockdown detaches the default firewall on /ready; one the owner named in HCLOUD_FIREWALL_ID
  // carries no label of ours and is theirs to attach and detach.
  if (!isConfiguredFirewall(firewallId)) await assertOwned("firewalls", firewallId, "detach");
  await assertOwned("servers", serverId, "detach a firewall from");
  await hcloudFetch(`/firewalls/${firewallId}/actions/remove_from_resources`, {
    method: "POST",
    body: JSON.stringify({ remove_from: [{ type: "server", server: { id: serverId } }] }),
  });
}

export async function deleteFirewall(firewallId: number): Promise<void> {
  await deleteOrLeave("firewalls", firewallId);
}

/**
 * Open inbound 22 on ONE box for the length of a rescue grant
 * (`apps/saas/docs/features/shell-access.md`), and take it away again.
 *
 * Its own single-rule firewall rather than an edit to a firewall the box already carries. Hetzner
 * unions the rules of every firewall applied to a server, so adding one only adds this rule —
 * while editing the shared `controlclaw-vm` firewall would open 22 on every box in the project,
 * and editing a secured box's egress firewall would be undone by the next `applyEgressLockdown`.
 *
 * The Hetzner firewall is the real gate; UFW on the box mirrors it (`cc-ssh-open`). Both are
 * closed when the grant ends, and neither depends on the other being closed first.
 */
export async function openSshPort(opts: { vmId: string; serverId: number }): Promise<number> {
  const fw = await hcloudFetch<{ firewall: { id: number } }>("/firewalls", {
    method: "POST",
    body: JSON.stringify({
      name: `cc-ssh-${opts.vmId.slice(0, 8)}-${Date.now().toString(36)}`,
      rules: [{ direction: "in", protocol: "tcp", port: "22", source_ips: ["0.0.0.0/0", "::/0"] }],
      labels: await ownLabels(),
    }),
  });
  await applyFirewallToServer(fw.firewall.id, opts.serverId);
  return fw.firewall.id;
}

/**
 * Detach and delete the firewall a grant opened. Best effort by design: the caller has already
 * decided the grant is over, and a leftover rule must not stop the key being deleted — so this
 * reports what it managed rather than throwing. A rule that survives is visible on the operator
 * page (the grant keeps its `hetznerFirewallId` until this succeeds) and the box's own UFW and
 * systemd timer have closed the door regardless.
 */
export async function closeSshPort(opts: { firewallId: number; serverId: number | null }): Promise<boolean> {
  try {
    if (opts.serverId) await removeFirewallFromServer(opts.firewallId, opts.serverId);
  } catch (error) {
    console.error("[ssh] could not detach the port-22 firewall", { firewallId: opts.firewallId, error });
  }
  try {
    await deleteFirewall(opts.firewallId);
    return true;
  } catch (error) {
    console.error("[ssh] could not delete the port-22 firewall", { firewallId: opts.firewallId, error });
    return false;
  }
}

export async function createVolume(opts: { name: string; serverId: number; location: string }): Promise<CreateVolumeResponse> {
  await assertOwned("servers", opts.serverId, "attach a volume to");
  const body: CreateVolumeBody = {
    name: opts.name,
    size: 10,
    server: opts.serverId,
    format: "ext4",
    automount: true,
    labels: await ownLabels(),
  };

  return hcloudFetch<CreateVolumeResponse>("/volumes", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function getServer(serverId: number) {
  type GetServerResponse = operations["get_server"]["responses"]["200"]["content"]["application/json"];
  return hcloudFetch<GetServerResponse>(`/servers/${serverId}`);
}

/**
 * Does the server still exist, and what is Hetzner's view of it? `"missing"` on 404 (deleted out
 * of band, or a seeded row that never had one); other API errors propagate.
 */
export async function probeServer(serverId: number): Promise<{ status: string } | "missing"> {
  try {
    const res = await getServer(serverId);
    return { status: res.server?.status ?? "unknown" };
  } catch (error) {
    if (error instanceof Error && /Hetzner API error 404/.test(error.message)) return "missing";
    throw error;
  }
}

/**
 * Whether the last power action Hetzner recorded on this server is a power-off or a shutdown (the
 * API's `poweroff` and `shutdown`: from ControlClaw, the Hetzner console or anyone with the
 * project's token). A server that is off while its last action is a start, or with none, was shut
 * down from inside, or halted. Reads one page of its actions, newest first.
 */
export async function lastPowerActionIsOff(serverId: number): Promise<boolean> {
  type Actions = { actions: Array<{ command: string }> };
  const res = await hcloudFetch<Actions>(`/servers/${serverId}/actions?sort=started:desc&per_page=25`);
  const power = res.actions.find((a) => ["start_server", "stop_server", "shutdown_server", "reboot_server", "reset_server"].includes(a.command));
  return power?.command === "stop_server" || power?.command === "shutdown_server";
}

/** Soft reboot (ACPI); the disk and keys survive. */
export async function rebootServer(serverId: number): Promise<void> {
  await assertOwned("servers", serverId, "reboot");
  await hcloudFetch(`/servers/${serverId}/actions/reboot`, { method: "POST" });
}

/** Does the private network still exist? `"missing"` on 404. */
export async function probeNetwork(networkId: number): Promise<{ id: number } | "missing"> {
  try {
    const res = await hcloudFetch<{ network: { id: number } }>(`/networks/${networkId}`);
    return { id: res.network.id };
  } catch (error) {
    if (error instanceof Error && /Hetzner API error 404/.test(error.message)) return "missing";
    throw error;
  }
}

/**
 * Hetzner's server delete is asynchronous, so the firewall reports `resource_in_use` for a few
 * seconds afterwards. Retry, then give up: a leftover firewall is a tidiness problem, not an outage.
 */
export async function deleteFirewallWithRetry(firewallId: number, tries = 8, delayMs = 3000): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      await deleteFirewall(firewallId);
      return;
    } catch (error) {
      // Not ours: waiting will not change that.
      if (error instanceof NotOursError) {
        console.error("Refused to delete egress firewall:", error.message);
        return;
      }
      if (i === tries - 1) {
        console.error("Failed to delete egress firewall:", error);
        return;
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export async function deleteServer(serverId: number): Promise<void> {
  await deleteOrLeave("servers", serverId);
}

export async function powerOffServer(serverId: number): Promise<void> {
  await assertOwned("servers", serverId, "power off");
  await hcloudFetch(`/servers/${serverId}/actions/poweroff`, { method: "POST" });
}

export async function powerOnServer(serverId: number): Promise<void> {
  await assertOwned("servers", serverId, "power on");
  await hcloudFetch(`/servers/${serverId}/actions/poweron`, { method: "POST" });
}

export async function deleteVolume(volumeId: number): Promise<void> {
  await deleteOrLeave("volumes", volumeId);
}

// --- Resizing a server (T-90) -------------------------------------------------------------------
//
// `docs/features/agent-sizes-and-locations.md` → "Changing size later". The control-plane half is
// `app/(vm)/lib/resize.server.ts`; these are the four calls it needs.

/** One Hetzner action, as every long-running call returns it. */
export type HetznerAction = { id: number; command: string; status: "running" | "success" | "error"; error?: { code: string; message: string } | null };

/**
 * Graceful ACPI shutdown. Hetzner is explicit that the action's success means only that the request
 * was *sent* — the OS may ignore it — so every caller has to poll the server's own status and fall
 * back to `powerOffServer`, which is a power cut.
 */
export async function shutdownServer(serverId: number): Promise<void> {
  await assertOwned("servers", serverId, "shut down");
  await hcloudFetch(`/servers/${serverId}/actions/shutdown`, { method: "POST" });
}

/**
 * Change a server's type. **The server must already be powered off.**
 *
 * `upgradeDisk` is always false for us, and that is the decision the whole feature rests on: the
 * disk keeps the size it was created at, so the change is reversible. Hetzner's own words:
 * *"If the disk gets upgraded, the Server type can not be downgraded any more. If you plan to
 * downgrade the Server type, set `upgrade_disk` to `false`."*
 *
 * The other half of the same rule is what limits which types can be asked for: *"You can only
 * migrate to Server types with the same `storage_type` and equal or bigger disks."* Bigger than the
 * server's REAL disk (`primary_disk_size`), not than the nominal disk of the type it is now — which
 * is exactly why `upgrade_disk: false` leaves a route back. `targetTypesFor` in `resize.ts` applies it.
 *
 * Returns the action to follow; copying the disk takes minutes.
 */
export async function changeServerType(opts: { serverId: number; serverType: string; upgradeDisk: boolean }): Promise<HetznerAction> {
  await assertOwned("servers", opts.serverId, "resize");
  const res = await hcloudFetch<{ action: HetznerAction }>(`/servers/${opts.serverId}/actions/change_type`, {
    method: "POST",
    body: JSON.stringify({ server_type: opts.serverType, upgrade_disk: opts.upgradeDisk }),
  });
  return res.action;
}

/** One action by id. Used to follow `change_type` to success or error. */
export async function getAction(actionId: number): Promise<HetznerAction> {
  const res = await hcloudFetch<{ action: HetznerAction }>(`/actions/${actionId}`);
  return res.action;
}

/**
 * What a server actually is right now: its power state, the type it is, its real disk and its real
 * memory.
 *
 * `diskGb` is `primary_disk_size` and **not** `server_type.disk`. After a resize with
 * `upgrade_disk: false` the two disagree on purpose — a `cx33` box that became `cx43` still has
 * 80 GB while the `cx43` catalogue row says 160 — and the smaller, true number is the one that
 * decides what the box can be resized to next.
 *
 * `"missing"` on 404, matching `probeServer`.
 */
export async function serverFacts(serverId: number): Promise<{ status: string; serverType: string; diskGb: number; ramGb: number } | "missing"> {
  try {
    const res = await getServer(serverId);
    const s = res.server;
    if (!s) return "missing";
    return {
      status: s.status ?? "unknown",
      serverType: s.server_type?.name ?? "",
      diskGb: s.primary_disk_size ?? 0,
      // Hetzner reports memory in GB already, as a float on some types.
      ramGb: Math.round(s.server_type?.memory ?? 0),
    };
  } catch (error) {
    if (error instanceof Error && /Hetzner API error 404/.test(error.message)) return "missing";
    throw error;
  }
}
