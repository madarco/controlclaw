import "server-only";
import { createHash } from "node:crypto";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { dockerHost, type DockerHostPages, type DockerHostRow } from "@/lib/db/schema/docker-host";
import { vm } from "@/lib/db/schema/vm";
import { installId } from "@/app/(vm)/lib/cloud-setup.server";
import { agentHostname, handleHostname } from "@/app/(agents)/lib/agent-domain";
import { LABEL, MANAGED_BY, labelFilters, orgNetworks, shortId } from "./docker-box";
import { removeOrgNetworks } from "./docker-box.server";
import { tarOneFile } from "./docker-tar";
import { dockerConnect } from "./docker-hosts.server";
import { DockerHostError, withTarget, type DockerTarget, type RunResult } from "./docker-target.server";
import {
  CONFIG_DIR,
  CONFIG_FILE,
  FRONT_PROXY_IMAGE,
  INNER_HTTPS_PORT,
  INNER_HTTP_PORT,
  LOADED_CONFIG_FILE,
  NEXT_CONFIG_FILE,
  OTHER_CONSOLE,
  WIDGET_SANDBOX_LABEL,
  buildFrontProxyConfig,
  domainSuffixOf,
  frontProxyNames,
  pickFrontSubnet,
  inCidr,
  proxyAddressOn,
  type FrontProxyRoute,
} from "./front-proxy";

/**
 * The front proxy on a Docker host (docs/plans/docker-provider.md §3.5): the container, its
 * network and volume, and its routes, kept in step with the console's rows.
 *
 * `syncFrontProxyRoutes(hostId)` is the one entry point. It makes the proxy when there is something
 * to route, loads the config, joins and leaves the agents networks, and removes the proxy when
 * nothing is left. Who calls it and when: `docs/features/private-cloud.md`, Agents' pages.
 *
 * The order is what keeps organizations apart: the config that refuses every agents subnet of this
 * console is loaded before the proxy joins a network, so there is no moment when the proxy is on a
 * network its running config lets in.
 */

export type FrontProxySync = {
  /** `running`: the proxy serves `routes` names. `absent`: nothing to route, or the host has no public names. */
  state: "running" | "absent";
  routes: number;
  skipped: { vmId: string; hostname: string; reason: string }[];
  /** Whether the proxy was given a new config (or started with one). */
  reloaded: boolean;
};

/** The suffix a new agent on this host gets, from the host's setting. Null: no public names. */
export function dockerHostDomainSuffix(row: Pick<DockerHostRow, "publicNames">): string | null {
  return domainSuffixOf(row.publicNames);
}

/** The front proxy's address on an organization's agents network: what the agents' UFW lets 80 and 443 in from. */
export const frontProxyAddressOn = proxyAddressOn;

// One sync at a time per host in this process: two creates finishing together would otherwise
// write and reload over each other. A sync asked for while one runs runs after it, from fresh rows.
// Two console processes are not kept apart: a self-hosted console is one process.
const queues = new Map<string, Promise<unknown>>();

export function syncFrontProxyRoutes(hostId: string): Promise<FrontProxySync> {
  return onHostQueue(hostId, () => syncNow(hostId));
}

/**
 * Runs `fn` in the host's queue, after the syncs and other steps asked for before it, with none
 * of them meanwhile. A firewall create runs its claim of a left-behind network pair here, so a
 * sync cannot remove that pair between the claim's read and its row.
 */
export function onHostQueue<T>(hostId: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(hostId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(hostId, next);
  void next
    .finally(() => {
      if (queues.get(hostId) === next) queues.delete(hostId);
    })
    .catch(() => {});
  return next;
}

/**
 * The front proxies synced again (the `docker-front-proxy` job): hosts side by side, one that does
 * not answer logged and left for the next run. Hosts with boxes of this console, or set to sslip.io
 * or a domain: a host with neither has nothing to route and is not connected to every ten minutes.
 */
export async function syncAllFrontProxies(): Promise<{ synced: number; failed: number }> {
  const hosts = await db
    .select({ id: dockerHost.id })
    .from(dockerHost)
    .where(or(sql`${dockerHost.publicNames}->>'mode' in ('sslip', 'domain', 'local')`, inArray(dockerHost.id, db.selectDistinct({ id: sql<string>`${vm.dockerHostId}` }).from(vm).where(isNotNull(vm.dockerHostId)))));
  const results = await Promise.all(
    hosts.map((h) =>
      syncFrontProxyRoutes(h.id).then(
        () => true,
        (error) => {
          console.warn("[front-proxy] periodic sync failed; tried again on the next run", { host: h.id, error });
          return false;
        },
      ),
    ),
  );
  return { synced: results.filter(Boolean).length, failed: results.filter((r) => !r).length };
}

async function syncNow(hostId: string): Promise<FrontProxySync> {
  const [row] = await db.select().from(dockerHost).where(eq(dockerHost.id, hostId)).limit(1);
  if (!row) throw new DockerHostError("No such Docker host.");
  const install = await installId();
  try {
    const sync = await withTarget(() => dockerConnect.connect(row), (t) => syncOn(t, row, install));
    // Running: it holds its ports. Absent (nothing to route): no proxy and no page to open, so an old
    // "taken" no longer stands; on This machine the next check's probe says it again if it still is.
    if (sync.state === "running") await recordPages(hostId, { ok: true, problem: null, at: new Date().toISOString() });
    else if (row.lastCheck?.pages && !row.lastCheck.pages.ok) await recordPages(hostId, null);
    return sync;
  } catch (error) {
    if (error instanceof PagesPortTaken) await recordPages(hostId, { ok: false, problem: error.message, at: new Date().toISOString() });
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// The proxy's ports

/** Another program holds the port the front proxy publishes, so the agents' pages cannot open. */
export class PagesPortTaken extends DockerHostError {
  constructor(local: boolean) {
    super(pagesPortTakenMessage(local));
  }
}

/** What the person is told, where they are: the card, the welcome page, the agent page, Chat, Problems. */
export function pagesPortTakenMessage(local: boolean): string {
  return local
    ? "Another program is using port 443 on this machine, so agents’ pages can’t open. Stop that program (sudo lsof -nP -iTCP:443 -sTCP:LISTEN names it), then press Check on Private cloud."
    : "Another program is using port 80 or 443 on this server, so agents’ pages can’t open. Stop that program on the server, then press Check on Private cloud.";
}

function portTaken(r: RunResult): boolean {
  const s = `${r.stderr}\n${r.stdout}`.toLowerCase();
  return s.includes("port is already allocated") || s.includes("address already in use") || s.includes("ports are not available");
}

/** Keeps the pages state on the host's last check; a host never checked has none to add to. */
async function recordPages(hostId: string, pages: DockerHostPages | null): Promise<void> {
  await db
    .update(dockerHost)
    .set({ lastCheck: sql`jsonb_set(${dockerHost.lastCheck}, '{pages}', ${JSON.stringify(pages)}::jsonb)` })
    .where(and(eq(dockerHost.id, hostId), isNotNull(dockerHost.lastCheck)));
}

/**
 * Before the first agent (the host check, on This machine): can the front proxy take
 * `127.0.0.1:443`? Our own proxy running holds it. Otherwise a container of the proxy's image is
 * run with the same publish and nothing else, and exits at once: Docker refuses to start it when
 * another program holds the port, as it would refuse the proxy. In the host's queue, so it never
 * meets a sync's own start.
 */
export function probePagesPort(hostId: string, t: DockerTarget): Promise<DockerHostPages> {
  return onHostQueue(hostId, async () => {
    const at = new Date().toISOString();
    const names = frontProxyNames(shortId(await installId()));
    const running = await t.run(["inspect", "--format", "{{.State.Running}}", "--", names.container]);
    if (running.code === 0 && running.stdout.trim() === "true") return { ok: true, problem: null, at };
    const probe = await t.run(
      ["run", "--rm", "--publish", `127.0.0.1:443:${INNER_HTTPS_PORT}`, "--cap-drop", "ALL", "--read-only", "--entrypoint", "haproxy", FRONT_PROXY_IMAGE, "-v"],
      { timeoutMs: 5 * 60_000 },
    );
    if (probe.code === 0) return { ok: true, problem: null, at };
    if (portTaken(probe)) return { ok: false, problem: pagesPortTakenMessage(true), at };
    // Anything else (no image, no network): not a verdict on the port. The proxy's own start says.
    console.warn("[front-proxy] the port probe did not run", { host: hostId, stderr: probe.stderr.slice(0, 300) });
    return { ok: true, problem: null, at };
  });
}

// ---------------------------------------------------------------------------------------------
// Reading the host

const labels = z.record(z.string(), z.string()).nullish().transform((l) => l ?? {});

const containerShape = z.array(
  z.object({
    Id: z.string(),
    Name: z.string().optional(),
    Config: z.object({ Labels: labels, Image: z.string().optional() }).optional(),
    State: z.object({ Running: z.boolean().optional() }).optional(),
    NetworkSettings: z
      .object({
        Networks: z
          .record(
            z.string(),
            z.object({
              IPAddress: z.string().nullish(),
              NetworkID: z.string().nullish(),
              IPAMConfig: z.object({ IPv4Address: z.string().nullish() }).nullish(),
            }),
          )
          .nullish(),
      })
      .optional(),
  }),
);
type ContainerInfo = z.infer<typeof containerShape>[number];

const networkShape = z.array(
  z.object({
    Id: z.string(),
    Name: z.string(),
    Internal: z.boolean().optional(),
    Labels: labels,
    IPAM: z.object({ Config: z.array(z.object({ Subnet: z.string().nullish() })).nullish() }).optional(),
  }),
);
type NetworkInfo = z.infer<typeof networkShape>[number];

function fail(what: string, r: RunResult): never {
  console.warn(`[front-proxy] ${what} failed`, { code: r.code, stderr: r.stderr.slice(0, 500) });
  throw new DockerHostError(`The console could not ${what} on the Docker host. The console's log has the details.`);
}

/**
 * `docker <kind> inspect` of the ids, in one call. One that was removed since it was listed fails
 * the whole call: then each is read on its own and the missing ones are left out, so a box torn
 * down during a sync does not stop it.
 */
async function inspectMany<T>(t: DockerTarget, kind: "container" | "network", ids: string[], shape: z.ZodType<T[]>): Promise<T[]> {
  if (!ids.length) return [];
  const all = await t.run([kind, "inspect", "--", ...ids]);
  if (all.code === 0) return shape.parse(JSON.parse(all.stdout));
  const out: T[] = [];
  for (const id of ids) {
    const one = await t.run([kind, "inspect", "--", id]);
    if (one.code === 0) out.push(...shape.parse(JSON.parse(one.stdout)));
    else if (!/no such/i.test(one.stderr)) fail(`read its ${kind}s`, one);
  }
  return out;
}

const inspectContainers = (t: DockerTarget, ids: string[]) => inspectMany(t, "container", ids, containerShape);
const inspectNetworks = (t: DockerTarget, ids: string[]) => inspectMany(t, "network", ids, networkShape);

function lines(s: string): string[] {
  return s.split("\n").map((x) => x.trim()).filter(Boolean);
}

/** This console's own objects: `managed-by` and `install`. */
const isOurs = (l: Record<string, string>, install: string) => l[LABEL.managedBy] === MANAGED_BY && l[LABEL.install] === install;
const own = (install: string) => ({ [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: install });

/** The single IPv4 subnet of a network, or null. */
function subnetOf(n: NetworkInfo): string | null {
  const v4 = (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? "").filter((s) => /^\d+\.\d+\.\d+\.\d+\/\d+$/.test(s));
  return v4.length === 1 ? v4[0] : null;
}

/**
 * This console's organizations' agents networks, as `ensureOrgNetworks` makes them: labelled
 * `role=network` with this install and an organization, named `orgNetworks(...).agents` for that
 * organization, and internal. Anything else is not joined.
 */
async function agentsNetworks(t: DockerTarget, install: string): Promise<Map<string, { name: string; subnet: string; org: string }>> {
  const list = await t.run(["network", "ls", "-q", "--no-trunc", ...labelFilters({ ...own(install), [LABEL.role]: "network" })]);
  if (list.code !== 0) fail("list its networks", list);
  const nets = new Map<string, { name: string; subnet: string; org: string }>();
  for (const n of await inspectNetworks(t, lines(list.stdout))) {
    const org = n.Labels[LABEL.org];
    if (!isOurs(n.Labels, install) || n.Labels[LABEL.role] !== "network" || !org) continue;
    if (n.Name !== orgNetworks(install, org).agents) continue; // the organization's `outside`
    const subnet = subnetOf(n);
    if (!n.Internal || !subnet || !proxyAddressOn(subnet)) {
      console.warn("[front-proxy] an agents network is not internal or has no single IPv4 subnet; not joined", { network: n.Name });
      continue;
    }
    nets.set(n.Id, { name: n.Name, subnet, org });
  }
  return nets;
}

// ---------------------------------------------------------------------------------------------
// The sync

export async function syncOn(t: DockerTarget, host: Pick<DockerHostRow, "id" | "publicNames">, install: string): Promise<FrontProxySync> {
  const names = frontProxyNames(shortId(install));
  const agentNets = await agentsNetworks(t, install);
  const allSubnets = [...agentNets.values()].map((n) => n.subnet);

  // This console's agents and firewalls, and the address each has on its agents network.
  const psList = await t.run(["ps", "-aq", "--no-trunc", ...labelFilters(own(install))]);
  if (psList.code !== 0) fail("list its containers", psList);
  const boxes: { vmId: string; address: string | null; netId: string | null }[] = [];
  for (const c of await inspectContainers(t, lines(psList.stdout))) {
    const l = c.Config?.Labels ?? {};
    if (!isOurs(l, install) || !["agent", "firewall"].includes(l[LABEL.role] ?? "") || !l[LABEL.vm]) continue;
    const onAgents = Object.entries(c.NetworkSettings?.Networks ?? {}).filter(([, e]) => e.NetworkID && agentNets.has(e.NetworkID));
    // On exactly one agents network, or it is not routed: an address must mean one box on one network.
    const e = onAgents.length === 1 ? onAgents[0][1] : null;
    // The address it has, or, stopped, the fixed one it was given (`--ip`): a box turned off keeps
    // its route and answers again when it is turned on, with no sync in between.
    const address = (c.State?.Running ? e?.IPAddress : null) || e?.IPAMConfig?.IPv4Address || null;
    boxes.push({ vmId: l[LABEL.vm], address, netId: e?.NetworkID ?? null });
  }

  // Names come from the rows only. A container whose row is gone gets no route.
  const ids = [...new Set(boxes.map((b) => b.vmId))];
  const rows = ids.length
    ? await db.select({ id: vm.id, name: vm.name, domainSuffix: vm.domainSuffix, transportName: vm.transportName, role: vm.role }).from(vm).where(inArray(vm.id, ids))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const routes: FrontProxyRoute[] = [];
  const wanted = new Set<string>();
  for (const b of boxes) {
    const r = byId.get(b.vmId);
    if (!r) continue;
    // An agent also serves OpenClaw's widget sandbox at `sandbox.<its name>` (the role's
    // Caddyfile, `widget_sandbox_enabled`, on by default): a site of its own, so widgets never share
    // the dashboard's origin. Routed to the same agent, with its own certificate there.
    const names = [agentHostname(r), handleHostname(r)];
    if (r.role === "openclaw") names.push(...names.map((n) => `${WIDGET_SANDBOX_LABEL}.${n}`));
    for (const hostname of new Set(names)) routes.push({ vmId: b.vmId, hostname, address: b.address });
  }

  const mode = host.publicNames?.mode;
  const publicNames = mode === "sslip" || mode === "domain" || mode === "local";
  const draft = buildFrontProxyConfig({ frontSubnet: "172.31.255.0/24", agentSubnets: allSubnets, routes, loopbackOnly: mode === "local" });
  if (!publicNames || draft.routed.length === 0) {
    await removeFrontProxy(t, install);
    await removeLeftNetworks(t, install, host.id, agentNets, boxes);
    return { state: "absent", routes: 0, skipped: draft.skipped, reloaded: false };
  }
  // The networks the proxy sits on: those with a routed box, and no other.
  for (const r of draft.routed) {
    const net = [...agentNets].find(([, n]) => inCidr(r.address, n.subnet));
    if (net) wanted.add(net[0]);
  }

  const proxy = await ensureFrontProxy(t, install, mode === "local");
  const config = buildFrontProxyConfig({ frontSubnet: proxy.frontSubnet, agentSubnets: allSubnets, routes, loopbackOnly: mode === "local" });
  if (config.skipped.length) console.info("[front-proxy] names not routed", { host: host.id, skipped: config.skipped });

  // 1. The config, refusing every agents subnet, loaded before any network is joined.
  const reloaded = await loadConfig(t, names, config.cfg, !!proxy.container.State?.Running, mode === "local");

  // 2. Then the networks: join those with a box to route to, at the fixed address; leave the others of ours.
  const attached = new Set(Object.values(proxy.container.NetworkSettings?.Networks ?? {}).map((e) => e.NetworkID ?? ""));
  for (const id of wanted) {
    if (attached.has(id)) continue;
    const n = agentNets.get(id)!;
    const r = await t.run(["network", "connect", "--ip", proxyAddressOn(n.subnet)!, "--", n.name, names.container]);
    if (r.code !== 0) fail(`join the front proxy to ${n.name}`, r);
  }
  for (const id of attached) {
    if (!agentNets.has(id) || wanted.has(id)) continue;
    const r = await t.run(["network", "disconnect", "--", agentNets.get(id)!.name, names.container]);
    if (r.code !== 0) fail("take the front proxy off a network", r);
  }
  await removeLeftNetworks(t, install, host.id, agentNets, boxes);
  return { state: "running", routes: config.routed.length, skipped: config.skipped, reloaded };
}

/**
 * Every agents network of this console that nothing is left on, removed with the organization's
 * `outside`: no box of this console on it, and no row of that organization on this host (a create
 * in progress writes its firewall's row before it makes the networks). By now the proxy is only on
 * networks with a routed box, so none of these has it. That is what a teardown leaves when its sync
 * failed while the proxy was still on the agents network, when the firewall's row was still there
 * during its own sync, or when one removal failed: every sync, the periodic one too, tries again.
 * Docker refuses a network any container is on, and `removeOrgNetworks` then keeps both, so a
 * container that is not ours keeps them too.
 */
async function removeLeftNetworks(
  t: DockerTarget,
  install: string,
  hostId: string,
  agentNets: Map<string, { name: string; subnet: string; org: string }>,
  boxes: { netId: string | null }[],
): Promise<void> {
  // Its own failure is logged, not the sync's: the routes are loaded by now.
  try {
    const empty = [...agentNets].filter(([id]) => !boxes.some((b) => b.netId === id));
    if (!empty.length) return;
    // The organizations with a row on this host, in one read.
    const withRows = new Set(
      (await db.selectDistinct({ org: vm.organizationId }).from(vm).where(eq(vm.dockerHostId, hostId))).map((r) => r.org),
    );
    for (const [, n] of empty) {
      if (withRows.has(n.org)) continue;
      await removeOrgNetworks(t, { installId: install, organizationId: n.org, names: orgNetworks(install, n.org) });
    }
  } catch (error) {
    console.warn("[front-proxy] could not remove an organization's networks left behind; the next sync tries again", { error });
  }
}

/**
 * How the front proxy is run. Its hash is a label on the container: a new pin or flag replaces it.
 * `local` (Only this machine): 443 on this machine's loopback alone, and no 80 (no ACME challenge:
 * the certificates are the console's).
 */
export function runArgs(names: ReturnType<typeof frontProxyNames>, local = false): string[] {
  const publish = local ? ["--publish", `127.0.0.1:443:${INNER_HTTPS_PORT}`] : ["--publish", `80:${INNER_HTTP_PORT}`, "--publish", `443:${INNER_HTTPS_PORT}`];
  return [
    "--network", names.network,
    ...publish,
    "--restart", "unless-stopped",
    // Nothing beyond its two high ports: no capability, no privilege gain, a read-only root.
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m",
    // It sits on several organizations' networks: it must never route between them.
    "--sysctl", "net.ipv4.ip_forward=0",
    "--sysctl", "net.ipv4.conf.all.rp_filter=1",
    "--sysctl", "net.ipv4.conf.default.rp_filter=1",
    "--memory", "256m",
    "--pids-limit", "256",
    "--volume", `${names.volume}:${CONFIG_DIR}`,
    FRONT_PROXY_IMAGE,
    "haproxy", "-f", CONFIG_FILE,
  ];
}

/**
 * The proxy's network, volume and container, made if missing. Refuses when another console's proxy
 * is on the host: two consoles would fight over 80 and 443.
 */
async function ensureFrontProxy(t: DockerTarget, install: string, local: boolean): Promise<{ container: ContainerInfo; frontSubnet: string }> {
  const names = frontProxyNames(shortId(install));
  const mine = { ...own(install), [LABEL.role]: "frontproxy" };

  const others = await t.run(["ps", "-a", "--filter", `label=${LABEL.role}=frontproxy`, "--format", `{{.Label "${LABEL.install}"}}`]);
  if (others.code !== 0) fail("list its containers", others);
  if (lines(others.stdout).some((i) => i !== install)) throw new DockerHostError(OTHER_CONSOLE);

  // The front network: an ordinary bridge, IPv4 only, the one the published ports land on.
  let front = (await inspectNetworks(t, await existing(t, "network", names.network)))[0];
  if (front && !(isOurs(front.Labels, install) && front.Labels[LABEL.role] === "frontproxy")) {
    throw new DockerHostError(`A network named ${names.network} is on the Docker host, and this console did not make it. Remove it there, then try again.`);
  }
  if (!front) {
    const all = await t.run(["network", "ls", "-q", "--no-trunc"]);
    if (all.code !== 0) fail("list its networks", all);
    const used = (await inspectNetworks(t, lines(all.stdout))).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? "")).filter(Boolean);
    const subnet = pickFrontSubnet(used);
    if (!subnet) throw new DockerHostError("No free network is left in 172.31.0.0/16 on the Docker host for the front proxy.");
    const r = await t.run(["network", "create", "--driver", "bridge", "--subnet", subnet, "--ipv6=false", ...labelArgs(mine), names.network]);
    if (r.code !== 0) fail("make the front proxy's network", r);
    front = (await inspectNetworks(t, [names.network]))[0];
  }
  const frontSubnet = front && subnetOf(front);
  if (!frontSubnet || !proxyAddressOn(frontSubnet)) throw new DockerHostError(`The network ${names.network} has no usable IPv4 subnet. Remove it on the Docker host, then try again.`);

  const args = runArgs(names, local);
  const spec = createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16);
  let container: ContainerInfo | undefined = (await inspectContainers(t, await existing(t, "container", names.container)))[0];
  if (container && !(isOurs(container.Config?.Labels ?? {}, install) && container.Config?.Labels?.[LABEL.role] === "frontproxy")) {
    throw new DockerHostError(`A container named ${names.container} is on the Docker host, and this console did not make it. Remove it there, then try again.`);
  }
  if (container && container.Config?.Labels?.[LABEL.spec] !== spec) {
    // Made by an older console: replaced. Its open connections end; the names come back when the new one starts.
    console.info("[front-proxy] replacing the front proxy made with other settings", { container: names.container });
    const rm = await t.run(["rm", "-f", names.container]);
    if (rm.code !== 0) fail("replace the front proxy", rm);
    container = undefined;
  }
  if (!container) {
    const vol = await t.run(["volume", "create", ...labelArgs(mine), names.volume]);
    if (vol.code !== 0) fail("make the front proxy's volume", vol);
    const r = await t.run(["create", "--name", names.container, ...labelArgs({ ...mine, [LABEL.spec]: spec }), ...args], { timeoutMs: 5 * 60_000 });
    if (r.code !== 0) fail("make the front proxy", r);
    container = (await inspectContainers(t, [names.container]))[0];
  }
  if (!container) throw new DockerHostError("The front proxy was made but cannot be found on the Docker host.");
  return { container, frontSubnet };
}

function labelArgs(l: Record<string, string>): string[] {
  return Object.entries(l).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
}

/** `[name]` when a container or network by that name exists, else `[]`. */
async function existing(t: DockerTarget, kind: "container" | "network", name: string): Promise<string[]> {
  const r = await t.run([kind, "inspect", "--format", "{{.Id}}", "--", name]);
  return r.code === 0 ? [name] : [];
}

/**
 * Puts the config in and makes the proxy use it, checked with `haproxy -c` first in both cases.
 *
 * - Running: written as `next.cfg`, checked, moved over `haproxy.cfg`, loaded with `USR2` (the
 *   master starts a new worker on the same sockets; the old one finishes its connections), then
 *   copied to `loaded.cfg`. The next sync compares with `loaded.cfg`, so a sync that stopped
 *   halfway (the move done, the signal not sent) reloads next time.
 * - Not running: written in place, checked by a throwaway run of the same image on the volume, and
 *   started.
 */
async function loadConfig(t: DockerTarget, names: ReturnType<typeof frontProxyNames>, cfg: string, running: boolean, local = false): Promise<boolean> {
  const container = names.container;
  if (!running) {
    const cp = await t.run(["cp", "-", `${container}:${CONFIG_DIR}`], { stdin: tarOneFile("haproxy.cfg", cfg) });
    if (cp.code !== 0) fail("write the front proxy's config", cp);
    const check = await t.run(
      ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--read-only", "--volume", `${names.volume}:${CONFIG_DIR}:ro`, FRONT_PROXY_IMAGE, "haproxy", "-c", "-q", "-f", CONFIG_FILE],
      { timeoutMs: 5 * 60_000 },
    );
    if (check.code !== 0) fail("check the front proxy's config", check);
    const start = await t.run(["start", container]);
    if (start.code !== 0) {
      if (portTaken(start)) throw new PagesPortTaken(local);
      fail("start the front proxy", start);
    }
    const mark = await t.run(["exec", container, "cp", "-f", CONFIG_FILE, LOADED_CONFIG_FILE]);
    if (mark.code !== 0) fail("note the front proxy's config", mark);
    return true;
  }
  const loaded = await t.run(["exec", container, "cat", LOADED_CONFIG_FILE]);
  if (loaded.code === 0 && loaded.stdout === cfg) return false;
  const cp = await t.run(["cp", "-", `${container}:${CONFIG_DIR}`], { stdin: tarOneFile("next.cfg", cfg) });
  if (cp.code !== 0) fail("write the front proxy's config", cp);
  const check = await t.run(["exec", container, "haproxy", "-c", "-q", "-f", NEXT_CONFIG_FILE]);
  if (check.code !== 0) fail("check the front proxy's new config", check);
  const mv = await t.run(["exec", container, "mv", "-f", NEXT_CONFIG_FILE, CONFIG_FILE]);
  if (mv.code !== 0) fail("put the front proxy's new config in place", mv);
  const reload = await t.run(["kill", "--signal", "USR2", container]);
  if (reload.code !== 0) fail("reload the front proxy", reload);
  const mark = await t.run(["exec", container, "cp", "-f", CONFIG_FILE, LOADED_CONFIG_FILE]);
  if (mark.code !== 0) fail("note the front proxy's config", mark);
  return true;
}

/**
 * Removes this console's front proxy, its network and its volume. Only objects with this
 * console's labels: another console's proxy, or anything else by the same name, is left alone.
 */
export async function removeFrontProxy(t: DockerTarget, install: string): Promise<void> {
  const names = frontProxyNames(shortId(install));
  const isProxy = (l: Record<string, string>) => isOurs(l, install) && l[LABEL.role] === "frontproxy";
  const [c] = await inspectContainers(t, await existing(t, "container", names.container));
  if (c && isProxy(c.Config?.Labels ?? {})) {
    const r = await t.run(["rm", "-f", names.container]);
    if (r.code !== 0) fail("remove the front proxy", r);
  }
  const [n] = await inspectNetworks(t, await existing(t, "network", names.network));
  if (n && isProxy(n.Labels)) {
    const r = await t.run(["network", "rm", names.network]);
    if (r.code !== 0) fail("remove the front proxy's network", r);
  }
  const vol = await t.run(["volume", "inspect", "--format", `{{json .Labels}}`, "--", names.volume]);
  if (vol.code === 0) {
    let l: Record<string, string> = {};
    try {
      l = JSON.parse(vol.stdout) ?? {};
    } catch {
      l = {};
    }
    if (isProxy(l)) {
      const r = await t.run(["volume", "rm", names.volume]);
      if (r.code !== 0) fail("remove the front proxy's volume", r);
    }
  }
}
