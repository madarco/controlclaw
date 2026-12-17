import "server-only";
import { createHash } from "node:crypto";
import { consoleUpstream } from "./console-private";
import {
  TAILSCALE_IMAGE,
  TS_SERVE_FILE,
  TS_SOCKET,
  TS_STATE_DIR,
  type TailnetStatus,
  parseTailnetStatus,
  serveConfig,
  tailnetNames,
  tailnetRunArgs,
} from "./console-tailnet";
import { LABEL, MANAGED_BY, shortId } from "./docker-box";
import { tarOneFile } from "./docker-tar";
import { DockerHostError, type DockerTarget, type RunResult } from "./docker-target.server";

/**
 * The console's Tailscale container on This machine (`console-tailnet.ts`). Made like the console
 * relay: labelled as this install's, replaced when made with other settings, on the console's
 * network only. Its first start has no key: the key goes in afterwards over `docker exec` stdin
 * (`tailscale login --auth-key=file:/dev/stdin`), so it is never in the container's config, and a
 * node that is already logged in is never logged in again.
 */

const own = (install: string) => ({ [LABEL.managedBy]: MANAGED_BY, [LABEL.install]: install, [LABEL.role]: "consoletailnet" });
const isOurs = (l: Record<string, string> | undefined, install: string) => !!l && Object.entries(own(install)).every(([k, v]) => l[k] === v);

function fail(what: string, r: RunResult): never {
  // Never the output of `tailscale login`: an error there can repeat what it was given.
  console.warn(`[console-tailnet] ${what} failed`, { code: r.code });
  throw new DockerHostError(`The console could not ${what} on this machine's Docker. The console's log has the details.`);
}

type Info = { labels: Record<string, string>; running: boolean; networks: string[] };

async function inspect(t: DockerTarget, name: string): Promise<Info | null> {
  const r = await t.run(["container", "inspect", "--format", "{{json .Config.Labels}}\t{{.State.Running}}\t{{json .NetworkSettings.Networks}}", "--", name]);
  if (r.code !== 0) {
    if (/no such/i.test(r.stderr)) return null;
    fail("look at the console's Tailscale container", r);
  }
  const [labels, running, nets] = r.stdout.trim().split("\t");
  return { labels: JSON.parse(labels || "{}") ?? {}, running: running === "true", networks: Object.keys(JSON.parse(nets || "{}") ?? {}) };
}

function consoleNetwork(): string {
  const n = process.env.CC_CONSOLE_NETWORK?.trim();
  if (!n) throw new DockerHostError("The console does not know its own network (CC_CONSOLE_NETWORK). Start it with controlclaw console up.");
  return n;
}

const ts = (container: string, ...args: string[]) => ["exec", container, "tailscale", "--socket", TS_SOCKET, ...args];

/** The node's status; null while tailscaled is not answering yet. */
export async function readConsoleTailnet(t: DockerTarget, install: string): Promise<(TailnetStatus & { container: "running" }) | { container: "missing" | "stopped" } | null> {
  const name = tailnetNames(shortId(install)).container;
  const info = await inspect(t, name);
  if (!info || !isOurs(info.labels, install)) return { container: "missing" };
  if (!info.running) return { container: "stopped" };
  const r = await t.run(ts(name, "status", "--json"), { timeoutMs: 15_000 });
  const s = r.code === 0 || r.stdout.trim().startsWith("{") ? parseTailnetStatus(r.stdout) : null;
  return s ? { ...s, container: "running" } : null;
}

/**
 * The container, made or brought up to date, running, with its Serve config; then logged in with a
 * key from `key()` when it is not on the tailnet yet. Returns its status after that.
 */
export async function ensureConsoleTailnet(
  t: DockerTarget,
  install: string,
  o: { hostname: string; key: () => Promise<string>; sleep?: (ms: number) => Promise<void> },
): Promise<TailnetStatus> {
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const names = tailnetNames(shortId(install));
  const args = tailnetRunArgs({ consoleNetwork: consoleNetwork(), volume: names.volume, image: TAILSCALE_IMAGE, hostname: o.hostname });
  const spec = createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 16);

  let info = await inspect(t, names.container);
  if (info && !isOurs(info.labels, install)) {
    throw new DockerHostError(`A container named ${names.container} is on this machine's Docker, and this console did not make it. Remove it there, then try again.`);
  }
  if (info && info.labels[LABEL.spec] !== spec) {
    // The volume stays: the node keeps its identity and does not log in again.
    console.info("[console-tailnet] replacing the Tailscale container made with other settings");
    const rm = await t.run(["rm", "-f", "--", names.container]);
    if (rm.code !== 0) fail("replace the console's Tailscale container", rm);
    info = null;
  }
  if (!info) {
    const labels = Object.entries(own(install)).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
    const vol = await t.run(["volume", "create", ...labels, names.volume]);
    if (vol.code !== 0) fail("make the Tailscale container's volume", vol);
    const made = await t.run(["create", "--name", names.container, ...labels, "--label", `${LABEL.spec}=${spec}`, ...args], { timeoutMs: 5 * 60_000 });
    if (made.code !== 0) fail("make the console's Tailscale container", made);
    info = { labels: {}, running: false, networks: [] };
  }
  // The Serve config into the state volume (also on a running one: containerboot watches the file).
  // 0644: the tar's owner is uid 99 (`tarOneFile`), and root in this container has no capability to
  // read another user's 0600 file. The config holds no secret.
  const cp = await t.run(["cp", "-", `${names.container}:${TS_STATE_DIR}`], { stdin: tarOneFile("serve.json", serveConfig(consoleUpstream()), 0, 0o644) });
  if (cp.code !== 0) fail("write the Tailscale container's Serve config", cp);
  if (!info.running) {
    const start = await t.run(["start", "--", names.container]);
    if (start.code !== 0) fail("start the console's Tailscale container", start);
  }

  let status: TailnetStatus | null = null;
  for (let i = 0; i < 20 && !status; i++) {
    const s = await readConsoleTailnet(t, install);
    if (s && s.container === "running") status = s;
    else await sleep(1000);
  }
  if (!status) throw new DockerHostError("The console's Tailscale container did not answer within 20 seconds. The console's log has the details.");
  if (status.backendState === "Running") {
    // Connected again with another name: the node keeps its identity and takes the new name.
    if (status.dnsName && status.dnsName.split(".")[0] !== o.hostname) {
      const set = await t.run(ts(names.container, "set", `--hostname=${o.hostname}`), { timeoutMs: 30_000 });
      if (set.code !== 0) fail("rename the console on your tailnet", set);
      for (let i = 0; i < 15; i++) {
        const s = await readConsoleTailnet(t, install);
        if (s && s.container === "running" && s.dnsName?.split(".")[0] === o.hostname) return s;
        await sleep(1000);
      }
    }
    return status;
  }

  const key = await o.key();
  const login = await t.run(
    ["exec", "-i", names.container, "tailscale", "--socket", TS_SOCKET, "login", `--hostname=${o.hostname}`, "--accept-dns=false", "--auth-key=file:/dev/stdin", "--timeout=60s"],
    { stdin: `${key}\n`, timeoutMs: 90_000 },
  );
  if (login.code !== 0) {
    const why = /invalid key|does not exist|expired/i.test(login.stderr)
      ? "Tailscale refused the key. Check that the OAuth client can write auth keys with the tag, or that the auth key is reusable and not expired."
      : /tag/i.test(login.stderr)
        ? "Tailscale refused the tag. The OAuth client needs the tag tag:controlclaw, which owns tag:controlclaw-console in your tailnet's policy."
        : "The console could not log in to your tailnet. The console's log has the details.";
    console.warn("[console-tailnet] login failed", { code: login.code });
    throw new DockerHostError(why);
  }
  for (let i = 0; i < 30; i++) {
    const s = await readConsoleTailnet(t, install);
    if (s && s.container === "running" && s.backendState === "Running" && s.dnsName) return s;
    await sleep(1000);
  }
  throw new DockerHostError("The console logged in to your tailnet but has no name there yet. Check the machine in your Tailscale admin console.");
}

/** At the console's start: the container back on the console's network and running. */
export async function reattachConsoleTailnet(t: DockerTarget, install: string): Promise<"none" | "ok"> {
  const network = process.env.CC_CONSOLE_NETWORK?.trim();
  if (!network) return "none";
  const name = tailnetNames(shortId(install)).container;
  const info = await inspect(t, name);
  if (!info || !isOurs(info.labels, install)) return "none";
  if (!info.networks.includes(network)) {
    const r = await t.run(["network", "connect", "--", network, name]);
    if (r.code !== 0) fail("put the Tailscale container back on the console's network", r);
  }
  if (!info.running) {
    const r = await t.run(["start", "--", name]);
    if (r.code !== 0) fail("start the console's Tailscale container", r);
  }
  return "ok";
}

/**
 * The console off the tailnet: logged out (Tailscale removes the node), then the container and its
 * volume removed. A logout that fails (no network) still removes both: the node then stays in the
 * owner's list until they remove it there.
 */
export async function removeConsoleTailnet(t: DockerTarget, install: string): Promise<{ loggedOut: boolean }> {
  const names = tailnetNames(shortId(install));
  const info = await inspect(t, names.container);
  let loggedOut = false;
  if (info && isOurs(info.labels, install)) {
    if (info.running) loggedOut = (await t.run(ts(names.container, "logout"), { timeoutMs: 30_000 })).code === 0;
    const rm = await t.run(["rm", "-f", "--", names.container]);
    if (rm.code !== 0) fail("remove the console's Tailscale container", rm);
  }
  const vol = await t.run(["volume", "inspect", "--format", "{{json .Labels}}", "--", names.volume]);
  if (vol.code === 0 && isOurs(JSON.parse(vol.stdout.trim() || "{}") ?? {}, install)) {
    const rmv = await t.run(["volume", "rm", "--", names.volume]);
    if (rmv.code !== 0) fail("remove the Tailscale container's volume", rmv);
  }
  return { loggedOut };
}
