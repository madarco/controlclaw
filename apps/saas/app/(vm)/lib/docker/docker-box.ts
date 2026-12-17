/**
 * A box in Docker, as data: names, labels, the `docker create` arguments, the base image and the
 * first-boot script (docs/plans/docker-provider.md §2, §3). No process, no network: the calls are
 * in `docker-box.server.ts`. Everything here is unit tested.
 */

import { versionAtLeast } from "./docker-target";
export { hostArchProblem } from "./docker-arch";

/**
 * The labels on every container, network and volume the console makes on a Docker host. The console
 * removes or changes an object only when `managed-by` and `install` are its own: a second console
 * on the same host has another `install`, and its objects are never touched.
 */
export const LABEL = {
  managedBy: "bot.controlclaw.managed-by",
  install: "bot.controlclaw.install",
  org: "bot.controlclaw.org",
  vm: "bot.controlclaw.vm",
  /** `agent`, `firewall`, `network` (an organization's networks) or `frontproxy` (the host's front proxy, its network and volume). */
  role: "bot.controlclaw.role",
  /** The front proxy's run settings, hashed: a change makes the console replace its container. */
  spec: "bot.controlclaw.spec",
} as const;

export const MANAGED_BY = "controlclaw";

export type BoxRole = "agent" | "firewall";

export function boxLabels(o: { installId: string; organizationId: string; vmId?: string; role?: BoxRole | "network" }): Record<string, string> {
  return {
    [LABEL.managedBy]: MANAGED_BY,
    [LABEL.install]: o.installId,
    [LABEL.org]: o.organizationId,
    ...(o.vmId ? { [LABEL.vm]: o.vmId } : {}),
    ...(o.role ? { [LABEL.role]: o.role } : {}),
  };
}

/** `--filter label=…` arguments that match exactly these labels. */
export function labelFilters(labels: Record<string, string>): string[] {
  return Object.entries(labels).flatMap(([k, v]) => ["--filter", `label=${k}=${v}`]);
}

/** The first 8 characters of a value, lower case, letters and digits only: for names. */
export function shortId(v: string): string {
  return short(v);
}

function short(v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "x";
}

/** The container of a box: `cc-<install8>-<name>`. The name is the box's handle (already a DNS label). */
export function containerName(installId: string, name: string): string {
  return `cc-${short(installId)}-${name}`;
}

/** An organization's two networks on a host. */
export function orgNetworks(installId: string, organizationId: string): { agents: string; outside: string } {
  const base = `cc-${short(installId)}-${short(organizationId)}`;
  return { agents: `${base}-agents`, outside: `${base}-outside` };
}

/**
 * Fixed addresses on an organization's `agents` /24: the firewall .2, agents from .10, and the
 * host's front proxy at .254 (the front proxy's container is stage F4's, which fixed it there).
 */
export const ADDRESS = { firewall: 2, frontProxy: 254, firstAgent: 10, lastAgent: 250 } as const;

/** `172.31.20.0/24` and `.7` → `172.31.20.7`. */
export function addressIn(subnet: string, host: number): string {
  const [base] = subnet.split("/");
  const parts = base.split(".");
  return `${parts[0]}.${parts[1]}.${parts[2]}.${host}`;
}

/** The lowest agent address in the subnet that no box uses. Null when the /24 is full. */
export function nextAgentAddress(subnet: string, used: (string | null | undefined)[]): string | null {
  const taken = new Set(used.filter(Boolean));
  for (let h: number = ADDRESS.firstAgent; h <= ADDRESS.lastAgent; h++) {
    const ip = addressIn(subnet, h);
    if (!taken.has(ip)) return ip;
  }
  return null;
}

/** The memory limit for a box, from the size's RAM. A firewall gets 2 GB. */
export function memoryMbFor(ramGb: number): number {
  return Math.max(1, Math.round(ramGb)) * 1024;
}

/**
 * The CPU limit for a box, from the size's RAM, as Hetzner's machines pair them (about one vCPU per
 * 2 GB: 4 GB with 2, 8 with 4, 16 with 8). On a shared kernel one agent must not starve the others
 * or the firewall.
 */
export function cpusFor(ramGb: number, hostCpus?: number | null): number {
  const want = Math.max(1, Math.round(ramGb / 2));
  // Docker refuses a --cpus above the host's CPUs: capped there.
  return hostCpus && hostCpus > 0 ? Math.min(want, hostCpus) : want;
}

/** At most this many processes and threads in a box: Chrome and Node use many, a fork bomb more. */
export const PIDS_LIMIT = { agent: 8192, firewall: 2048 } as const;

/**
 * The systemd container profile spike 5 measured (§2.1, §2.2): systemd as PID 1 with its own cgroup
 * subtree remounted writable, the firewall rules (`NET_ADMIN`), FUSE for Drive folders. No
 * `--privileged`, except for Docker inside an agent, which only a person turns on.
 */
export function createArgs(o: {
  name: string;
  hostname: string;
  image: string;
  labels: Record<string, string>;
  network: string;
  ip: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  dockerInside?: boolean;
  tun?: boolean;
  /** The host's platform (`amd64`, `arm64`): the create takes that build of the image, whatever else the image store holds under its id. */
  platform?: string;
  /** `--add-host` pairs (`name:address`), for the private callback's name. */
  addHosts?: string[];
}): string[] {
  const labels = Object.entries(o.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
  const privilege = o.dockerInside
    ? [
        "--privileged",
        // Docker inside cannot put overlay on overlay: its two stores on volumes of their own, which
        // go with the container (`docker rm -v`). Spike 5, §2.2.
        "--mount",
        "type=volume,dst=/var/lib/docker",
        "--mount",
        "type=volume,dst=/var/lib/containerd",
      ]
    : [
        "--cap-add",
        "SYS_ADMIN",
        "--cap-add",
        "NET_ADMIN",
        "--security-opt",
        "apparmor=unconfined",
        "--device",
        "/dev/fuse",
        ...(o.tun ? ["--device", "/dev/net/tun"] : []),
      ];
  return [
    "create",
    "--name",
    o.name,
    "--hostname",
    o.hostname,
    ...(o.platform ? ["--platform", `linux/${o.platform}`] : []),
    ...(o.addHosts ?? []).flatMap((h) => ["--add-host", h]),
    ...labels,
    "--network",
    o.network,
    "--ip",
    o.ip,
    "--cgroupns",
    "private",
    ...privilege,
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/run/lock",
    "--memory",
    `${o.memoryMb}m`,
    // No swap on top of the limit (the host's swap is not the agent's), as `resize` sets it.
    "--memory-swap",
    `${o.memoryMb}m`,
    "--cpus",
    String(o.cpus),
    "--pids-limit",
    String(o.pidsLimit),
    "--restart",
    "unless-stopped",
    "--stop-signal",
    "SIGRTMIN+3",
    "-t",
    o.image,
  ];
}

/** Where the first boot writes its files in the box, as cloud-init would. */
export const FIRST_BOOT = {
  script: "/root/cc-first-boot.sh",
  vars: "/root/cc-ansible-vars.json",
  reporter: "/usr/local/bin/cc-provision-report",
  log: "/var/log/ansible-pull.log",
  done: "/root/cloud-init-done",
} as const;

/**
 * The base image the console builds on a host until the image per release exists (stage F1): Ubuntu
 * 24.04 with systemd as PID 1, what cloud-init would install (git, ansible-core), and the unit that
 * runs the first boot once. The role does everything else at create time.
 */
export const BASE_IMAGE_DOCKERFILE = `FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive container=docker
RUN apt-get update \\
 && apt-get install -y --no-install-recommends systemd systemd-sysv systemd-timesyncd dbus ca-certificates \\
    python3 python3-apt ansible-core git sudo curl iproute2 openssh-server \\
 && systemctl mask systemd-udevd.service systemd-udevd-kernel.socket systemd-udevd-control.socket getty.target console-getty.service
# The marker the role reads to know it is in the box container image (its private-console tasks
# are for that image only); the release's image writes the same line.
RUN mkdir -p /etc/controlclaw && printf 'IMAGE=container\\n' > /etc/controlclaw/base-image
RUN printf '%s\\n' '#!/bin/sh' 'mount -o remount,rw /sys/fs/cgroup || exit 1' 'exec /sbin/init' > /usr/local/sbin/cc-container-init \\
 && chmod 0755 /usr/local/sbin/cc-container-init \\
 && printf '%s\\n' '[Unit]' 'Description=ControlClaw first boot: the Ansible role, as cloud-init runs it' \\
    'ConditionPathExists=${FIRST_BOOT.script}' 'ConditionPathExists=!${FIRST_BOOT.done}' \\
    'Wants=network-online.target' 'After=network-online.target' \\
    '[Service]' 'Type=oneshot' 'ExecStart=/bin/bash ${FIRST_BOOT.script}' 'TimeoutStartSec=0' 'RemainAfterExit=yes' \\
    '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/cc-first-boot.service \\
 && systemctl enable cc-first-boot.service
STOPSIGNAL SIGRTMIN+3
ENTRYPOINT ["/usr/local/sbin/cc-container-init"]
`;

/** The vars every box in Docker adds to its role run, until the role reads `controlclaw_in_container` itself (F0). */
export function containerVars(o: { dockerInside?: boolean }): Record<string, string> {
  return {
    controlclaw_in_container: "true",
    // Swap is the host's: the container gets a memory limit (spike 5, §2.2).
    swap_size_mb: "0",
    // Docker inside the agent needs --privileged; off unless a person turned it on.
    controlclaw_uses_docker: o.dockerInside ? "true" : "false",
    // The disk is the owner's (owner, 2026-12-03).
    disk_encryption: "false",
  };
}

/** Single quotes for sh. */
function q(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * What cloud-init's `runcmd` does on a Hetzner box (`buildCloudInit`), as one script the first-boot
 * unit runs: the collections, `ansible-pull` with the vars file, progress reports, then the done
 * marker. A failure is reported and leaves no marker, so a restart of the container tries again.
 */
export function firstBootScript(o: { repoUrl: string; branch?: string; full: boolean; reports: boolean }): string {
  const pull = ["ansible-pull", ...(o.full ? ["--full"] : []), "-U", q(o.repoUrl), ...(o.branch ? ["-C", q(o.branch)] : []), "playbook.yml", "-e", `@${FIRST_BOOT.vars}`].join(" ");
  const report = (stage: string, rc = "") => (o.reports ? `${FIRST_BOOT.reporter} ${stage}${rc ? ` ${rc}` : ""} || true` : ":");
  return [
    "#!/bin/bash",
    "# Written by the ControlClaw console: the first boot of a box in Docker, as cloud-init runs it.",
    "set -u",
    report("started"),
    "apt-get update -qq || true",
    "ansible-galaxy collection install community.docker community.general ansible.posix",
    `(while true; do sleep 30; ${report("running")}; done) & progress=$!`,
    `${pull} > ${FIRST_BOOT.log} 2>&1; rc=$?`,
    "kill $progress 2>/dev/null || true",
    report("finished", "$rc"),
    `[ "$rc" -eq 0 ] && touch ${FIRST_BOOT.done}`,
    'exit "$rc"',
    "",
  ].join("\n");
}

/** A file to put in a box before it starts: owned by root, with this mode. */
export type BoxFile = { path: string; content: string; mode: number };

/**
 * A tar stream of files, all owned by root (uid 0, gid 0), for `docker cp - <container>:/`. Built
 * here rather than copied from disk: `docker cp` keeps the local owner, and the role refuses a vars
 * file that root does not own (spike 5).
 */
export function tarOf(files: BoxFile[]): Buffer {
  const blocks: Buffer[] = [];
  const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, "0")}\0`;
  for (const f of files) {
    const name = f.path.replace(/^\/+/, "");
    if (!name || name.length > 99 || name.split("/").includes("..")) throw new Error(`not a box path: ${f.path}`);
    const body = Buffer.from(f.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write(octal(f.mode & 0o7777, 8), 100, 8, "ascii");
    header.write(octal(0, 8), 108, 8, "ascii"); // uid
    header.write(octal(0, 8), 116, 8, "ascii"); // gid
    header.write(octal(body.length, 12), 124, 12, "ascii");
    header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii"); // checksum, as spaces while it is summed
    header.write("0", 156, 1, "ascii"); // a regular file
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("root", 265, 32, "ascii");
    header.write("root", 297, 32, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

/** A value inside a curl config file's double quotes (`curl -K`). */
export function curlConfigString(v: string): string {
  return `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t")}"`;
}

/** The vm-agent's own port in a box (the role's `vm_agent_port`), where Caddy sends `/__cc/agent/*`. */
export const VM_AGENT_PORT = 3102;

/**
 * The curl config for one console call to a box's vm-agent, run inside the box (`docker exec`): the
 * token and the body go on curl's stdin, never on a command line. The last line of curl's output is
 * the HTTP status (`write-out`).
 */
export function vmAgentCurlConfig(o: { path: string; method: "GET" | "POST"; token: string; body?: unknown; timeoutS: number }): string {
  if (!o.path.startsWith("/") || /[\s"\\]/.test(o.path)) throw new Error(`not a vm-agent path: ${o.path}`);
  return [
    `url = ${curlConfigString(`http://127.0.0.1:${VM_AGENT_PORT}${o.path}`)}`,
    `request = ${curlConfigString(o.method)}`,
    `header = ${curlConfigString(`Authorization: Bearer ${o.token}`)}`,
    ...(o.body === undefined ? [] : [`header = ${curlConfigString("Content-Type: application/json")}`, `data-binary = ${curlConfigString(JSON.stringify(o.body))}`]),
    `max-time = ${o.timeoutS}`,
    // No `{}` or `[]` expansion in the URL.
    "globoff",
    "silent",
    "show-error",
    "",
  ].join("\n");
}

/**
 * The script the call runs in the box (`sh -c`): curl reads its config from stdin and writes the
 * body to a file of its own, then the status and content type go on the first line and the body,
 * base64, on the second, so an image (the screen's thumbnail) comes back whole.
 */
export const VM_AGENT_CALL_SCRIPT =
  'f=$(mktemp) || exit 1; w=$(curl -K - -o "$f" -w "%{http_code} %{content_type}"); rc=$?; printf "%s\\n" "$w"; base64 < "$f" | tr -d "\\n"; rm -f "$f"; exit $rc';

/** The call's output → status, content type and body bytes. */
export function parseCallOutput(stdout: string): { status: number; contentType: string; body: Buffer } {
  const at = stdout.indexOf("\n");
  const head = (at >= 0 ? stdout.slice(0, at) : stdout).trim();
  const [code, ...type] = head.split(" ");
  const status = Number(code);
  return {
    status: Number.isInteger(status) && status >= 100 ? status : 502,
    contentType: type.join(" ").trim() || "application/json",
    body: Buffer.from(at >= 0 ? stdout.slice(at + 1).trim() : "", "base64"),
  };
}

/** How long an agent's first boot may take before it is stopped and locked (the whole role: about 10 minutes). */
export const FIRST_BOOT_LIMIT_MS = 45 * 60_000;

/** ControlClaw's box image (docs/ops/box-image.md), one tag per release: `<repo>:<release>`. */
export const BOX_IMAGE_REPO = "ghcr.io/madarco/controlclaw-box";
/** The first release with a box image (and the role's container mode). */
export const FIRST_BOX_IMAGE_RELEASE = "1.57.0";
/** How many releases' images a create tries, newest first (the target and the four before it). */
export const MAX_IMAGE_CANDIDATES = 5;
/** `DOCKER_BOX_IMAGE=base`: no release image, the whole role at create (developing the role). */
export const BASE_IMAGE_CHOICE = "base";

/**
 * The images a new box may be created from, in order (`ensureFirstPublishedImage` takes the first one
 * the registry has): `DOCKER_BOX_IMAGE` when set (an image by name, or `base`); otherwise the image of
 * the release a new box gets (`target`, the release of the commit an Update installs now, so a box
 * made from it and its first Update are one release), then each earlier release's down to 1.57.0
 * (`releases`, that commit's releases.json), for a release made without its image. A box made from
 * an earlier image is that release whole: its first boot runs the role from the image's own commit
 * (`cc-first-boot`, the image's marker), and its first Update takes it to the target.
 */
export function boxImageCandidates(
  target: string | null,
  releases: readonly string[] | null,
  override: string | undefined,
  why?: string | null,
): { images: string[] } | { problem: string } {
  const set = override?.trim();
  if (set) return { images: [set.toLowerCase() === BASE_IMAGE_CHOICE ? BASE_IMAGE_CHOICE : set] };
  const semver = (v: string) => /^\d+\.\d+\.\d+$/.test(v);
  // A target with no releases file is named by its date ("Build …"): no release, so no image.
  if (!target || !semver(target)) {
    return {
      // The reason's first sentence only: its own "Try again in a minute" would be said twice.
      problem: `The console could not tell which release new agents get${why ? ` (${why.split(/\.\s/)[0].replace(/\.$/, "")})` : ""}, so it does not know which box image to use. Try again in a minute, or set DOCKER_BOX_IMAGE to an image such as ${BOX_IMAGE_REPO}:${FIRST_BOX_IMAGE_RELEASE}.`,
    };
  }
  if (!versionAtLeast(target, FIRST_BOX_IMAGE_RELEASE)) {
    return {
      problem: `The release new agents get, ${target}, has no box image: agents in Docker need release ${FIRST_BOX_IMAGE_RELEASE} or later. A release reaches new agents a day after it is made, as it reaches updates.`,
    };
  }
  const earlier = [...new Set(releases ?? [])]
    .filter((v) => semver(v) && v !== target && versionAtLeast(v, FIRST_BOX_IMAGE_RELEASE) && versionAtLeast(target, v))
    .sort((a, b) => (a === b ? 0 : versionAtLeast(a, b) ? -1 : 1));
  // The five newest at most: each one a host has not got costs a pull, and a release needs only the
  // few before it when one was made without its image.
  return { images: [...new Set([target, ...earlier])].slice(0, MAX_IMAGE_CANDIDATES).map((v) => `${BOX_IMAGE_REPO}:${v}`) };
}


/** What an agent whose egress lock failed, and was stopped for it, says (`failClosedDockerEgress`). */
export const EGRESS_LOCK_FAILED = "Its only way out could not be locked to the firewall, so it was stopped. Start it again to retry.";

/** A row left in `deleting` this long: the delete died midway, and its container may still run. */
export const DELETING_STALE_MS = 30 * 60_000;

/**
 * Whether an agent's egress must be locked now (docs/features/docker-agents.md): "lock" when it is
 * past its first boot and not locked yet, "timeout" when its first boot ran out of time, else null.
 * For the status poll and the sweep.
 */
export function egressDue(
  row: { provider: string; role: string; status: string; createdAt: Date; updatedAt?: Date; docker: { egressLocked?: boolean; egressPendingSince?: string } | null },
  now = Date.now(),
): "lock" | "timeout" | null {
  if (row.provider !== "docker" || row.role !== "openclaw" || !row.docker || row.docker.egressLocked) return null;
  // A delete in progress removes the container; one that died midway left it, so it is locked. Once
  // a try has failed (`egressPendingSince`), it stays due: that write moved `updatedAt` too.
  if (row.status === "deleting") return row.docker.egressPendingSince || (row.updatedAt && now - row.updatedAt.getTime() > DELETING_STALE_MS) ? "lock" : null;
  if (row.status === "creating" || row.status === "initializing") return now - row.createdAt.getTime() > FIRST_BOOT_LIMIT_MS ? "timeout" : null;
  return "lock";
}
