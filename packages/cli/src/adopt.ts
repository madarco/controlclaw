import { createHash } from "node:crypto";
import { join } from "node:path";
import { composeIn, releaseImage } from "./fwcontainer.js";
import { cliVersion, installBaseUrlArgs, releaseAsset, releaseFile, releaseVmAgent } from "./release.js";
import { firewallRecordPath, loadFirewall } from "./state.js";
import type { Sys } from "./sys.js";

/**
 * A firewall and agents a console adopts (docs/plans/byoc.md):
 * - `controlclaw install --console <url>`: the firewall installed (or the one here), then
 *   `mitm-agent adopt` with the console's code on stdin, then restarted with the console's settings;
 * - the host's update unit: the firewall (or the agent) writes `update-request.json` in its state
 *   folder, a systemd path unit runs `controlclaw update --from-request <folder> --kind <kind>`, which
 *   updates to a release signed with the release key and answers in `update-result.json`.
 */

interface Say {
  out: (l: string) => void;
  err: (l: string) => void;
}

/** The console's origin, as the firewall and the vm-agent take it. */
export function consoleOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol === "https:") return u.origin;
    // Plain HTTP only to this machine: anywhere else the firewall's control traffic is in clear.
    if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return u.origin;
    return null;
  } catch {
    return null;
  }
}

/** Why `--console` was refused, for the message. */
export const CONSOLE_URL_RULE = "an https URL (plain http only for a console on this machine: localhost, 127.0.0.1 or [::1])";

/** Where an install --host keeps its environment, and its binaries. */
const HOST_ROOT = "/opt/controlclaw";
const HOST_ETC = "/etc/controlclaw";
/** The Docker volume `install` gives the firewall (`firewallNetworks`), under its Compose project. */
export const FIREWALL_VOLUME = "controlclaw-firewall_firewall";

/** `mitm-agent adopt` in the firewall installed here, the code on its stdin. */
export function adoptArgv(kind: "docker" | "host", origin: string, record: { project?: string; dir?: string; image: string }): string[] {
  if (kind === "docker") {
    const compose = composeIn(record.project!, record.dir!);
    // With the firewall agent's own settings, as the entrypoint starts it: its ids are the ones its
    // stores are sealed for (docker exec has none of them).
    return compose(
      "exec", "-T", "-u", "controlclaw", "firewall", "sh", "-c",
      'set -a; . /usr/local/lib/controlclaw/mitm-agent.env; set +a; exec mitm-agent adopt --console "$1" --install docker',
      "sh", origin,
    );
  }
  const bin = join(HOST_ROOT, "rust", record.image, "mitm-agent");
  // The firewall agent's own environment (its unit's files), then as its user.
  return [
    "sh",
    "-c",
    `set -a; . ${HOST_ROOT}/standalone/mitm-agent.env; [ ! -f ${HOST_ETC}/firewall.env ] || . ${HOST_ETC}/firewall.env; set +a; exec runuser -u controlclaw -- "$0" adopt --console "$1" --install host`,
    bin,
    origin,
  ];
}

/** Restart what reads `adopted.env`: the container, or the proxy's and the agent's units. */
export function restartArgv(kind: "docker" | "host", record: { project?: string; dir?: string }): string[] {
  if (kind === "docker") return composeIn(record.project!, record.dir!)("restart", "firewall");
  return ["systemctl", "restart", "controlclaw-mitmproxy", "controlclaw-mitm-agent"];
}

/** Whether the firewall installed here has joined the console at `origin` already (no code needed again). */
export async function joinedAlready(sys: Sys, origin: string): Promise<boolean> {
  const record = loadFirewall(sys);
  if (!record) return false;
  const was = await readKeysFile(sys, record, "adopted.json").catch(() => null);
  if (!was) return false;
  try {
    return (JSON.parse(was) as { console_url?: string }).console_url === origin;
  } catch {
    return false;
  }
}

/**
 * The firewall installed here joins the console. Returns the key fingerprint it printed, or null
 * with the reason said.
 */
export async function adoptFirewall(sys: Sys, io: Say, origin: string, code: string): Promise<string | null> {
  const record = loadFirewall(sys);
  if (!record) {
    io.err("No firewall installed here to adopt.");
    return null;
  }
  // Joined this console already (an earlier run that stopped after it): not again, the rest goes on.
  const was = await readKeysFile(sys, record, "adopted.json");
  let joined: { console_url?: string } | null = null;
  if (was) {
    try {
      joined = JSON.parse(was) as { console_url?: string };
    } catch {
      io.err("The firewall's keys/adopted.json is not JSON: it is damaged. Remove it on the firewall, then run this again.");
      return null;
    }
  }
  let fingerprint: string | null;
  if (joined?.console_url === origin) {
    io.out(`This firewall joined ${origin} already`);
    fingerprint = keyFingerprint((await readKeysFile(sys, record, "vm_public_key.pem")) ?? "");
  } else {
    io.out(`Joining the console at ${origin}`);
    const r = await sys.run(adoptArgv(record.kind, origin, record), { input: `${code}\n`, timeoutMs: 120_000 });
    if (r.code !== 0) {
      io.err((r.stderr || r.stdout).trim().split("\n").pop() ?? `mitm-agent adopt: exit ${r.code}`);
      return null;
    }
    for (const l of r.stdout.trim().split("\n")) if (l.trim()) io.out(`  ${l}`);
    fingerprint = /key: ([0-9a-f ]{39})/.exec(r.stdout)?.[1] ?? null;
  }
  const restarted = await sys.run(restartArgv(record.kind, record), { timeoutMs: 300_000 });
  if (restarted.code !== 0) {
    io.err(`The firewall did not restart with the console's settings: ${(restarted.stderr || restarted.stdout).trim()}`);
    return null;
  }
  if (sys.euid === 0) {
    const state = await firewallStateDir(sys, record.kind);
    if (state) await installUpdater(sys, io, record.kind === "docker" ? "firewall-docker" : "firewall-host", state);
  } else {
    io.out("  No update unit (it needs root): updates from the console are refused until you run install again with sudo.");
  }
  return fingerprint;
}

/** A file of the firewall's `KEYS_DIR`, read as its user (in its container, or install.sh's folder). */
async function readKeysFile(sys: Sys, record: { kind: "docker" | "host"; project?: string; dir?: string }, name: string): Promise<string | null> {
  const argv = record.kind === "docker"
    ? composeIn(record.project!, record.dir!)("exec", "-T", "-u", "controlclaw", "firewall", "cat", `/opt/controlclaw/keys/${name}`)
    : ["cat", join(HOST_ROOT, "keys", name)];
  const r = await sys.run(argv);
  return r.code === 0 && r.stdout.trim() ? r.stdout : null;
}

/** As `mitm-agent adopt` prints it: sha256 of the key's SPKI DER, its first 16 bytes by four. */
export function keyFingerprint(pem: string): string | null {
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
  if (!b64) return null;
  const hex = createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex").slice(0, 32);
  return hex.match(/.{4}/g)!.join(" ");
}

/** The firewall's state folder on this machine: its volume's, or install.sh's. */
async function firewallStateDir(sys: Sys, kind: "docker" | "host"): Promise<string | null> {
  if (kind === "host") return join(HOST_ROOT, "state");
  const r = await sys.run(["docker", "volume", "inspect", "--format", "{{.Mountpoint}}", FIREWALL_VOLUME]);
  const mount = r.stdout.trim();
  return r.code === 0 && mount.startsWith("/") ? join(mount, "state") : null;
}

/** Where `connect` wrote the vm-agent's config: root's, or this user's. */
function agentConfigPath(sys: Sys): string | null {
  const home = sys.env.HOME;
  const candidates = sys.euid === 0 ? ["/etc/controlclaw/agent.json"] : home ? [join(home, ".config/controlclaw/agent.json")] : [];
  return candidates.find((p) => sys.exists(p)) ?? null;
}

/**
 * The vm-agent connected here reports to the console (`console.url` in its config), and the update
 * unit for it. After `connect`, which paired it with the adopted firewall.
 */
/**
 * Where an agent's update requests and answers go: a folder root owns, inside folders root owns, that
 * only the vm-agent's group can write in. The agent's own state folder is not used: its user owns every
 * folder above it, and could point the root unit somewhere else (docs/plans/byoc.md).
 */
export const AGENT_UPDATE_DIR = "/var/lib/controlclaw/agent-update";
/** The vm-agent release connect installed, root's: an update never goes back from it. */
export const AGENT_VERSION_MARK = "/etc/controlclaw/vm-agent.version";

export async function adoptAgent(sys: Sys, io: Say, origin: string, o: { vmAgentByHand?: boolean } = {}): Promise<boolean> {
  const path = agentConfigPath(sys);
  const text = path ? sys.read(path) : null;
  if (!path || text === null) {
    io.err("The vm-agent's config is not where connect writes it: it does not report to the console.");
    return false;
  }
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(text) as Record<string, unknown>;
  } catch {
    io.err(`${path} is not JSON: the vm-agent does not report to the console.`);
    return false;
  }
  file.console = { url: origin };
  const state = typeof file.state_dir === "string" ? file.state_dir : null;
  // Updates need root (the unit) and a spool only the vm-agent's group writes in.
  const spool = sys.euid === 0 && state ? await agentUpdateSpool(sys, io, state) : null;
  if (spool) file.update_dir = spool;
  sys.write(path, `${JSON.stringify(file, null, 2)}\n`, { mode: sys.stat(path)?.mode ?? 0o644 });
  if (sys.euid === 0) {
    // What was installed: this CLI's release, unless a vm-agent was given by hand (then not known,
    // and the console's updates are refused until connect runs again with the release's).
    if (o.vmAgentByHand) sys.unlinkFile(AGENT_VERSION_MARK);
    else sys.write(AGENT_VERSION_MARK, `${cliVersion()}\n`, { mode: 0o644 });
  }
  const ctl = sys.euid === 0 ? ["systemctl"] : ["systemctl", "--user"];
  const r = await sys.run([...ctl, "restart", "controlclaw-agent.service"]);
  if (r.code !== 0) io.err(`The vm-agent did not restart: ${r.stderr.trim()}`);
  io.out(`  The agent reports to ${origin}.`);
  if (spool) await installUpdater(sys, io, "agent", spool);
  return r.code === 0;
}

/** Makes `AGENT_UPDATE_DIR`: root's, group the vm-agent's (its state folder's group), 0770. */
async function agentUpdateSpool(sys: Sys, io: Say, state: string): Promise<string | null> {
  const gid = sys.stat(state)?.gid;
  if (gid === undefined) return null;
  const parent = await sys.run(["install", "-d", "-o", "root", "-g", "root", "-m", "0755", "/var/lib/controlclaw"]);
  const dir = await sys.run(["install", "-d", "-o", "root", "-g", String(gid), "-m", "0770", AGENT_UPDATE_DIR]);
  if (parent.code !== 0 || dir.code !== 0) {
    io.err(`  No update unit: ${(parent.stderr || dir.stderr).trim()}`);
    return null;
  }
  return AGENT_UPDATE_DIR;
}

export type UpdateKind ="firewall-docker" | "firewall-host" | "agent";
const KINDS: UpdateKind[] = ["firewall-docker", "firewall-host", "agent"];
/** Where the unit keeps the CLI it runs: the one that installed it, copied. */
export const UPDATER_CLI = "/usr/local/lib/controlclaw/controlclaw.mjs";

export function updaterUnits(kind: UpdateKind, state: string, node: string, releaseUrl?: string): { path: string; service: string } {
  const name = `controlclaw-update-${kind}`;
  // Where the release files come from, when the installer was told (a mirror, a test release); the
  // key they are checked with never changes. A plain URL only: it lands on a unit's line.
  const url = releaseUrl && /^https?:\/\/[A-Za-z0-9.:\-[\]/{}_~]+$/.test(releaseUrl) ? releaseUrl : null;
  return {
    path: [
      "# Written by controlclaw: updates when the console asks (docs/plans/byoc.md).",
      "[Unit]",
      `Description=ControlClaw update request (${kind})`,
      "",
      "[Path]",
      `PathChanged=${join(state, "update-request.json")}`,
      `Unit=${name}.service`,
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ].join("\n"),
    service: [
      "# Written by controlclaw: one update, to a release checked against the release key (the",
      "# firewall's image: its id against the ids the release signs).",
      "[Unit]",
      `Description=ControlClaw update (${kind})`,
      "",
      "[Service]",
      "Type=oneshot",
      ...(url ? [`Environment=CONTROLCLAW_RELEASE_URL=${url}`] : []),
      `ExecStart=${node} ${UPDATER_CLI} update --from-request ${state} --kind ${kind}`,
      "TimeoutStartSec=1800",
      "",
    ].join("\n"),
  };
}

/** The path unit and its service, and `updater.json`, which tells the firewall or agent it is there. */
export async function installUpdater(sys: Sys, io: Say, kind: UpdateKind, state: string): Promise<boolean> {
  const self = process.argv[1];
  if (!self) return false;
  const cp = await sys.run(["install", "-D", "-m", "0755", sys.realpath(self), UPDATER_CLI]);
  if (cp.code !== 0) {
    io.err(`  No update unit: ${cp.stderr.trim()}`);
    return false;
  }
  const units = updaterUnits(kind, state, process.execPath, process.env.CONTROLCLAW_RELEASE_URL);
  const name = `controlclaw-update-${kind}`;
  sys.write(`/etc/systemd/system/${name}.path`, units.path);
  sys.write(`/etc/systemd/system/${name}.service`, units.service);
  // In a folder the firewall's (or agent's) user owns: a link there is replaced, never followed.
  sys.writeNoFollow(join(state, "updater.json"), `${JSON.stringify({ kind, at: new Date().toISOString() })}\n`);
  await sys.run(["systemctl", "daemon-reload"]);
  const on = await sys.run(["systemctl", "enable", "--now", `${name}.path`]);
  if (on.code !== 0) {
    io.err(`  The update unit did not start: ${on.stderr.trim()}`);
    return false;
  }
  io.out(`  Updates from the console: ${name}.path`);
  return true;
}

/**
 * The release a request names. There is no list of releases to find the newest in, and this CLI's
 * own copy may be older than the console's, so a request with none (or `latest`) is refused: the
 * console always names one.
 */
export function requestedVersion(raw: unknown): string | null {
  return typeof raw === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(raw) ? raw : null;
}

/** -1, 0 or 1; null when either is not `major.minor.patch`. */
export function compareVersions(a: string, b: string): number | null {
  const p = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : null);
  const [x, y] = [p(a), p(b)];
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

/** Thrown when the release asked for is the one installed: answered as done, nothing changed. */
class AlreadyThere extends Error {}

/** Refuse going back; say when there is nothing to do. `installed` null: not known, go on. */
function forward(installed: string | null, version: string): void {
  const c = installed === null ? null : compareVersions(version, installed);
  if (c === 0) throw new AlreadyThere(`Already on ${version}.`);
  if (c === -1) throw new Error(`${version} is older than the ${installed} installed: an update never goes back.`);
}

/** `controlclaw update --from-request <state> --kind <kind>`: one update, its answer written. */
export async function updateFromRequest(sys: Sys, io: Say, state: string, kind: string, asset: typeof releaseAsset = releaseAsset): Promise<number> {
  if (!KINDS.includes(kind as UpdateKind)) {
    io.err(`--kind: ${KINDS.join(", ")}`);
    return 2;
  }
  // The folder is the firewall's (or the agent's) user's, and this runs as root: the request is
  // read and the answer written without following a link, and nothing unchecked is echoed.
  const raw = sys.readNoFollow(join(state, "update-request.json"), 4096);
  if (raw === null) {
    io.err("No update request (or not a plain file).");
    return 0;
  }
  let request: { version?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(raw);
    // `null`, a number or a list names no version: answered as such, never thrown.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) request = parsed as { version?: unknown };
  } catch {
    /* not JSON: no version */
  }
  const version = requestedVersion(request.version);
  const answer = (ok: boolean, message: string) => {
    sys.writeNoFollow(join(state, "update-result.json"), `${JSON.stringify({ version: version ?? "invalid", ok, message, at: Math.floor(Date.now() / 1000) })}\n`);
    sys.unlinkFile(join(state, "update-request.json"));
    (ok ? io.out : io.err)(message);
    return ok ? 0 : 1;
  };
  if (!version) return answer(false, "The request names no release version as major.minor.patch (latest is not taken: update from the console, which names the release).");
  try {
    if (kind === "firewall-docker") return answer(true, await updateFirewallDocker(sys, version, asset));
    if (kind === "firewall-host") return answer(true, await updateFirewallHost(sys, version));
    return answer(true, await updateAgent(sys, version));
  } catch (e) {
    if (e instanceof AlreadyThere) return answer(true, e.message);
    // The details stay in this unit's journal; the console gets a sentence.
    io.err(`update to ${version}: ${(e as Error).message}`);
    return answer(false, `The update to ${version} failed. Its log on the machine says why: journalctl -u controlclaw-update-${kind}.`);
  }
}

async function updateFirewallDocker(sys: Sys, version: string, asset: typeof releaseAsset): Promise<string> {
  const record = loadFirewall(sys);
  if (record?.kind !== "docker") throw new Error("No firewall container installed here.");
  const image = releaseImage(version);
  if (!image) throw new Error(`${version} is not a release.`);
  forward(record.image.split(":").pop() ?? null, version);
  // The image's ids, signed with the release: the image is taken only when its id is one of them.
  const ids = await asset(`controlclaw-firewall-${version}.ids`, { version });
  if (!ids) throw new Error("This build of controlclaw has no signed release to check the image against.");
  const present = await sys.run(["docker", "image", "inspect", "--format", "{{.Id}}", image]);
  if (present.code !== 0) {
    const pull = await sys.run(["docker", "pull", image], { timeoutMs: 900_000 });
    if (pull.code !== 0) throw new Error(`docker pull ${image}: ${pull.stderr.trim()}`);
  }
  const id = (await sys.run(["docker", "image", "inspect", "--format", "{{.Id}}", image])).stdout.trim();
  if (!imageIdSigned(ids.toString(), id, process.arch)) {
    throw new Error(`${image} is ${id || "not there"}, which the release does not sign: not run.`);
  }
  const file = join(record.dir!, "compose.yaml");
  const compose = sys.read(file);
  if (compose === null) throw new Error(`${file} is gone.`);
  sys.write(file, compose.replace(/^(    image: ).*$/m, `$1"${image}"`));
  // The record too: connect and up write compose.yaml again from it.
  sys.write(firewallRecordPath(sys), `${JSON.stringify({ ...record, image }, null, 2)}\n`, { mode: sys.stat(firewallRecordPath(sys))?.mode ?? 0o644 });
  const up = await sys.run(composeIn(record.project!, record.dir!)("up", "-d", "firewall"), { timeoutMs: 300_000 });
  if (up.code !== 0) throw new Error(`docker compose up: ${up.stderr.trim()}`);
  return `The firewall runs ${image}.`;
}

/** Whether `id` is the signed id of this architecture's image, or of the release's index. */
export function imageIdSigned(ids: string, id: string, arch: string): boolean {
  const platform = `linux/${{ x64: "amd64", arm64: "arm64" }[arch] ?? arch}`;
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) return false;
  return ids.split("\n").some((l) => {
    const [what, digest] = l.trim().split(/\s+/);
    return (what === platform || what === "index") && digest === id;
  });
}

async function updateFirewallHost(sys: Sys, version: string): Promise<string> {
  forward(loadFirewall(sys)?.image ?? null, version);
  const asset = `controlclaw-install-${version}.tar.gz`;
  const tarball = await releaseFile(asset, { version });
  if (!tarball) throw new Error("This build of controlclaw has no release to update from.");
  const dir = join(tarball, "..");
  try {
    const x = await sys.run(["tar", "xzf", tarball, "-C", dir]);
    if (x.code !== 0) throw new Error(`could not unpack ${asset}: ${x.stderr.trim()}`);
    // The last install's --listen, --hostname and WireGuard options, kept by install.sh itself.
    const r = await sys.run([join(dir, `controlclaw-install-${version}`, "install.sh"), "--version", version, "--reuse-options", ...installBaseUrlArgs(version)], { timeoutMs: 1_800_000 });
    if (r.code !== 0) throw new Error(`install.sh: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ")}`);
  } finally {
    sys.remove(dir);
  }
  const record = loadFirewall(sys);
  if (record) sys.write(firewallRecordPath(sys), `${JSON.stringify({ ...record, image: version }, null, 2)}\n`, { mode: sys.stat(firewallRecordPath(sys))?.mode ?? 0o644 });
  return `The firewall runs ${version} (install.sh).`;
}

/** The vm-agent of a release, put where connect installed it, and restarted. */
async function updateAgent(sys: Sys, version: string): Promise<string> {
  // What connect or the last update installed, in a file root owns. Not known (a vm-agent given by
  // hand, or a connect from before this was kept): refused, so a console cannot name an older one.
  const installed = requestedVersion(sys.read(AGENT_VERSION_MARK)?.trim());
  if (!installed) throw new Error("The installed vm-agent's release is not known (it was given by hand, or connected before updates kept it): run controlclaw connect again to update it.");
  forward(installed, version);
  const bin = await releaseVmAgent({ version });
  if (!bin) throw new Error("This build of controlclaw has no release to update from.");
  try {
    const dest = "/usr/local/bin/controlclaw-vm-agent";
    const cp = await sys.run(["install", "-m", "0755", bin, dest]);
    if (cp.code !== 0) throw new Error(`could not install the vm-agent: ${cp.stderr.trim()}`);
    const r = await sys.run(["systemctl", "restart", "controlclaw-agent.service"]);
    if (r.code !== 0) throw new Error(`could not restart the vm-agent: ${r.stderr.trim()}`);
  } finally {
    sys.remove(join(bin, ".."));
  }
  sys.write(AGENT_VERSION_MARK, `${version}\n`, { mode: 0o644 });
  return `The vm-agent runs ${version}. OpenClaw is updated the way it was installed (openclaw update, or a new image).`;
}
