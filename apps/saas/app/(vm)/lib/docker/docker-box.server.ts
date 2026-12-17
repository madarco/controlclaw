import "server-only";
import { leaveOutsideNetwork } from "./console-private.server";
import { createHash } from "node:crypto";
import { BASE_IMAGE_CHOICE, BASE_IMAGE_DOCKERFILE, LABEL, boxLabels, labelFilters, tarOf, type BoxFile } from "./docker-box";
import { DockerHostError, type DockerTarget, type RunResult } from "./docker-target.server";
import type { BoxInfo, BoxProvider, BoxState } from "./box-provider";
import { hostArchProblem, imagePlatformProblem, platformOf } from "./docker-arch";

/**
 * Boxes in Docker on one host (docs/plans/docker-provider.md §3): the base image, an
 * organization's networks, containers, and the `BoxProvider` calls on them. Every change to an
 * existing object checks its labels first: this install, and for a box its row's id.
 */

function must(r: RunResult, what: string): RunResult {
  if (r.code !== 0) {
    console.warn(`[docker] ${what} failed`, { code: r.code, stderr: r.stderr.slice(0, 500) });
    throw new DockerHostError(`Docker could not ${what}. The console's log has the details.`);
  }
  return r;
}

/** The base image's tag: changes when the Dockerfile does, so a host never runs an old one. */
export function baseImageTag(): string {
  return `controlclaw-box-base:${createHash("sha256").update(BASE_IMAGE_DOCKERFILE).digest("hex").slice(0, 12)}`;
}

/**
 * One image on the host (`DOCKER_BOX_IMAGE=base`, or an image already chosen): a release image is pulled once per host (about
 * 3.5 GB); `base` builds the small base image on the host instead, and the whole role then runs at
 * create time (developing the role).
 */
export async function ensureBoxImage(t: DockerTarget, installId: string, image: string): Promise<string> {
  if (image !== BASE_IMAGE_CHOICE) {
    const have = await t.run(["image", "inspect", "--format", "{{.Id}}", image]);
    if (have.code !== 0) must(await t.run(["pull", image], { timeoutMs: 30 * 60_000 }), `pull ${image}`);
    return image;
  }
  const tag = baseImageTag();
  const have = await t.run(["image", "inspect", "--format", "{{.Id}}", tag]);
  if (have.code === 0) return tag;
  const labels = Object.entries(boxLabels({ installId, organizationId: "-" })).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  must(await t.run(["build", "-t", tag, ...labels, "-"], { stdin: BASE_IMAGE_DOCKERFILE, timeoutMs: 20 * 60_000 }), "build the base image");
  return tag;
}

/**
 * What a registry says of an image it does not serve, in the classic image store's words and in the
 * containerd image store's (Docker 29's default on a new install):
 * - `tag`: a tag it does not have (`manifest unknown`, `manifest for … not found`; containerd:
 *   `failed to resolve reference "<ref>": <ref>: not found`); an earlier release's tag may still be there;
 * - `package`: a package that is private or does not exist, which GHCR answers for the whole
 *   package with `denied` or `unauthorized` (`Head "…": denied`; containerd: `error from registry:
 *   denied`), so no other tag of it is asked for.
 * Null for anything else: a plain "not found" (DNS: `no such host`), the daemon's own "permission
 * denied" on its socket, a manifest for another platform: not the registry's answer about the image.
 */
export function notPublished(stderr: string): "tag" | "package" | null {
  if (/manifest unknown|manifest for \S+ not found|failed to resolve reference "([^"]+)": \1: not found/i.test(stderr)) return "tag";
  if (/permission denied/i.test(stderr)) return null;
  if (
    /(?:^|\n)Error response from daemon: (?:denied|unauthorized)\b|error from registry: (?:denied|unauthorized)\b|denied: requested access to the resource is denied|unauthorized: authentication required|": (?:denied|unauthorized)\s*$/im.test(stderr)
  ) {
    return "package";
  }
  return null;
}

/**
 * The platform a pull refused because the image has no build for it: Docker's own answer for an index
 * without the host's platform, in both image stores' words (`no matching manifest for linux/arm64/v8
 * in the manifest list entries`; containerd adds `: no match for platform in manifest: not found`).
 * Null for anything else. A single-platform image of another architecture is pulled without a word:
 * `ensureFirstPublishedImage` compares the pulled image's architecture too.
 */
export function noMatchingPlatform(stderr: string): string | null {
  const m = /no matching manifest for (\S+) in the manifest list entries/i.exec(stderr);
  if (!m) return null;
  return platformOf(m[1].split("/")[1] ?? null) ?? m[1];
}

/** The host's platform (`amd64`, `arm64`), as its Docker says it, or null. */
export async function hostPlatform(t: DockerTarget): Promise<string | null> {
  const r = await t.run(["version", "--format", "{{.Server.Arch}}"], { timeoutMs: 20_000 });
  return r.code === 0 ? platformOf(r.stdout.trim()) : null;
}

/**
 * An image on the host (`docker image inspect`): its id and architecture, or "absent" when Docker says
 * it has no such image. Any other failure (a timeout, the daemon) stops: an image that is there must
 * never be taken for one this create pulled, and removed as such.
 */
async function localImage(t: DockerTarget, image: string): Promise<{ id: string; platform: string | null } | "absent"> {
  const r = await t.run(["image", "inspect", "--format", "{{.Id}} {{.Architecture}}", image]);
  if (r.code !== 0) {
    if (/no such (image|object)/i.test(r.stderr)) return "absent";
    must(r, `look at the image ${image}`);
  }
  const [id = "", arch = ""] = r.stdout.trim().split(/\s+/);
  return { id, platform: platformOf(arch) };
}

/**
 * The first of `images` (`boxImageCandidates`) the host has or can pull for its own platform, said in
 * the log. An image the registry does not serve, or serves with no build for this host's platform, is
 * passed over for the next; any other failure stops. None usable: refused, naming the first image the
 * registry served with no build for the host, else the first.
 *
 * The image's architecture must be the host's, whatever its source (a release, `DOCKER_BOX_IMAGE`, an
 * image someone pulled by hand): an amd64 box image under emulation on an arm64 host boots systemd and
 * every service it starts exits 255. It answers with the image's id as well as its name: containers are
 * created from the id that was checked, so a tag moved in between (a `docker pull --platform` by hand)
 * cannot slip another image in. A wrong image this call pulled is removed again (about 3.5 GB).
 */
export async function ensureFirstPublishedImage(
  t: DockerTarget,
  installId: string,
  images: readonly string[],
  override = false,
): Promise<{ image: string; id: string; platform?: string }> {
  // Built on the host from Ubuntu's own multi-platform image: always the host's platform.
  if (images[0] === BASE_IMAGE_CHOICE) {
    const tag = await ensureBoxImage(t, installId, BASE_IMAGE_CHOICE);
    return { image: tag, id: tag };
  }
  const platform = await hostPlatform(t);
  if (!platform) must({ code: 1, stdout: "", stderr: "docker version gave no server architecture" }, "read the host's architecture");
  const archProblem = hostArchProblem(platform);
  if (archProblem) throw new DockerHostError(archProblem);
  // The first image the registry served with no build for this host: the one the refusal names.
  let otherPlatform: string | null = null;
  for (const image of images) {
    const before = await localImage(t, image);
    let have = before;
    // Not on the host, or there for another platform (pulled by hand): the pull takes this host's
    // build from the index, if it has one.
    if (before === "absent" || before.platform !== platform) {
      const pulled = await t.run(["pull", image], { timeoutMs: 30 * 60_000 });
      if (pulled.code !== 0) {
        const why = notPublished(pulled.stderr);
        if (why === "tag") {
          console.warn("[docker] box image not published; trying an earlier release's", { image, stderr: pulled.stderr.slice(0, 300) });
          continue;
        }
        if (why === "package") {
          // The whole package is refused: every other tag would be too.
          console.warn("[docker] the box image's package is private or missing", { image, stderr: pulled.stderr.slice(0, 300) });
          throw new DockerHostError(`The box image ${image} is not published or not public. Set DOCKER_BOX_IMAGE to an image that is.`);
        }
        if (noMatchingPlatform(pulled.stderr)) {
          console.warn("[docker] the box image has no build for this host's platform; trying an earlier release's", { image, platform });
          otherPlatform ??= image;
          continue;
        }
        must(pulled, `pull ${image}`);
      }
      have = await localImage(t, image);
      if (have === "absent") must({ code: 1, stdout: "", stderr: "pulled, then not there" }, `pull ${image}`);
      // A copy for another platform the pull replaced is left untagged (about 3.5 GB): removed once
      // nothing names it. `image rm` without -f: a container that uses it keeps it.
      if (before !== "absent" && have !== "absent" && have.platform === platform && before.id && before.id !== have.id) {
        const left = await t.run(["image", "inspect", "--format", "{{len .RepoTags}}", before.id]);
        if (left.code === 0 && left.stdout.trim() === "0") await t.run(["image", "rm", before.id]);
      }
    }
    if (have === "absent") continue;
    if (have.platform !== platform) {
      // A single-platform image of another architecture: the pull said nothing. Removed only when
      // Docker said it was not on the host before this pull, never an operator's own copy.
      console.warn("[docker] the box image is for another platform than the host's", { image, image_platform: have.platform, platform });
      if (before === "absent") await t.run(["image", "rm", image]);
      otherPlatform ??= image;
      continue;
    }
    if (image === images[0]) console.info("[docker] box image", { image, id: have.id, platform });
    else console.warn("[docker] using an earlier release's box image: the release new agents get has none for this host", { wanted: images[0], used: image, platform });
    return { image, id: have.id, platform: platform ?? undefined };
  }
  if (otherPlatform) throw new DockerHostError(imagePlatformProblem(platform!, otherPlatform, override));
  throw new DockerHostError(
    `The box image ${images[0]} is not published or not public${images.length > 1 ? `, nor is an earlier release's down to ${images.at(-1)!.split(":").pop()}` : ""}. Set DOCKER_BOX_IMAGE to an image that is, or wait for the release's image.`,
  );
}

/**
 * The platforms the registry has for `image`, read with `docker manifest inspect --verbose`: a few
 * kilobytes, no pull. The `docker` CLI asks the registry itself, from the console's machine and with
 * its login, as `docker pull`'s login also comes from there; it does not ask the host's daemon.
 * `missing`: the registry does not serve the tag; `denied`: the package is private or missing; null:
 * the answer could not be read (no network, an old CLI). Attestations (`unknown/unknown`) are left out.
 */
export async function registryPlatforms(t: DockerTarget, image: string): Promise<string[] | "missing" | "denied" | null> {
  // Plain HTTP only for a registry on the console's own machine (a mirror, a test registry), as
  // publish.sh allows it: without `--insecure` the CLI answers "no such manifest" for one.
  const r = await t.run(["manifest", "inspect", "--verbose", ...(isLocalRegistry(image) ? ["--insecure"] : []), image], { timeoutMs: 30_000 });
  if (r.code !== 0) {
    if (/no such manifest|manifest unknown/i.test(r.stderr)) return "missing";
    if (/\b(denied|unauthorized)\b/i.test(r.stderr)) return "denied";
    console.warn("[docker] could not read the box image's platforms", { image, code: r.code, stderr: r.stderr.slice(0, 300) });
    return null;
  }
  return parseManifestPlatforms(r.stdout);
}

/** An image on a registry on the machine that asks (`localhost`, `127.0.0.1`, any port). */
export function isLocalRegistry(image: string): boolean {
  return /^(localhost|127\.0\.0\.1)(:\d+)?\//.test(image);
}

/** The Linux platforms in `docker manifest inspect --verbose`'s answer (one object, or a list for an index). */
export function parseManifestPlatforms(stdout: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const out = new Set<string>();
  for (const e of entries) {
    const p = (e as { Descriptor?: { platform?: { os?: unknown; architecture?: unknown } } } | null)?.Descriptor?.platform;
    if (!p || p.os !== "linux" || typeof p.architecture !== "string") continue;
    const name = platformOf(p.architecture);
    if (name && name !== "unknown") out.add(name);
  }
  return out.size ? [...out].sort() : null;
}

/** The labels a network or container carries, or null when it does not exist. */
async function labelsOf(t: DockerTarget, kind: "network" | "container", name: string): Promise<Record<string, string> | null> {
  const r = await t.run([kind, "inspect", "--format", kind === "network" ? "{{json .Labels}}" : "{{json .Config.Labels}}", "--", name]);
  if (r.code !== 0) return null;
  try {
    return (JSON.parse(r.stdout) as Record<string, string> | null) ?? {};
  } catch {
    return {};
  }
}

function ours(labels: Record<string, string> | null, want: Record<string, string>): boolean {
  return !!labels && Object.entries(want).every(([k, v]) => labels[k] === v);
}

/**
 * An organization's two networks on the host: `agents`, internal and with no address for the host
 * (Docker's network is the agents' cloud firewall), and `outside`, a normal bridge. Made once, with
 * the subnets the caller picked; an existing pair is used as it is if it is ours.
 */
export async function ensureOrgNetworks(
  t: DockerTarget,
  o: { installId: string; organizationId: string; names: { agents: string; outside: string }; subnets: { agents: string; outside: string } },
): Promise<void> {
  const want = boxLabels({ installId: o.installId, organizationId: o.organizationId, role: "network" });
  for (const which of ["agents", "outside"] as const) {
    const name = o.names[which];
    const labels = await labelsOf(t, "network", name);
    if (labels) {
      if (!ours(labels, want)) throw new DockerHostError(`A network named ${name} exists on this host and was not made by this console.`);
      // An agents network is used again only if it is still what it was made as: internal, with no
      // address for the host. Changed by hand, it would no longer be the agents' cloud firewall.
      if (which === "agents") {
        const r = await t.run(["network", "inspect", "--format", '{{.Internal}} {{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}', "--", name]);
        if (r.code !== 0 || r.stdout.trim() !== "true isolated") {
          throw new DockerHostError(`The network ${name} on this host is no longer internal and isolated. Remove it (docker network rm ${name}) and try again.`);
        }
      }
      continue;
    }
    const args = [
      "network",
      "create",
      ...Object.entries(want).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
      "--subnet",
      o.subnets[which],
      ...(which === "agents" ? ["--internal", "--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "--ipv6=false"] : []),
      "--",
      name,
    ];
    must(await t.run(args), `create the network ${name}`);
  }
}

/** The subnets of an organization's networks already on the host, when both are there and ours; else null. */
export async function existingOrgSubnets(
  t: DockerTarget,
  o: { installId: string; organizationId: string; names: { agents: string; outside: string } },
): Promise<{ agents: string; outside: string } | null> {
  const want = boxLabels({ installId: o.installId, organizationId: o.organizationId, role: "network" });
  const subnetOf = async (name: string) => {
    if (!ours(await labelsOf(t, "network", name), want)) return null;
    const r = await t.run(["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", "--", name]);
    return r.code === 0 ? (r.stdout.trim().split(/\s+/)[0] ?? null) || null : null;
  };
  const agents = await subnetOf(o.names.agents);
  const outside = await subnetOf(o.names.outside);
  return agents && outside ? { agents, outside } : null;
}

/**
 * Removes an organization's networks, if they are ours and empty. The agents network first; when it
 * cannot be removed, `outside` is kept too: a new firewall reuses a pair only whole
 * (`existingOrgSubnets`), and half of one would give it addresses from a subnet the kept network
 * does not have.
 */
export async function removeOrgNetworks(t: DockerTarget, o: { installId: string; organizationId: string; names: { agents: string; outside: string } }): Promise<void> {
  const want = boxLabels({ installId: o.installId, organizationId: o.organizationId, role: "network" });
  for (const name of [o.names.agents, o.names.outside]) {
    if (!ours(await labelsOf(t, "network", name), want)) continue;
    // The console relay (a console with nothing public) sits on `outside`: taken off first.
    if (name === o.names.outside) await leaveOutsideNetwork(t, o.installId, name);
    const r = await t.run(["network", "rm", "--", name]);
    if (r.code !== 0) {
      console.warn(`[docker] could not remove the network ${name}; the organization's networks are kept`, { stderr: r.stderr.slice(0, 300) });
      return;
    }
  }
}

/**
 * Creates a box: `docker create` with the arguments from `createArgs`, the files copied in as root
 * before it starts, the extra networks connected, then started. On any failure what was made is
 * removed, so a retry starts clean.
 */
export async function createBox(
  t: DockerTarget,
  o: { name: string; args: string[]; files: BoxFile[]; networks: { name: string; ip?: string }[]; want: Record<string, string> },
): Promise<string> {
  try {
    const created = must(await t.run(o.args, { timeoutMs: 120_000 }), `create the container ${o.name}`);
    const id = created.stdout.trim().split("\n").pop() ?? "";
    if (o.files.length) must(await t.run(["cp", "-", `${o.name}:/`], { stdin: tarOf(o.files) }), `copy the first-boot files into ${o.name}`);
    for (const n of o.networks) {
      must(await t.run(["network", "connect", ...(n.ip ? ["--ip", n.ip] : []), "--", n.name, o.name]), `connect ${o.name} to ${n.name}`);
    }
    must(await t.run(["start", "--", o.name], { timeoutMs: 120_000 }), `start ${o.name}`);
    return id;
  } catch (error) {
    await removeBox(t, o.name, o.want).catch(() => {});
    throw error;
  }
}

/** Removes a container, only if its labels match `want` (this install, this row). */
export async function removeBox(t: DockerTarget, name: string, want: Record<string, string>): Promise<"removed" | "missing" | "not ours"> {
  const labels = await labelsOf(t, "container", name);
  if (!labels) return "missing";
  if (!ours(labels, want)) {
    console.warn(`[docker] left ${name} alone: its labels are not this install's for this box`);
    return "not ours";
  }
  // `-v`: with its anonymous volumes (Docker inside's stores).
  must(await t.run(["rm", "-f", "-v", "--", name], { timeoutMs: 120_000 }), `remove ${name}`);
  return "removed";
}

/** Containers on the host with these labels (names). */
export async function findBoxes(t: DockerTarget, labels: Record<string, string>): Promise<string[]> {
  const r = must(await t.run(["ps", "-a", "--format", "{{.Names}}", ...labelFilters(labels)]), "list containers");
  return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
}

type Inspect = { State?: { Status?: string; Running?: boolean; Restarting?: boolean }; HostConfig?: { Memory?: number }; NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> } };

/** The `BoxProvider` for one host and one organization's agents network. */
export function dockerBoxProvider(t: DockerTarget, o: { installId: string; vmId: string; agentsNetwork: string; outsideNetwork: string }): BoxProvider {
  const want = boxLabels({ installId: o.installId, organizationId: "", vmId: o.vmId });
  delete want[LABEL.org];
  const check = async (ref: string) => {
    if (!ours(await labelsOf(t, "container", ref), want)) throw new DockerHostError(`The container ${ref} is not this console's box for this agent.`);
  };
  return {
    id: "docker",
    capabilities: () => ({ snapshots: false, diskSize: false, publicIp: false, dockerInside: true }),
    async getServer(ref) {
      const r = await t.run(["inspect", "--format", "{{json .}}", "--", ref]);
      if (r.code !== 0) {
        // Missing only when Docker says so: a dropped connection or a restarting daemon is not a gone box.
        if (/no such (object|container)/i.test(r.stderr)) return { ref, state: "missing", privateIp: null, memoryMb: null } satisfies BoxInfo;
        must(r, `read the state of ${ref}`);
      }
      const i = JSON.parse(r.stdout) as Inspect;
      const status = i.State?.Status ?? "";
      const state: BoxState = i.State?.Running ? "running" : status === "created" || i.State?.Restarting ? "starting" : "stopped";
      return {
        ref,
        state,
        privateIp: i.NetworkSettings?.Networks?.[o.agentsNetwork]?.IPAddress || null,
        memoryMb: i.HostConfig?.Memory ? Math.round(i.HostConfig.Memory / (1024 * 1024)) : null,
      };
    },
    async power(ref, op) {
      await check(ref);
      const cmd = op === "on" ? "start" : op === "off" ? "stop" : "restart";
      must(await t.run([cmd, "--", ref], { timeoutMs: 180_000 }), `${cmd} ${ref}`);
    },
    async resize(ref, memoryMb, cpus) {
      await check(ref);
      // memory-swap equal to memory: no swap on top of the limit. CPUs follow the size, as at create.
      must(await t.run(["update", "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", String(cpus), "--", ref]), `change the memory of ${ref}`);
    },
    async deleteServer(ref) {
      await removeBox(t, ref, want);
    },
    async exec(ref, argv, stdin, timeoutMs = 60_000) {
      await check(ref);
      return t.run(["exec", "-i", "--", ref, ...argv], { stdin, timeoutMs });
    },
    async egressLock(ref, on) {
      await check(ref);
      const r = on
        ? await t.run(["network", "disconnect", "--", o.outsideNetwork, ref])
        : await t.run(["network", "connect", "--", o.outsideNetwork, ref]);
      // Already in the state asked for: fine.
      if (r.code !== 0 && !/is not connected|already exists|already attached/i.test(r.stderr)) must(r, `${on ? "lock" : "open"} the egress of ${ref}`);
    },
  };
}
