import { createHash } from "node:crypto";

/**
 * The parts of reaching a Docker host that need no process or network: the SSH files, the host
 * key, versions, free subnets and the error words (docs/plans/docker-provider.md §5). The calls
 * themselves are in `docker-target.server.ts`.
 */

/** Docker 28 is the first with `gateway_mode_ipv4: isolated`, which the agents' network needs. */
export const MIN_DOCKER = "28.0.0";
/** Compose 2.24.4 is the first with `!reset` and `!override`, which the files use (the CLI checks the same). */
export const MIN_COMPOSE = "2.24.4";
/** Where the console picks the organizations' network pairs from. */
export const SUBNET_POOL = "172.31.0.0/16";

/** Every SSH connection's settings. `HostKeyAlias` makes the pinned key the only one that counts, whatever the address. */
export const HOST_KEY_ALIAS = "cc-docker-host";

export const TIMEOUTS = {
  connectS: 10,
  callMs: 60_000,
  pullMs: 15 * 60_000,
} as const;

/** The ssh config the console's `ssh` uses for one host (one folder per connection). */
export function sshConfig(dir: string): string {
  return [
    "# Written by the ControlClaw console for one Docker host; removed when the calls end.",
    "Host *",
    `  IdentityFile ${dir}/key`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${dir}/known_hosts`,
    "  GlobalKnownHostsFile /dev/null",
    `  HostKeyAlias ${HOST_KEY_ALIAS}`,
    "  StrictHostKeyChecking yes",
    "  UpdateHostKeys no",
    "  BatchMode yes",
    "  PasswordAuthentication no",
    "  KbdInteractiveAuthentication no",
    `  ConnectTimeout ${TIMEOUTS.connectS}`,
    "  ServerAliveInterval 15",
    "  ServerAliveCountMax 2",
    "  ControlMaster auto",
    `  ControlPath ${dir}/cm-%C`,
    "  ControlPersist 60",
    "  ForwardAgent no",
    "  ClearAllForwardings yes",
    "",
  ].join("\n");
}

/**
 * The `ssh` the `docker` CLI finds first on its PATH: the real one with this folder's config. The
 * `docker` CLI starts `ssh` itself and passes no options of ours, so this is how they get in.
 */
export function sshWrapper(dir: string, realSsh: string): string {
  return `#!/bin/sh\nexec ${shellQuote(realSsh)} -F ${shellQuote(`${dir}/config`)} "$@"\n`;
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

export function knownHostsLine(hostKey: string): string {
  return `${HOST_KEY_ALIAS} ${hostKey.trim()}\n`;
}

/** `DOCKER_HOST` for an SSH host. The user and address were checked on the way in. */
export function sshDockerHost(o: { address: string; port: number; user: string }): string {
  const host = o.address.includes(":") ? `[${o.address}]` : o.address;
  return `ssh://${o.user}@${host}:${o.port}`;
}

/** How the page shows a server: as `DOCKER_HOST`, without the port when it is 22. */
export function sshWhere(o: { address: string; port: number; user: string }): string {
  const host = o.address.includes(":") ? `[${o.address}]` : o.address;
  return `ssh://${o.user}@${host}${o.port === 22 ? "" : `:${o.port}`}`;
}

const KEY_TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"];

/** A host key as `<type> <base64>`, or null for anything else. */
export function parseHostKey(line: string): { type: string; key: string } | null {
  const parts = line.trim().split(/\s+/);
  // ssh-keyscan prints `<host> <type> <key>`; a stored key is `<type> <key>`.
  const at = parts.findIndex((p) => KEY_TYPES.includes(p));
  if (at < 0 || !parts[at + 1]) return null;
  const key = parts[at + 1];
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(key)) return null;
  const blob = Buffer.from(key, "base64");
  // The blob starts with its own type: a key whose type and blob disagree is not taken.
  const len = blob.length >= 4 ? blob.readUInt32BE(0) : -1;
  const inner = len > 0 && blob.length >= 4 + len ? blob.subarray(4, 4 + len).toString() : "";
  const type = parts[at] === "rsa-sha2-512" || parts[at] === "rsa-sha2-256" ? "ssh-rsa" : parts[at];
  if (inner !== type) return null;
  return { type, key };
}

/** The best key `ssh-keyscan` printed: ed25519 first, as OpenSSH itself prefers. */
export function pickHostKey(keyscanOutput: string): { type: string; key: string } | null {
  const keys = keyscanOutput
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("#"))
    .map(parseHostKey)
    .filter((k): k is { type: string; key: string } => !!k);
  const order = (t: string) => (t === "ssh-ed25519" ? 0 : t.startsWith("ecdsa") ? 1 : 2);
  return keys.sort((a, b) => order(a.type) - order(b.type))[0] ?? null;
}

/** The fingerprint `ssh-keygen -lf` prints for a key: `SHA256:<base64, no padding>`. */
export function fingerprint(hostKey: string): string {
  const k = parseHostKey(hostKey);
  if (!k) throw new Error("not an SSH public key");
  return `SHA256:${createHash("sha256").update(Buffer.from(k.key, "base64")).digest("base64").replace(/=+$/, "")}`;
}

/** The command that prints the same fingerprint on the server, for the person to compare. */
export function fingerprintCommand(type: string): string {
  const file = type === "ssh-ed25519" ? "ed25519" : type.startsWith("ecdsa") ? "ecdsa" : "rsa";
  return `ssh-keygen -lf /etc/ssh/ssh_host_${file}_key.pub`;
}

/** The lines the person runs on the server, as root (docs/plans/docker-provider.md §5.3). */
export function setupLines(o: { user: string; publicKey: string }): string[] {
  // The key line is ours (type, base64 and a comment without quotes), so single quotes hold it.
  const entry = `restrict,command="docker system dial-stdio" ${o.publicKey.trim()}`;
  return [
    // `-p '*'`: an account useradd leaves locked is refused by an sshd that runs without PAM.
    `sudo useradd -m -G docker -p '*' ${o.user}`,
    `echo ${shellQuote(entry)} | sudo -H -u ${o.user} sh -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'`,
  ];
}

/** `1.2.3` style compare; anything after the numbers (`+ds1`, `-rc1`) is ignored. */
export function versionAtLeast(have: string, want: string): boolean {
  const nums = (v: string) => (v.match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/) ?? []).slice(1, 4).map((n) => Number(n ?? 0));
  const a = nums(have);
  const b = nums(want);
  if (!a.length) return false;
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

function ipToInt(ip: string): number {
  return ip.split(".").reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;
}

/** Whether two IPv4 CIDRs overlap. Anything not IPv4 does not. */
export function overlaps(a: string, b: string): boolean {
  // Strict: four octets of 0 to 255 and a prefix of 0 to 32. Anything else is ignored, not half read.
  const range = (c: string) => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(c.trim());
    if (!m || m.slice(1, 5).some((o) => Number(o) > 255)) return null;
    const n = Number(m[5] ?? 32);
    if (n > 32) return null;
    const ip = m.slice(1, 5).join(".");
    const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0;
    const start = ipToInt(ip) & mask;
    return [start >>> 0, (start + (2 ** (32 - n) - 1)) >>> 0] as const;
  };
  const x = range(a);
  const y = range(b);
  if (!x || !y) return false;
  return x[0] <= y[1] && y[0] <= x[1];
}

/**
 * The free /24s in the pool, as pairs (an organization's firewall takes two: `agents` and
 * `outside`), given every subnet the host's networks use.
 */
export function freeSubnetPairs(used: string[], pool = SUBNET_POOL): string[][] {
  const [base] = pool.split("/");
  const [a, b] = base.split(".");
  const free: string[] = [];
  // Skip the first /24s: `up --local` takes 172.31.251 and .252, and low numbers are where people
  // put their own networks by hand.
  for (let c = 16; c < 256; c++) {
    const net = `${a}.${b}.${c}.0/24`;
    if (!used.some((u) => overlaps(u, net))) free.push(net);
  }
  const pairs: string[][] = [];
  for (let i = 0; i + 1 < free.length; i += 2) pairs.push([free[i], free[i + 1]]);
  return pairs;
}

/** A sentence for the person from what `docker` or `ssh` printed. Null: show a generic one. */
export function describeFailure(stderr: string, o: { kind: "local" | "ssh"; address?: string | null }): string | null {
  const s = stderr.toLowerCase();
  const where = o.kind === "ssh" ? (o.address ?? "the server") : "this machine";
  if (s.includes("remote host identification has changed") || s.includes("host key verification failed")) {
    return `The SSH key of ${where} changed since it was trusted, or none is trusted yet. Nothing ran. Check the key on the server, then trust it again.`;
  }
  if (s.includes("permission denied (publickey")) {
    return `${where} refused the console's SSH key. Add the line shown here to the user's authorized_keys on the server, and check that the user exists.`;
  }
  if (s.includes("could not resolve hostname")) return `The address ${o.address ?? ""} does not resolve.`.replace("  ", " ");
  if (s.includes("connection timed out") || s.includes("operation timed out")) return `${where} did not answer on its SSH port.`;
  if (s.includes("connection refused")) return o.kind === "ssh" ? `${where} refused the connection on its SSH port.` : "Docker is not running on this machine.";
  if (s.includes("no route to host") || s.includes("network is unreachable")) return `${where} cannot be reached from the console.`;
  if (s.includes("permission denied while trying to connect to the docker")) {
    return o.kind === "ssh"
      ? `The user on ${where} cannot use Docker. Add it to the docker group.`
      : "The console cannot use Docker on this machine. Add the user it runs as to the docker group, or mount /var/run/docker.sock into its container.";
  }
  if (s.includes("cannot connect to the docker daemon") || s.includes("is the docker daemon running")) return `Docker is not running on ${where}.`;
  if (s.includes("failed to connect to the docker api")) {
    return o.kind === "ssh"
      ? `Docker is not running on ${where}.`
      : "The console finds no Docker on this machine: it is not running, or its socket is not where DOCKER_HOST says (the console in a container needs /var/run/docker.sock mounted).";
  }
  if (s.includes("docker: not found") || s.includes("command not found") || s.includes("dial-stdio")) {
    return o.kind === "ssh" ? `Docker is not installed on ${where}, or is older than 18.09.` : null;
  }
  return null;
}
