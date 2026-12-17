import "server-only";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CA_NAME, type CaKind, type Pem, fingerprint, leafDue, makeCa, signLeaf } from "./console-ca";
import {
  PRIVATE_CALLBACK_URL,
  PRIVATE_CONSOLE_NAME,
  RELAY_CONFIG_DIR,
  RELAY_CONFIG_FILE,
  RELAY_LOADED_FILE,
  browserOrigin,
  consoleUpstream,
  privateAddHost,
  privateBoxVars,
  privateCallbackEnabled,
  relayAddressOn,
  relayConfig,
  relayNames,
  relayRunArgs,
} from "./console-private";
import { LABEL, MANAGED_BY, shortId } from "./docker-box";
import { tarOneFile } from "./docker-tar";
import { FRONT_PROXY_IMAGE } from "./front-proxy";
import { DockerHostError, type DockerTarget, type RunResult } from "./docker-target.server";

/**
 * The console's side of a console with nothing public (`console-private.ts`): its CAs and the
 * relay's certificate in the data volume, the relay container on This machine, and what a box is
 * given. Only a console in its container with no public address gets here
 * (`privateCallbackEnabled`), and only for a box on This machine.
 */

/** The console's data folder (the volume): `CC_DATA_DIR`, `/data` in the image. */
function dataDir(): string {
  return process.env.CC_DATA_DIR?.trim() || "/data";
}

/** `/data/ca`: the CAs' keys never leave it. Owner-only, as every file in it. */
export function caDir(): string {
  return join(dataDir(), "ca");
}

async function readPem(base: string): Promise<Pem | null> {
  try {
    const [certPem, keyPem] = await Promise.all([readFile(`${base}.pem`, "utf8"), readFile(`${base}.key`, "utf8")]);
    return certPem.includes("BEGIN CERTIFICATE") && keyPem.includes("PRIVATE KEY") ? { certPem, keyPem } : null;
  } catch {
    return null;
  }
}

/** Written beside, then moved in place: a crash leaves the old pair or the new, never half. Key first. */
async function writePem(base: string, p: Pem): Promise<void> {
  await mkdir(caDir(), { recursive: true, mode: 0o700 });
  await chmod(caDir(), 0o700);
  for (const [ext, body] of [["key", p.keyPem], ["pem", p.certPem]] as const) {
    await writeFile(`${base}.${ext}.tmp`, body, { mode: 0o600 });
    await rename(`${base}.${ext}.tmp`, `${base}.${ext}`);
  }
}

// One maker at a time in this process: two creates at once must not make two CAs.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = queue.catch(() => {}).then(fn);
  queue = next;
  return next;
}

/** The console's CA of this kind, made on first use and kept in `/data/ca` for good. */
export function consoleCa(kind: CaKind): Promise<Pem> {
  return serial(async () => {
    const base = join(caDir(), `${kind}-ca`);
    const have = await readPem(base);
    if (have) return have;
    const made = await makeCa(kind);
    await writePem(base, made);
    console.info(`[console-ca] made the ${kind} CA (constrained to ${CA_NAME[kind]}) in ${caDir()}`, { fingerprint: await fingerprint(made.certPem) });
    return made;
  });
}

/** The relay's certificate, renewed within 90 days of its end (same CA: no box changes). */
async function relayLeaf(): Promise<Pem> {
  const ca = await consoleCa("callback");
  return serial(async () => {
    const base = join(caDir(), "relay");
    const have = await readPem(base);
    if (have && !leafDue(have.certPem)) return have;
    const leaf = await signLeaf("callback", ca, [PRIVATE_CONSOLE_NAME]);
    await writePem(base, leaf);
    console.info("[console-relay] signed the relay's certificate");
    return leaf;
  });
}

// ---------------------------------------------------------------------------------------------
// The relay

const own = (install: string) => ({ [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: install, [LABEL.role]: "consolerelay" });
const isOurs = (l: Record<string, string> | undefined, install: string) => !!l && Object.entries(own(install)).every(([k, v]) => l[k] === v);

function fail(what: string, r: RunResult): never {
  console.warn(`[console-relay] ${what} failed`, { code: r.code, stderr: r.stderr.slice(0, 500) });
  throw new DockerHostError(`The console could not ${what} on this machine's Docker. The console's log has the details.`);
}

type RelayInfo = { labels: Record<string, string>; running: boolean; networks: Record<string, string> };

async function inspectRelay(t: DockerTarget, name: string): Promise<RelayInfo | null> {
  const r = await t.run(["container", "inspect", "--format", "{{json .Config.Labels}}\t{{.State.Running}}\t{{json .NetworkSettings.Networks}}", "--", name]);
  if (r.code !== 0) {
    if (/no such/i.test(r.stderr)) return null;
    fail("look at the console relay", r);
  }
  const [labels, running, nets] = r.stdout.trim().split("\t");
  const networks: Record<string, string> = {};
  for (const [n, e] of Object.entries((JSON.parse(nets || "{}") ?? {}) as Record<string, { IPAddress?: string }>)) networks[n] = e?.IPAddress ?? "";
  return { labels: JSON.parse(labels || "{}") ?? {}, running: running === "true", networks };
}

/**
 * The relay on This machine, on the console's network and on `outside` at its fixed address, with
 * its config and a current certificate loaded. Made when missing, replaced when made with other
 * settings, reloaded when its certificate was renewed. Returns its address on `outside`.
 */
export async function ensureConsoleRelay(t: DockerTarget, install: string, outside: { name: string; subnet: string }): Promise<string> {
  const consoleNetwork = process.env.CC_CONSOLE_NETWORK?.trim();
  if (!consoleNetwork) throw new DockerHostError("The console does not know its own network (CC_CONSOLE_NETWORK). Start it with controlclaw console up.");
  const names = relayNames(shortId(install));
  const args = relayRunArgs({ consoleNetwork, volume: names.volume, image: FRONT_PROXY_IMAGE });
  const spec = createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16);

  let info = await inspectRelay(t, names.container);
  if (info && !isOurs(info.labels, install)) {
    throw new DockerHostError(`A container named ${names.container} is on this machine's Docker, and this console did not make it. Remove it there, then try again.`);
  }
  if (info && info.labels[LABEL.spec] !== spec) {
    console.info("[console-relay] replacing the relay made with other settings");
    const rm = await t.run(["rm", "-f", "--", names.container]);
    if (rm.code !== 0) fail("replace the console relay", rm);
    info = null;
  }
  if (!info) {
    const labelArgs = Object.entries({ ...own(install), [LABEL.spec]: spec }).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
    const vol = await t.run(["volume", "create", ...Object.entries(own(install)).flatMap(([k, v]) => ["--label", `${k}=${v}`]), names.volume]);
    if (vol.code !== 0) fail("make the console relay's volume", vol);
    const made = await t.run(["create", "--name", names.container, ...labelArgs, ...args], { timeoutMs: 5 * 60_000 });
    if (made.code !== 0) fail("make the console relay", made);
    info = await inspectRelay(t, names.container);
    if (!info) throw new DockerHostError("The console relay was made but cannot be found on this machine's Docker.");
  }

  const leaf = await relayLeaf();
  const cfg = relayConfig({ upstream: consoleUpstream(), certFingerprint: await fingerprint(leaf.certPem) });
  await loadRelay(t, names.container, cfg, `${leaf.certPem.trim()}\n${leaf.keyPem.trim()}\n`, info.running);

  const ip = relayAddressOn(outside.subnet);
  if (!(outside.name in info.networks)) {
    const r = await t.run(["network", "connect", "--ip", ip, "--", outside.name, names.container]);
    if (r.code !== 0) fail(`join the console relay to ${outside.name}`, r);
  }
  return ip;
}

/** The config and certificate in, checked by HAProxy, then started or reloaded (as the front proxy's `loadConfig`). */
async function loadRelay(t: DockerTarget, container: string, cfg: string, pem: string, running: boolean): Promise<void> {
  if (running) {
    const loaded = await t.run(["exec", container, "cat", RELAY_LOADED_FILE]);
    if (loaded.code === 0 && loaded.stdout === cfg) return;
  }
  // The key is the haproxy user's alone (uid 99, `tarOneFile`).
  const pemCp = await t.run(["cp", "-", `${container}:${RELAY_CONFIG_DIR}`], { stdin: tarOneFile("relay.pem", pem, 0, 0o600) });
  if (pemCp.code !== 0) fail("write the console relay's certificate", pemCp);
  if (!running) {
    const cp = await t.run(["cp", "-", `${container}:${RELAY_CONFIG_DIR}`], { stdin: tarOneFile("haproxy.cfg", cfg) });
    if (cp.code !== 0) fail("write the console relay's config", cp);
    const start = await t.run(["start", "--", container]);
    if (start.code !== 0) fail("start the console relay", start);
    const mark = await t.run(["exec", container, "cp", "-f", RELAY_CONFIG_FILE, RELAY_LOADED_FILE]);
    if (mark.code !== 0) fail("note the console relay's config", mark);
    return;
  }
  const cp = await t.run(["cp", "-", `${container}:${RELAY_CONFIG_DIR}`], { stdin: tarOneFile("next.cfg", cfg) });
  if (cp.code !== 0) fail("write the console relay's config", cp);
  const next = `${RELAY_CONFIG_DIR}/next.cfg`;
  const check = await t.run(["exec", container, "haproxy", "-c", "-q", "-f", next]);
  if (check.code !== 0) fail("check the console relay's config", check);
  const mv = await t.run(["exec", container, "mv", "-f", next, RELAY_CONFIG_FILE]);
  if (mv.code !== 0) fail("put the console relay's config in place", mv);
  const reload = await t.run(["kill", "--signal", "USR2", container]);
  if (reload.code !== 0) fail("reload the console relay", reload);
  const mark = await t.run(["exec", container, "cp", "-f", RELAY_CONFIG_FILE, RELAY_LOADED_FILE]);
  if (mark.code !== 0) fail("note the console relay's config", mark);
}

/**
 * At the console's start: its relay, if it has one, back on the console's network and running.
 * `controlclaw console down` takes it off that network (Compose removes the network), and the
 * boxes' calls reach the console again once this is done.
 */
export async function reattachConsoleRelay(t: DockerTarget, install: string): Promise<"none" | "ok"> {
  const consoleNetwork = process.env.CC_CONSOLE_NETWORK?.trim();
  if (!consoleNetwork) return "none";
  const name = relayNames(shortId(install)).container;
  const info = await inspectRelay(t, name);
  if (!info || !isOurs(info.labels, install)) return "none";
  if (!(consoleNetwork in info.networks)) {
    const r = await t.run(["network", "connect", "--", consoleNetwork, name]);
    if (r.code !== 0) fail("put the console relay back on the console's network", r);
  }
  if (!info.running) {
    const r = await t.run(["start", "--", name]);
    if (r.code !== 0) fail("start the console relay", r);
  }
  return "ok";
}

/** Takes the relay off an organization's `outside` before that network is removed (Docker refuses otherwise). */
export async function leaveOutsideNetwork(t: DockerTarget, install: string, outsideNetwork: string): Promise<void> {
  const names = relayNames(shortId(install));
  const info = await inspectRelay(t, names.container).catch(() => null);
  if (!info || !isOurs(info.labels, install) || !(outsideNetwork in info.networks)) return;
  const r = await t.run(["network", "disconnect", "--force", "--", outsideNetwork, names.container]);
  if (r.code !== 0) console.warn("[console-relay] could not leave a network being removed", { network: outsideNetwork, stderr: r.stderr.slice(0, 300) });
}

// ---------------------------------------------------------------------------------------------
// What a box gets

export type BoxCallback = {
  /** The console origin the box calls back. */
  appUrl: string;
  /** Extra Ansible vars (the CA, the relay's address, the browser's origin). */
  vars: Record<string, string>;
  /** `--add-host` pairs for `createArgs`. */
  addHosts: string[];
  /** The callback CA, also written for the first boot's progress reports (before the role runs). */
  caPem: string;
};

/**
 * The callback a new box on this host gets: the private one for This machine when the console has
 * no public address (the relay made or brought up to date first), else null and the caller uses
 * `consoleCallbackUrl()` as before.
 */
export async function privateCallbackFor(
  t: DockerTarget,
  host: { kind: string },
  install: string,
  outside: { name: string; subnet: string },
  o: { force?: boolean } = {},
): Promise<BoxCallback | null> {
  // `force`: the organization's firewall calls back privately, so its agents must too (the console
  // may have been given a public address since; the relay still serves them).
  if (host.kind !== "local" || !(o.force || privateCallbackEnabled())) return null;
  if (o.force && !process.env.CC_CONSOLE_NETWORK?.trim()) {
    throw new DockerHostError("This organization's firewall calls the console back on its private name, which works only for a console started with controlclaw console up.");
  }
  const origin = browserOrigin();
  if (!origin) throw new DockerHostError("BETTER_AUTH_URL is not the console's address. Start the console with controlclaw console up.");
  const relayIp = await ensureConsoleRelay(t, install, outside);
  const ca = await consoleCa("callback");
  const pages = await consoleCa("pages");
  return {
    appUrl: PRIVATE_CALLBACK_URL,
    vars: privateBoxVars({ caPem: ca.certPem, pagesCaPem: pages.certPem, relayIp, browserOrigin: origin }),
    addHosts: [privateAddHost(relayIp)],
    caPem: ca.certPem,
  };
}
