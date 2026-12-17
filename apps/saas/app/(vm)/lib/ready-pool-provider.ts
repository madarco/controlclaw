import "server-only";
import { hostLabels } from "@/app/(agents)/lib/agent-domain";
import { baseImageLabel, ANSIBLE_COMMIT_LABEL, BASE_IMAGE_LABEL, baseImageOrder } from "./base-image";
import { prodAnsibleCommit } from "./base-image.server";
import { createServer, hcloudFetch, HetznerApiError, getProxyIp } from "./hetzner";
import { serverTypeCandidatesFor } from "./capacity.server";
import { networkZoneOf, type HetznerLocation, type ServerTypeName } from "./box-sizes";
import { resolveAnsibleSource, isUnbuildableHere } from "./provisioning";
import { isProductionDeployment } from "@/lib/runtime-env";
import { installId } from "./cloud-setup.server";
import { poolLabels, poolLabelsMatch, readyPoolEnvironment } from "./ready-pool";
import type { PoolRole, PoolSize } from "@/lib/db/schema/ready-pool";

const poolFetch = <T>(path: string, options: RequestInit = {}) => hcloudFetch<T>(path, { signal: AbortSignal.timeout(15_000), ...options });

export type PoolImage = { id: number; commit: string; repo: string; branch: string };
export type PoolServer = { id: number; labels: Record<string, string>; status: string; server_type: { name: string }; primary_disk_size?: number; public_net: { ipv4: { id?: number; ip: string } | null; firewalls?: { id: number }[] }; private_net: { network: number; ip: string }[] };
export type PoolNetwork = { id: number; name: string; labels: Record<string, string>; servers: number[] };

export async function currentPoolImage(): Promise<PoolImage | null> {
  const environment = readyPoolEnvironment();
  if (!environment) return null;
  const source = resolveAnsibleSource({ secured: true });
  const testId = !isProductionDeployment() && process.env.READY_POOL_TEST_IMAGE;
  const images = testId ? [] : (await poolFetch<{ images: { id: number; labels: Record<string, string>; created: string }[] }>(`/images?type=snapshot&status=available&label_selector=${BASE_IMAGE_LABEL}&per_page=50&sort=created:desc`)).images;
  const id = testId ? Number(testId) : images.sort(baseImageOrder)[0]?.id;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const { image } = await poolFetch<{ image: { id: number; status: string; labels: Record<string, string> } }>(`/images/${id}`);
  if (image.status !== "available") return null;
  let tip: string | null;
  if (testId) {
    if (image.labels["cc-env"] !== environment || image.labels["cc-pool-test-image"] !== "true") return null;
    // Dev source is served by the test checkout. Read its real branch tip, not a caller-provided SHA.
    const refs = await fetch(`${source.repoUrl!.replace(/\/$/, "")}/info/refs`, { signal: AbortSignal.timeout(5000) });
    if (!refs.ok) return null;
    tip = (await refs.text()).split("\n").map((s) => s.split("\t")).find((r) => r[1] === `refs/heads/${source.branch}`)?.[0] ?? null;
  } else {
    if (!(BASE_IMAGE_LABEL in image.labels) || baseImageLabel() !== BASE_IMAGE_LABEL) return null;
    tip = await prodAnsibleCommit();
  }
  return tip && /^[0-9a-f]{40}$/.test(tip) && image.labels[ANSIBLE_COMMIT_LABEL] === tip
    ? { id, commit: tip, repo: source.repoUrl!, branch: source.branch! } : null;
}

export function poolCloudInit(input: { boxId: string; token: string; role: PoolRole; appUrl: string; image: PoolImage; neutralName: string; domainSuffix: string; firewallPrivateIp?: string }): string {
  const config = {
    pool_box_id: input.boxId, pool_token: input.token, pool_role: input.role,
    pool_api_url: `${input.appUrl}/api/internal/ready-pool/poll`, pool_commit: input.image.commit,
    pool_repo: input.image.repo, pool_branch: input.image.branch,
    pool_hostname: `${input.neutralName}.${input.domainSuffix}`, pool_proxy_ip: getProxyIp(),
    pool_firewall_ip: input.firewallPrivateIp ?? "",
  };
  return "#cloud-config\n" + JSON.stringify({
    ssh_genkeytypes: [], ssh_deletekeys: true, disable_root: true, ssh_pwauth: false,
    write_files: [{ path: "/root/cc-pool.json", owner: "root:root", permissions: "0600", content: JSON.stringify(config) }],
    runcmd: [["ansible-pull", "--full", "-U", input.image.repo, "-C", input.image.commit,
      "-d", "/opt/controlclaw/pool-source", "pool.yml", "-e", "@/root/cc-pool.json"]],
  });
}

export async function poolTypePrices(size: PoolSize, location: HetznerLocation): Promise<{ type: ServerTypeName; cents: number }[]> {
  const candidates = await serverTypeCandidatesFor(size, location);
  const { pricing } = await poolFetch<{ pricing: { server_types: { name: string; prices: { location: string; price_hourly: { net: string } }[] }[] } }>("/pricing");
  return candidates.flatMap((type) => {
    const price = pricing.server_types.find((t) => t.name === type)?.prices.find((p) => p.location === location);
    const hourly = price ? Number(price.price_hourly.net) : NaN;
    const cents = Math.ceil((hourly + 0.0008) * 100);
    return Number.isFinite(hourly) && hourly > 0 && cents <= (size === "small" ? 4 : 7) ? [{ type, cents }] : [];
  });
}

export async function createPoolNetwork(environment: string, pairId: string, location: HetznerLocation): Promise<number> {
  const { network } = await poolFetch<{ network: { id: number } }>("/networks", { method: "POST", body: JSON.stringify({
    // `cc-install` too: a claimed pair's network becomes an org's, and is later deleted through the
    // label-checked delete (hetzner.ts).
    name: `cc-pool-${pairId}`, ip_range: "10.0.0.0/16", labels: { ...poolLabels(environment, pairId), "cc-install": await installId() },
    subnets: [{ type: "cloud", ip_range: "10.0.0.0/16", network_zone: networkZoneOf(location) }],
  }) });
  return network.id;
}
export async function createPoolQuarantine(environment: string, pairId: string): Promise<number> {
  const { firewall } = await poolFetch<{ firewall: { id: number } }>("/firewalls", { method: "POST", body: JSON.stringify({
    name: `cc-pool-${pairId}`, labels: { ...poolLabels(environment, pairId), "cc-install": await installId() }, rules: [
      { direction: "in", protocol: "tcp", port: "80", source_ips: [`${getProxyIp()}/32`] },
      { direction: "in", protocol: "tcp", port: "443", source_ips: [`${getProxyIp()}/32`] },
    ],
  }) });
  return firewall.id;
}
export async function createPoolServer(input: {
  environment: string; pairId: string; boxId: string; token: string; role: PoolRole;
  neutralName: string; domainSuffix: string; firewallPrivateIp?: string;
  size: PoolSize; location: HetznerLocation; networkId: number; firewallId: number; appUrl: string; image: PoolImage;
}): Promise<{ server: PoolServer; cents: number }> {
  const inertKey = process.env.HCLOUD_NO_ACCESS_SSH_KEY?.trim();
  if (!inertKey) throw new Error("pool_no_inert_ssh_key");
  let last: unknown = new Error("pool_no_affordable_type");
  for (const candidate of await poolTypePrices(input.size, input.location)) {
    try {
      const result = await createServer({ name: `cc-pool-${input.boxId}`, serverType: candidate.type, location: input.location,
        image: String(input.image.id), signal: AbortSignal.timeout(30_000), networkId: input.networkId, firewallIds: [input.firewallId], sshKeys: [inertKey],
        cloudInit: poolCloudInit(input), labels: { ...poolLabels(input.environment, input.pairId, input.boxId),
          ...hostLabels({ name: input.neutralName, domainSuffix: input.domainSuffix }),
          "cc-role": input.role === "mitm" ? "mitm" : "agent", "cc-pool-role": input.role, "cc-ansible-commit": input.image.commit },
      });
      return { server: result.server as unknown as PoolServer, cents: candidate.cents };
    } catch (error) {
      if (!isUnbuildableHere(error)) throw error;
      last = error;
    }
  }
  throw last;
}
export async function readPoolServer(id: number): Promise<PoolServer | null> {
  try { return (await poolFetch<{ server: PoolServer }>(`/servers/${id}`)).server; }
  catch (e) { if (e instanceof HetznerApiError && e.status === 404) return null; throw e; }
}
export async function readPoolNetwork(id: number): Promise<PoolNetwork | null> {
  try { return (await poolFetch<{ network: PoolNetwork }>(`/networks/${id}`)).network; }
  catch (e) { if (e instanceof HetznerApiError && e.status === 404) return null; throw e; }
}

/** Re-read scope before every mutation. The caller must also own the DB state/lease. */
export async function relabelPoolServer(environment: string, pairId: string, boxId: string, id: number, labels: Record<string, string>, replace = false): Promise<void> {
  const server = await readPoolServer(id);
  if (!server || !poolLabelsMatch(server.labels, environment, pairId, boxId)) throw new Error("pool_server_scope");
  await poolFetch(`/servers/${id}`, { method: "PUT", body: JSON.stringify({ labels: replace ? labels : { ...server.labels, ...labels } }) });
}
/** Read attachment state on retries, including a crash after only one member was handed off. */
export async function handoffPoolFirewall(environment: string, pairId: string, boxId: string, serverId: number, defaultId: number, quarantineId: number | null): Promise<void> {
  const server = await readPoolServer(serverId);
  if (!server || !poolLabelsMatch(server.labels, environment, pairId, boxId)) throw new Error("pool_server_scope");
  const attached = server.public_net.firewalls ?? [];
  if (!attached.some((f) => f.id === defaultId)) await poolFetch(`/firewalls/${defaultId}/actions/apply_to_resources`, {
    method: "POST", body: JSON.stringify({ apply_to: [{ type: "server", server: { id: serverId } }] }),
  });
  if (quarantineId && attached.some((f) => f.id === quarantineId)) await poolFetch(`/firewalls/${quarantineId}/actions/remove_from_resources`, {
    method: "POST", body: JSON.stringify({ remove_from: [{ type: "server", server: { id: serverId } }] }),
  });
}
export async function renamePoolNetwork(environment: string, pairId: string, id: number, orgId: string, serverIds: number[]): Promise<void> {
  const network = await readPoolNetwork(id);
  if (!network || !poolLabelsMatch(network.labels, environment, pairId) || network.servers.length !== 2 ||
    network.servers.some((id) => !serverIds.includes(id))) throw new Error("pool_network_scope");
  await poolFetch(`/networks/${id}`, { method: "PUT", body: JSON.stringify({ name: `cc-${orgId}`, labels: { ...network.labels, "cc-org": orgId } }) });
}

export async function poolResources(environment: string, pairId: string, kind: "servers" | "networks" | "firewalls"): Promise<{ id: number; labels: Record<string, string> }[]> {
  const results: { id: number; labels: Record<string, string> }[] = [];
  const selector = Object.entries(poolLabels(environment, pairId)).map(([k, v]) => `${k}==${v}`).join(",");
  for (let page = 1; ; page++) {
    const response = await poolFetch<Record<string, { id: number; labels: Record<string, string> }[]> & { meta?: { pagination?: { next_page?: number | null } } }>(
      `/${kind}?label_selector=${encodeURIComponent(selector)}&per_page=50&page=${page}`,
    );
    results.push(...response[kind]);
    if (!response.meta?.pagination?.next_page) return results;
  }
}
export async function deletePoolResource(environment: string, pairId: string, kind: "servers" | "networks" | "firewalls", id: number): Promise<void> {
  const key = kind.slice(0, -1);
  try {
    const value = await poolFetch<Record<string, { labels: Record<string, string> }>>(`/${kind}/${id}`);
    if (!poolLabelsMatch(value[key].labels, environment, pairId)) throw new Error("pool_delete_scope");
    await poolFetch(`/${kind}/${id}`, { method: "DELETE" });
  } catch (e) { if (!(e instanceof HetznerApiError && e.status === 404)) throw e; }
}
