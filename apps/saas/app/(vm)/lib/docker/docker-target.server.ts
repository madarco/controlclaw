import "server-only";
import { execFile } from "node:child_process";
import { mkdtemp, open, readFile, rm, writeFile, chmod, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { forgetSshFolder, keepSshFolder, sshFolderParent } from "./ssh-folders.server";
import type { DockerHostCheck } from "@/lib/db/schema/docker-host";
import { hostArchProblem } from "./docker-box";
import {
  MIN_COMPOSE,
  MIN_DOCKER,
  TIMEOUTS,
  describeFailure,
  freeSubnetPairs,
  knownHostsLine,
  pickHostKey,
  sshConfig,
  sshDockerHost,
  sshWrapper,
  versionAtLeast,
} from "./docker-target";

/**
 * One Docker host: the console's own machine or a server over SSH (docs/plans/docker-provider.md
 * §5.1). Commands run the `docker` CLI with `execFile`, never a shell, with arguments as arrays.
 */
export interface DockerTarget {
  readonly kind: "local" | "ssh";
  run(args: string[], o?: RunOptions): Promise<RunResult>;
  check(): Promise<DockerHostCheck>;
  /** Ends the SSH connection and removes its folder. Safe to call twice. */
  close(): Promise<void>;
}

export type RunOptions = { stdin?: string | Buffer; timeoutMs?: number };
export type RunResult = { code: number; stdout: string; stderr: string };

/** A refusal with a sentence for the person; the raw output stays in the log. */
export class DockerHostError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DockerHostError";
  }
}

function exec(file: string, args: string[], env: NodeJS.ProcessEnv, o: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { env, timeout: o.timeoutMs ?? TIMEOUTS.callMs, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        const e = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        if (e && e.code === "ENOENT") return resolve({ code: 127, stdout: "", stderr: `${file}: command not found` });
        if (e && (e.code === "EACCES" || e.code === "EPERM")) return resolve({ code: 126, stdout: "", stderr: `${file}: cannot be run (${e.code})` });
        // Node kills the child for both, so the code says which one it was.
        if (e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ code: 125, stdout: "", stderr: `${file}: answered more than 16 MB` });
        if (e?.killed) return resolve({ code: 124, stdout: String(stdout), stderr: `${String(stderr)}\ntimed out after ${o.timeoutMs ?? TIMEOUTS.callMs} ms` });
        resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
    if (o.stdin !== undefined) child.stdin?.end(o.stdin);
    else child.stdin?.end();
  });
}

/** The environment `docker` runs with: the console's own, minus anything that would send it elsewhere. */
function baseEnv(extra: string[] = []): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR", "DOCKER_CONFIG", ...extra]) {
    const v = process.env[k];
    if (v) env[k] = v;
  }
  return env as NodeJS.ProcessEnv;
}

/**
 * `DOCKER_HOST` for this machine: the console's own setting, else the default socket. "This
 * machine" is whatever it names: a socket, or `tcp://` with `DOCKER_TLS_VERIFY` and
 * `DOCKER_CERT_PATH`. Not `ssh://`: a server over SSH is added as one, so its key is pinned.
 */
export function localDockerHost(): string {
  return process.env.DOCKER_HOST?.trim() || "unix:///var/run/docker.sock";
}

export function localTarget(): DockerTarget {
  const dockerHost = localDockerHost();
  const env = { ...baseEnv(["DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]), DOCKER_HOST: dockerHost };
  if (dockerHost.startsWith("ssh://")) {
    throw new DockerHostError("DOCKER_HOST names a server over SSH. Add that server on Private cloud instead, so the console pins its SSH key.");
  }
  const target: DockerTarget = {
    kind: "local",
    run: (args, o) => exec("docker", args, env, o),
    check: () => checkTarget(target, { kind: "local" }),
    close: async () => {},
  };
  return target;
}

/** Whether a file starts like a compiled program (ELF, Mach-O), not a script. */
async function isExecutableBinary(path: string): Promise<boolean> {
  try {
    const fh = await open(path, "r");
    try {
      const { buffer, bytesRead } = await fh.read(Buffer.alloc(4), 0, 4, 0);
      if (bytesRead < 4) return false;
      const magic = buffer.readUInt32BE(0);
      return magic === 0x7f454c46 || [0xfeedfacf, 0xcffaedfe, 0xfeedface, 0xcefaedfe, 0xcafebabe].includes(magic);
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

/** Where a program is on this machine (`ssh`, `docker`), by the console's own PATH. */
async function which(program: "ssh" | "docker"): Promise<string> {
  const r = await exec("sh", ["-c", `command -v ${program}`], baseEnv(), { timeoutMs: 5_000 });
  const path = r.stdout.trim();
  if (r.code !== 0 || !path.startsWith("/")) throw new DockerHostError(`The ${program} command is not installed on the console's machine.`);
  return path;
}

/**
 * A server over SSH. The key, the pinned host key and the config go into a folder only this
 * process reads (0700, the key 0600), removed by `close`. `ControlMaster` keeps one connection
 * for every call until then.
 */
export async function sshTarget(o: { address: string; port: number; user: string; privateKey: string; hostKey: string }): Promise<DockerTarget> {
  const ssh = await which("ssh");
  const docker = await which("docker");
  // docker runs with a PATH of this folder alone (below), so it must be a program, not a script
  // that calls others (podman's docker shim): refused with a sentence rather than failing later.
  if (!(await isExecutableBinary(docker))) {
    throw new DockerHostError(`${docker} is a script, not Docker's own program. Install the docker CLI for servers over SSH.`);
  }
  // Under /tmp by default, not TMPDIR: the connection's socket path (`cm-%C`, 40 characters, plus
  // what ssh adds while it makes it) must fit a Unix socket's 104 bytes, and macOS's TMPDIR is long.
  // `CC_DOCKER_SSH_DIR` moves it, for a machine whose /tmp is mounted noexec.
  let dir: string;
  try {
    // The process id in the name: the start-up sweep of another console process leaves it alone.
    dir = await mkdtemp(join(sshFolderParent(), `cc-docker-${process.pid}-`));
  } catch (error) {
    throw new DockerHostError(`The console cannot make its SSH folder in ${sshFolderParent()}. Check that it exists and that the console's user can write there (CC_DOCKER_SSH_DIR).`, { cause: error });
  }
  keepSshFolder(dir);
  const bin = join(dir, "bin");
  const fail = async (message: string, cause?: unknown): Promise<never> => {
    await rm(dir, { recursive: true, force: true });
    forgetSshFolder(dir);
    throw new DockerHostError(message, { cause });
  };
  try {
    await chmod(dir, 0o700);
    await writeFile(join(dir, "key"), o.privateKey.endsWith("\n") ? o.privateKey : `${o.privateKey}\n`, { mode: 0o600 });
    await writeFile(join(dir, "known_hosts"), knownHostsLine(o.hostKey), { mode: 0o600 });
    await writeFile(join(dir, "config"), sshConfig(dir), { mode: 0o600 });
    await mkdir(bin, { mode: 0o700 });
    await writeFile(join(bin, "ssh"), sshWrapper(dir, ssh), { mode: 0o700 });
    await symlink(docker, join(bin, "docker"));
  } catch (error) {
    return fail("Could not prepare the SSH connection.", error);
  }
  // Fail closed. The `docker` CLI finds `ssh` on its PATH; that PATH holds only this folder's `bin`
  // (the wrapper and a link to docker), so no other `ssh` can be found. A wrapper that cannot run
  // (the folder is on a noexec mount) is refused here, rather than leaving docker with no ssh.
  const probe = await exec(join(bin, "ssh"), ["-V"], { PATH: bin } as unknown as NodeJS.ProcessEnv, { timeoutMs: 5_000 });
  if (probe.code !== 0) {
    return fail(
      `The console cannot run its SSH settings from ${sshFolderParent()}: the folder is probably mounted noexec. Set CC_DOCKER_SSH_DIR to a folder on a mount that allows running programs.`,
    );
  }
  const env = { ...baseEnv(), PATH: bin, DOCKER_HOST: sshDockerHost(o) };
  let closed = false;
  const target: DockerTarget = {
    kind: "ssh",
    run: async (args, ro) => {
      if (closed) throw new Error("this connection is closed");
      return exec("docker", args, env, ro);
    },
    check: () => checkTarget(target, { kind: "ssh", address: o.address }),
    close: async () => {
      if (closed) return;
      closed = true;
      await exec(ssh, ["-F", join(dir, "config"), "-O", "exit", "-p", String(o.port), `${o.user}@${o.address}`], baseEnv(), { timeoutMs: 5_000 });
      await rm(dir, { recursive: true, force: true });
      forgetSshFolder(dir);
    },
  };
  return target;
}

/** Runs `use` with a target and always closes it. */
export async function withTarget<T>(make: () => Promise<DockerTarget> | DockerTarget, run: (t: DockerTarget) => Promise<T>): Promise<T> {
  const t = await make();
  try {
    return await run(t);
  } finally {
    await t.close().catch(() => {});
  }
}

/** Every subnet the host's networks use, or null when Docker could not list them. */
export async function usedSubnets(t: DockerTarget): Promise<string[] | null> {
  const nets = await t.run(["network", "ls", "-q"]);
  if (nets.code !== 0) return null;
  const ids = nets.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) return [];
  const inspect = await t.run(["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", "--", ...ids]);
  if (inspect.code !== 0) return null;
  return inspect.stdout.split(/\s+/).filter(Boolean);
}

/** The server's host keys, without trusting any (`ssh-keyscan`). Null when none could be read. */
export async function scanHostKey(o: { address: string; port: number }): Promise<{ type: string; key: string } | null> {
  const r = await exec("ssh-keyscan", ["-T", String(TIMEOUTS.connectS), "-p", String(o.port), "-t", "ed25519,ecdsa,rsa", "--", o.address], baseEnv(), {
    timeoutMs: (TIMEOUTS.connectS + 5) * 1000,
  });
  if (r.code === 127) throw new DockerHostError("The ssh-keyscan command is not installed on the console's machine.");
  return pickHostKey(r.stdout);
}

/** A new Ed25519 key pair in OpenSSH's own format, made with `ssh-keygen`. */
export async function newSshKeypair(comment: string): Promise<{ privateKey: string; publicKey: string }> {
  const dir = await mkdtemp(join(tmpdir(), "cc-key-"));
  try {
    await chmod(dir, 0o700);
    const r = await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", join(dir, "key")], baseEnv(), { timeoutMs: 10_000 });
    if (r.code === 127) throw new DockerHostError("The ssh-keygen command is not installed on the console's machine.");
    if (r.code !== 0) throw new DockerHostError("Could not make an SSH key.");
    return { privateKey: await readFile(join(dir, "key"), "utf8"), publicKey: (await readFile(join(dir, "key.pub"), "utf8")).trim() };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What `docker info` says, as far as the check reads it: the server's word, so held to a shape and short. */
const short = z.string().max(120).nullish().catch(null);
const dockerInfo = z.object({
  ServerVersion: short,
  Architecture: short,
  OperatingSystem: short,
  OSType: short,
  NCPU: z.number().int().positive().max(4096).nullish().catch(null),
  MemTotal: z.number().int().positive().nullish().catch(null),
  // Kept, not dropped, when one entry is long: rootless is read from these.
  SecurityOptions: z
    .array(z.unknown())
    .transform((a) => a.filter((x): x is string => typeof x === "string").slice(0, 100).map((x) => x.slice(0, 500)))
    .nullish()
    .catch(null),
});

/**
 * What the console needs from a Docker host before it creates anything there: Docker 28 or later
 * (the agents' network), Compose 2.24.4 or later on the console's side (Compose runs where the
 * `docker` CLI runs, even over SSH), not rootless, Linux, and free networks.
 */
export async function checkTarget(t: DockerTarget, where: { kind: "local" | "ssh"; address?: string }): Promise<DockerHostCheck> {
  const started = Date.now();
  const result = (r: Omit<DockerHostCheck, "ms" | "ok">): DockerHostCheck => ({ ...r, ok: !r.problem, ms: Date.now() - started });
  const empty = { serverVersion: null, composeVersion: null, arch: null, os: null, rootless: null, freeSubnetPairs: null };

  const info = await t.run(["info", "--format", "{{json .}}"]);
  if (info.code === 127) return result({ ...empty, problem: "The docker command is not installed on the console's machine." });
  if (info.code !== 0) {
    const said = describeFailure(info.stderr, where);
    if (!said) console.warn("[docker] check failed", { kind: where.kind, code: info.code, stderr: info.stderr.slice(0, 500) });
    return result({ ...empty, problem: said ?? "The console could not reach Docker there. The console's log has the details." });
  }
  let parsed: z.infer<typeof dockerInfo>;
  try {
    parsed = dockerInfo.parse(JSON.parse(info.stdout));
  } catch (error) {
    console.warn("[docker] docker info was not JSON", { error });
    return result({ ...empty, problem: "Docker answered something the console could not read." });
  }
  const serverVersion = parsed.ServerVersion ?? null;
  const arch = parsed.Architecture ?? null;
  const os = parsed.OperatingSystem ?? null;
  const rootless = (parsed.SecurityOptions ?? []).some((s) => s.includes("rootless"));

  const compose = await t.run(["compose", "version", "--short"], { timeoutMs: 15_000 });
  const composeVersion = compose.code === 0 ? compose.stdout.trim() || null : null;

  const used = await usedSubnets(t);
  const free = used ? freeSubnetPairs(used).length : null;

  // Docker Desktop runs every container in one virtual machine: the agents share its memory.
  const desktopMemoryBytes = os === "Docker Desktop" ? (parsed.MemTotal ?? null) : null;
  const base = { serverVersion, composeVersion, arch, os, rootless, freeSubnetPairs: free, cpus: parsed.NCPU ?? null, ...(desktopMemoryBytes ? { desktopMemoryBytes } : {}) };
  if (parsed.OSType && parsed.OSType !== "linux") return result({ ...base, problem: `Docker there runs ${parsed.OSType} containers. Agents need Linux.` });
  if (!serverVersion || !versionAtLeast(serverVersion, MIN_DOCKER)) {
    return result({ ...base, problem: `Docker there is ${serverVersion ?? "of an unknown version"}. Agents need Docker ${MIN_DOCKER.replace(/\.0\.0$/, "")} or later.` });
  }
  if (rootless) return result({ ...base, problem: "Docker there is rootless. Agents need the system Docker: their network is cut off from the host in a way rootless Docker cannot do." });
  if (!composeVersion) return result({ ...base, problem: "Docker Compose is not installed on the console's machine. It runs where the console runs, also for a server over SSH." });
  if (!versionAtLeast(composeVersion, MIN_COMPOSE)) {
    return result({ ...base, problem: `Docker Compose on the console's machine is ${composeVersion}. Agents need ${MIN_COMPOSE} or later.` });
  }
  // An architecture no box image is built for (docs/ops/box-image.md). Whether the image a create
  // would use has a build for this one is read after the check (`boxImageForCheck`).
  const archProblem = hostArchProblem(arch);
  if (archProblem) return result({ ...base, problem: archProblem });
  if (free === 0) return result({ ...base, problem: `No free networks are left in ${"172.31.0.0/16"} there.` });
  return result({ ...base, problem: null });
}
