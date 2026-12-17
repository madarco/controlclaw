import "server-only";
import { deleteOwned, getFirewallId, hcloudFetch, operatorSshKeys, ownershipSelector } from "./hetzner";
import { installId, ownershipLabels } from "./cloud-setup.server";
import { isLockedSelfHosted, isSelfHosted } from "@/lib/runtime-env";
import { PROD_ANSIBLE_BRANCH, PROD_ANSIBLE_REPO } from "./ansible-source";
import { parseGitHubRepo } from "./update-available";
import {
  ANSIBLE_COMMIT_LABEL,
  BASE_IMAGE_CANDIDATE_LABEL,
  BASE_IMAGE_LABEL,
  KEEP_SNAPSHOTS,
  BASE_IMAGE_PROMOTED_LABEL,
  BASE_IMAGE_DURATION_LABEL,
  BASE_IMAGE_STARTED_LABEL,
  baseImageOrder,
  baseImageCloudInit,
  isCommitRef,
} from "./base-image";

/**
 * Building a base image, from the control plane.
 *
 * The control plane never shells into the build box: it has no key for one, and giving it one would
 * put a new secret on the path whose whole point is that it needs none. So the box is told
 * everything up front in its cloud-config, does the work, checks itself, scrubs itself, and powers
 * itself off — and **powering off is the success signal**. A box that is still running when the
 * deadline passes failed something, and is deleted without being snapshotted.
 */

/** Where a build box is created. Same place the manual script has always used. */
const BUILD_LOCATION = "nbg1";
const BUILD_SERVER_TYPE = "cx23";

/**
 * How long a build box gets to provision, verify, scrub and power itself off.
 *
 * Measured 2026-09-29 on a build that ran the whole role twice from stock Ubuntu: ~6 min for the
 * firewall pass, 7:14 for the agent pass, and ~8 min for the packages the role gates skip (the
 * mitmproxy wheel and the connector image are most of it) — call it twenty-five minutes. 45 leaves
 * room for a slow mirror without letting a wedged box bill all day, and it is also the age at which
 * the sweep collects one, so it must stay comfortably longer than a real build.
 *
 * Note what this deadline cannot do: a build that FAILS cannot say so, because powering off is the
 * only signal a box has and a failed one deliberately stays up. So a failure costs the full 45
 * minutes of waiting before the orchestrator gives up. That is why the verify collects every
 * failure in one pass rather than exiting on the first — see `verifyScript`.
 */
export const BUILD_TIMEOUT_MS = 45 * 60_000;

/**
 * The label the hourly sweep collects on, and the one it must not.
 *
 * A build a person started is KEPT when it fails, and its log is the only record of why — so it
 * carries the second label instead, and the sweep never sees it. Whoever kept it deletes it; the
 * script says so. Sharing one label would have the cron delete a failed build an engineer was
 * still reading, usually within the hour.
 */
const BUILD_ROLE = "base-image-build";
const BUILD_ROLE_KEPT = "base-image-build-manual";

export interface BaseImageSnapshot {
  id: number;
  created: string;
  description: string;
  status: string;
  labels: Record<string, string>;
}

type ImagesResponse = { images?: BaseImageSnapshot[]; meta?: { pagination?: { next_page?: number | null } } };
type ServerResponse = { server: { id: number; status: string } };
type ImageActionResponse = { image?: { id: number } };

/** Self-hosted, a listing also asks for this install's label: only what this console built is its own. */
async function scoped(selector: string): Promise<string> {
  return isSelfHosted() ? `${selector},${ownershipSelector(await installId())}` : selector;
}

/** Every snapshot carrying `label`, newest first. */
export async function listBaseImages(label: string): Promise<BaseImageSnapshot[]> {
  const images: BaseImageSnapshot[] = [];
  let page: number | null = 1;
  const selector = await scoped(label);
  while (page) {
    const res: ImagesResponse = await hcloudFetch<ImagesResponse>(
      `/images?type=snapshot&label_selector=${encodeURIComponent(selector)}&sort=created:desc&per_page=50&page=${page}`,
    );
    images.push(...res.images ?? []);
    page = res.meta?.pagination?.next_page ?? null;
  }
  return images;
}

/**
 * The `controlclaw-ansible` commit production boots from right now.
 *
 * Returns null rather than throwing when GitHub cannot be reached: not knowing the tip means "do
 * not rebuild this hour", which is the safe answer. A token is honoured when the deployment has
 * one and is not needed — the repo is public and nothing here writes.
 */
export async function prodAnsibleCommit(branch: "main" | "next" = "main"): Promise<string | null> {
  return (await ansibleBranchTip(branch)).sha;
}

/** Absence of next is different from a failed read: only the latter blocks pruning. */
export async function ansibleBranchTip(branch: string): Promise<{ sha: string | null; readable: boolean; subject?: string }> {
  const parsed = parseGitHubRepo(PROD_ANSIBLE_REPO);
  if (!parsed) return { sha: null, readable: false };
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "controlclaw-base-image",
  };
  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits/${branch}`,
      { headers, signal: AbortSignal.timeout(10_000), cache: "no-store" },
    );
    if (res.status === 404) return { sha: null, readable: true };
    if (res.status === 422) {
      const error = await res.json() as { message?: unknown };
      if (error.message === `No commit found for SHA: ${branch}`) return { sha: null, readable: true };
    }
    if (!res.ok) return { sha: null, readable: false };
    const data = await res.json() as { sha?: unknown; commit?: { message?: unknown } };
    const subject = typeof data.commit?.message === "string" ? data.commit.message.split("\n")[0] : undefined;
    return typeof data.sha === "string" && /^[0-9a-f]{40}$/.test(data.sha)
      ? { sha: data.sha, readable: true, subject } : { sha: null, readable: false };
  } catch {
    return { sha: null, readable: false };
  }
}

/** The commit the newest candidate was built from, or null when there is no candidate. */
export function commitOf(image: BaseImageSnapshot | undefined): string | null {
  return image?.labels?.[ANSIBLE_COMMIT_LABEL] ?? null;
}

export interface BuildResult {
  imageId: number;
  commit: string;
  /** Snapshots deleted by the prune that follows a successful build. */
  pruned: number[];
}

export interface BuildSource {
  /** Overridden by the manual script and in tests; the cron always builds the production pin. */
  ansibleRepo?: string;
  ansibleBranch?: string;
  /**
   * SSH keys for the build box. Defaults to `operatorSshKeys()`, exactly like every other box this
   * deployment creates — which on production is the `no_access` key, so the box is unreachable but
   * is not given a Hetzner root password either.
   *
   * Nothing ever logs in during a build. The keys matter only when one FAILS: the box is then kept,
   * and its log is the one record of what went wrong.
   */
  sshKeys?: string[];
  /**
   * Keep the build box when the build fails, instead of deleting it.
   *
   * For a person at a terminal, who can read the log and will delete the box. The cron leaves it
   * false: an hourly job that kept a box per failure would quietly accumulate servers, and it has
   * nobody to tell.
   */
  keepOnFailure?: boolean;
}

/**
 * Create the build box. It is handed everything it needs in its cloud-config and is not spoken to
 * again until it powers itself off.
 */
export async function startBaseImageBuild(opts: BuildSource & { now?: () => number } = {}): Promise<number> {
  const now = opts.now ?? Date.now;
  // A self-hosted console makes its inert key and default firewall on first use; a build may come first.
  if (isSelfHosted()) {
    const setup = await import("./cloud-setup.server");
    // Only where `operatorSshKeys` will use it: a dev console names its own keys.
    if (!opts.sshKeys && isLockedSelfHosted()) await setup.ensureNoAccessKey();
    // As below, a missing firewall setting is not a reason to refuse to build.
    await setup.ensureDefaultFirewall().catch((error) => console.warn("[base-image] could not make the default firewall; building without it", error));
  }
  let firewallIds: number[] | null = null;
  try {
    firewallIds = [getFirewallId()];
  } catch {
    console.warn("[base-image] HCLOUD_FIREWALL_ID is not set — the build box will have no inbound firewall");
  }
  const created = await hcloudFetch<ServerResponse>("/servers", {
    method: "POST",
    body: JSON.stringify({
      name: `base-image-build-${Math.floor(now() / 1000)}`,
      server_type: BUILD_SERVER_TYPE,
      location: BUILD_LOCATION,
      image: "ubuntu-24.04",
      public_net: { enable_ipv4: true, enable_ipv6: false },
      // The same inbound firewall every other box this app creates gets. Nothing in a build needs
      // inbound at all, and without it a stock Ubuntu box with a public address sits open for the
      // forty-odd minutes of every cron run. Missing configuration is not a reason to refuse to build.
      ...(firewallIds ? { firewalls: firewallIds.map((id) => ({ firewall: id })) } : {}),
      start_after_create: true,
      ssh_keys: opts.sshKeys ?? operatorSshKeys(),
      user_data: baseImageCloudInit({
        ansibleRepo: opts.ansibleRepo ?? PROD_ANSIBLE_REPO,
        ansibleBranch: opts.ansibleBranch ?? PROD_ANSIBLE_BRANCH,
      }),
      labels: { "cc-role": opts.keepOnFailure ? BUILD_ROLE_KEPT : BUILD_ROLE, ...(await ownershipLabels()) },
    }),
  });
  return created.server.id;
}

/** The build box's public address, for the one case that needs it: reading a failed build's log. */
export async function buildServerIp(serverId: number): Promise<string | null> {
  try {
    const s = await hcloudFetch<{ server: { public_net?: { ipv4?: { ip?: string } } } }>(`/servers/${serverId}`);
    return s.server.public_net?.ipv4?.ip ?? null;
  } catch {
    return null;
  }
}

/**
 * Has the build box finished?
 *
 * `off` is success and nothing else is: the box only reaches `poweroff` at the end of a run in
 * which every verify and every scrub check passed. A box that is gone was deleted underneath us,
 * which is a failure rather than a silent success.
 */
export async function baseImageBuildFinished(serverId: number): Promise<boolean> {
  try {
    const s = await hcloudFetch<ServerResponse>(`/servers/${serverId}`);
    return s.server.status === "off";
  } catch (error) {
    // Not finished, rather than an error. One 502 from the Hetzner API at minute twelve used to
    // escape the polling loop and throw away the whole build — and in the cron, whose steps do not
    // retry, take the build box with it. A box that has really gone keeps answering "not yet" and
    // is caught by the deadline, which is the same outcome by a calmer route.
    console.warn(`[base-image] could not read build server ${serverId}; treating as unfinished`, error);
    return false;
  }
}

/** Snapshot a build box that has powered itself off, and label it for the cron and for `resolveBaseImage`. */
export async function snapshotBaseImageBuild(serverId: number, commit: string, now: () => number = Date.now, startedAt?: number): Promise<number> {
  const snap = await hcloudFetch<ImageActionResponse>(`/servers/${serverId}/actions/create_image`, {
    method: "POST",
    body: JSON.stringify({
      type: "snapshot",
      description: `controlclaw base ${new Date(now()).toISOString()} (${commit.slice(0, 12)})`,
      labels: {
        [BASE_IMAGE_CANDIDATE_LABEL]: "",
        [ANSIBLE_COMMIT_LABEL]: commit,
        ...(startedAt ? { [BASE_IMAGE_STARTED_LABEL]: String(startedAt) } : {}),
        arch: "x86",
        ...(await ownershipLabels()),
      },
    }),
  });
  const imageId = snap.image?.id;
  if (!imageId) throw new Error("Hetzner accepted the snapshot request but returned no image id");
  return imageId;
}

export async function baseImageAvailable(imageId: number): Promise<boolean> {
  const res = await hcloudFetch<{ image?: { status?: string } }>(`/images/${imageId}`);
  return res.image?.status === "available";
}

/** Never throws: a build box that outlives its build bills by the hour, so this is best-effort and loud. */
export async function deleteBuildServer(serverId: number): Promise<void> {
  await deleteOwned("servers", serverId).catch((error) => {
    console.warn(`[base-image] could not delete build server ${serverId} — it will keep billing`, error);
  });
}

/**
 * Build one candidate snapshot and prune the old ones, start to finish, in one call.
 *
 * For `scripts/build-base-image.ts`, which runs on somebody's machine and can simply wait. The
 * rebuild cron cannot — a Vercel function is measured in seconds, not in the forty-odd minutes this
 * takes — so it drives the same steps itself with `step.sleep` between them.
 */
export async function buildBaseImage(opts: BuildSource & {
  commit: string;
  onPhase?: (phase: string) => void;
  now?: () => number;
}): Promise<BuildResult> {
  const now = opts.now ?? Date.now;
  const say = opts.onPhase ?? (() => {});

  say("creating the build box");
  // Pull the commit this snapshot will be LABELLED with, not the branch it came from. See
  // `BaseImageBuildOpts.ansibleBranch`: the two can otherwise disagree, and the box believes the
  // marker while the cron believes the label.
  const ansibleBranch = opts.ansibleBranch ?? (isCommitRef(opts.commit) ? opts.commit : undefined);
  const serverId = await startBaseImageBuild({ ...opts, ansibleBranch, now });
  say(`build box ${serverId} created`);

  try {
    say("waiting for it to build, verify, scrub and power itself off");
    const deadline = now() + BUILD_TIMEOUT_MS;
    let off = false;
    while (now() < deadline) {
      await sleep(15_000);
      if (await baseImageBuildFinished(serverId)) {
        off = true;
        break;
      }
    }
    // The box only powers itself off at the end of a run in which every check passed. Still running
    // means something failed, and the log is on a disk we are about to throw away — so say so
    // loudly rather than snapshot a box whose state nobody has checked.
    if (!off) throw new Error(`base image build ${serverId} did not finish inside ${BUILD_TIMEOUT_MS / 60_000} minutes`);

    say("snapshotting");
    const imageId = await snapshotBaseImageBuild(serverId, opts.commit, now);

    say(`waiting for image ${imageId}`);
    if (!(await waitForImage(imageId, now))) throw new Error(`snapshot ${imageId} did not become available`);

    const pruned = await pruneBaseImages(BASE_IMAGE_CANDIDATE_LABEL, KEEP_SNAPSHOTS);
    // Only once the snapshot exists: a build box left behind bills by the hour and holds a public IP.
    await deleteBuildServer(serverId);
    return { imageId, commit: opts.commit, pruned };
  } catch (error) {
    // Keep a box the caller can actually get into. A failed build's only record is
    // /var/log/base-image-build.log on its own disk, so deleting it here would throw away the one
    // thing that says what went wrong. With no keys on it there is nothing to read, so it goes —
    // which is the cron's case, and why a build box never outlives a cron run.
    if (opts.keepOnFailure) {
      const ip = await buildServerIp(serverId);
      say(`build FAILED — keeping server ${serverId}${ip ? ` — ssh root@${ip} and read /var/log/base-image-build.log` : ""}`);
      say(`it bills by the hour; delete it when you are done with it`);
    } else {
      await deleteBuildServer(serverId);
    }
    throw error;
  }
}

async function waitForImage(imageId: number, now: () => number): Promise<boolean> {
  const deadline = now() + 15 * 60_000;
  while (now() < deadline) {
    const res = await hcloudFetch<{ image?: { status?: string } }>(`/images/${imageId}`);
    if (res.image?.status === "available") return true;
    await sleep(10_000);
  }
  return false;
}

/**
 * Delete everything but the newest `keep` snapshots of one label.
 *
 * The newest is what new boxes boot from; the one behind it is the way back if it turns out to be
 * bad. Anything older is only storage. Never touches an image of another label, so pruning
 * candidates cannot delete what production is booting from.
 */
export async function pruneBaseImages(label: string, keep = KEEP_SNAPSHOTS): Promise<number[]> {
  const next = await ansibleBranchTip("next");
  if (!next.readable) return [];
  const all = await listBaseImages(label);
  // One ready candidate suffices even when an operator forces several builds of the same SHA.
  const protectedId = next.sha ? all.find((i) => i.status === "available" && commitOf(i) === next.sha)?.id : undefined;
  const images = all.filter((i) => i.status === "available" && !(BASE_IMAGE_LABEL in i.labels) && i.id !== protectedId);
  const deleted: number[] = [];
  for (const image of images.slice(keep)) {
    try {
      // Re-read before deletion: an operator may have promoted it since the listing.
      const fresh = await hcloudFetch<{ image: BaseImageSnapshot }>(`/images/${image.id}`);
      if (BASE_IMAGE_LABEL in fresh.image.labels || fresh.image.id === protectedId) continue;
      await hcloudFetch(`/images/${image.id}`, { method: "DELETE" });
      deleted.push(image.id);
    } catch (error) {
      console.warn(`[base-image] could not delete snapshot ${image.id}`, error);
    }
  }
  return deleted;
}

/** Remove surplus live labels first; deletion only ever sees unlabelled candidates. */
export async function retireOldBaseImages(): Promise<number[]> {
  const live = (await listBaseImages(BASE_IMAGE_LABEL)).filter((i) => i.status === "available").sort(baseImageOrder);
  const retired: number[] = [];
  for (const image of live.slice(KEEP_SNAPSHOTS)) {
    const fresh = await hcloudFetch<{ image: BaseImageSnapshot }>(`/images/${image.id}`);
    const labels = { ...fresh.image.labels };
    delete labels[BASE_IMAGE_LABEL];
    labels[BASE_IMAGE_CANDIDATE_LABEL] = "";
    await hcloudFetch(`/images/${image.id}`, { method: "PUT", body: JSON.stringify({ labels }) });
    retired.push(image.id);
  }
  return retired;
}

/** Return the predecessor only after rechecking GitHub immediately before the label write. */
export async function promoteBaseImage(imageId: number, commit: string, durationSeconds: number) {
  const { image } = await hcloudFetch<{ image: BaseImageSnapshot }>(`/images/${imageId}`);
  if (image.status !== "available" || commitOf(image) !== commit || !(BASE_IMAGE_CANDIDATE_LABEL in image.labels) || BASE_IMAGE_LABEL in image.labels || BASE_IMAGE_PROMOTED_LABEL in image.labels) return null;
  const live = (await listBaseImages(BASE_IMAGE_LABEL)).filter((i) => i.status === "available").sort(baseImageOrder);
  if (await prodAnsibleCommit() !== commit) return null;
  await hcloudFetch(`/images/${imageId}`, {
    method: "PUT",
    body: JSON.stringify({ labels: { ...image.labels, [BASE_IMAGE_LABEL]: "", [BASE_IMAGE_PROMOTED_LABEL]: String(Date.now()), [BASE_IMAGE_DURATION_LABEL]: String(durationSeconds) } }),
  });
  return { imageId, previousImageId: live[0]?.id ?? null, commit, durationSeconds };
}

export async function recordBaseImageDuration(imageId: number, seconds: number): Promise<void> {
  const { image } = await hcloudFetch<{ image: BaseImageSnapshot }>(`/images/${imageId}`);
  await hcloudFetch(`/images/${imageId}`, { method: "PUT", body: JSON.stringify({ labels: { ...image.labels, [BASE_IMAGE_DURATION_LABEL]: String(seconds) } }) });
}

/**
 * Delete any of the CRON's build boxes older than the build timeout.
 *
 * The cron deletes its box on every path it can reach, so this is for the path it cannot: the
 * function throwing outright, a deploy mid-flight. Without it that box bills by the hour forever,
 * because nothing else ever looks at these. It runs at the start of every rebuild check, which is
 * the one thing guaranteed to keep happening.
 *
 * `BUILD_ROLE` and not `BUILD_ROLE_KEPT`: a build somebody started by hand is kept on purpose when
 * it fails, and its log is the only account of why. Collecting those here would delete it out from
 * under whoever was reading it, usually within the hour.
 */
export async function sweepStaleBuildServers(now: () => number = Date.now): Promise<number[]> {
  const selector = await scoped(`cc-role=${BUILD_ROLE}`);
  const servers: Array<{ id: number; created: string }> = [];
  for (let page: number | null = 1; page; ) {
    const res: { servers?: Array<{ id: number; created: string }>; meta?: { pagination?: { next_page?: number | null } } } = await hcloudFetch(
      `/servers?label_selector=${encodeURIComponent(selector)}&per_page=50&page=${page}`,
    );
    servers.push(...(res.servers ?? []));
    page = res.meta?.pagination?.next_page ?? null;
  }
  const cutoff = now() - BUILD_TIMEOUT_MS;
  const deleted: number[] = [];
  for (const server of servers) {
    if (Date.parse(server.created) > cutoff) continue;
    await deleteBuildServer(server.id);
    deleted.push(server.id);
  }
  return deleted;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
