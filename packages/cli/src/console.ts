import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { Io } from "./commands.js";
import { composeIn, containerHealthy, dockerProblem, ensureImage, rootlessDocker } from "./fwcontainer.js";
import { stateDir } from "./state.js";
import { consoleTrustCa, consoleTrustedAlready, trustLeftLines } from "./console-trust.js";
import { createInterface } from "node:readline";
import type { Sys } from "./sys.js";

declare const __CC_CLI_VERSION__: string;
const VERSION = typeof __CC_CLI_VERSION__ === "string" ? __CC_CLI_VERSION__ : "0.0.0-dev";

/**
 * `controlclaw console up | down | status | logs`: the self-hosted ControlClaw console in a container
 * on this machine's Docker (docs/standalone/quickstart-console.md). The console then creates the
 * firewall and the agents as containers next to it, on the same Docker, through the socket it is
 * given. Linux and macOS (Docker Desktop): nothing here runs as root or writes outside the CLI's own
 * folder; the console's data is in a Docker volume.
 */
export const CONSOLE_IMAGE = "ghcr.io/madarco/controlclaw-console";
export const CONSOLE_PROJECT = "controlclaw-console";
/** The console's data (its database, its secrets): a named volume, so `down` keeps it. */
export const CONSOLE_VOLUME = "controlclaw-console-data";
/**
 * The quick tunnel's program, pinned by digest (the multi-platform index of 2026.11.0): it sees every
 * request to the console in clear, so a tag that could be moved is not enough.
 */
export const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.11.0@sha256:b94b96edf2c9c4360f8879c8580cfaa99077f19c849ec595ca2f711b27d4f344";
const DEFAULT_PORT = 3000;
/** The label the console puts on every container it creates, with its install id (docker-box.ts). */
const INSTALL_LABEL = "bot.controlclaw.install";
/**
 * The console's Compose network, named so the console can put its relay on it: boxes on this
 * machine call the console back through that relay when it has no public address.
 */
export const CONSOLE_NETWORK = "controlclaw-console";
/** The console's name on its private callback (boxes on this machine, nothing public). */
export const PRIVATE_CALLBACK = "https://console.controlclaw.internal";

/** The image of this CLI's release; null in a dev build, which has none. */
export function consoleImage(version: string = VERSION): string | null {
  return /^\d+\.\d+\.\d+$/.test(version) ? `${CONSOLE_IMAGE}:${version}` : null;
}

export interface ConsoleRecord {
  version: 1;
  at: string;
  image: string;
  /** The image was named with --image: kept until another --image. Otherwise each CLI starts its own release's. */
  imagePinned?: boolean;
  port: number;
  /** The address the port is published on: 127.0.0.1 unless --listen. */
  listen: string;
  /** The address boxes call back (VM_CALLBACK_BASE_URL): the owner's own https name. */
  publicUrl?: string;
  /** A Cloudflare quick tunnel gives the console its public address instead. */
  quickTunnel?: boolean;
  /** The quick tunnel's address when the console was last started with it. */
  tunnelUrl?: string;
  /** ACME_EMAIL: the account the agents' certificates are registered with. A create needs it. */
  acmeEmail?: string;
  /** CC_INSTALL_ID: the label on everything this console creates on Docker. */
  installId: string;
  /** Settings passed through from the shell (PASSED_THROUGH), kept for the next runs. */
  env?: Record<string, string>;
}

export function consoleDir(sys: Sys): string {
  return join(stateDir(sys), "console");
}

function recordPath(sys: Sys): string {
  return join(consoleDir(sys), "console.json");
}

export function loadConsole(sys: Sys): ConsoleRecord | null {
  const raw = sys.read(recordPath(sys));
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as ConsoleRecord;
    return r.version === 1 ? r : null;
  } catch {
    return null;
  }
}

/** The console's address in this machine's browser. */
export function consoleAddress(r: Pick<ConsoleRecord, "listen" | "port">): string {
  const host = r.listen === "127.0.0.1" || r.listen === "0.0.0.0" ? "localhost" : r.listen;
  return `http://${host}:${r.port}`;
}

/** Why a public address boxes call back is not usable; null when it is. Mirrors `consoleCallbackUrl`. */
export function publicUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `--public-url ${raw} is not an address.`;
  }
  if (u.protocol !== "https:") return "--public-url must be https://: boxes call the console back over HTTPS only, with a certificate a public authority signed.";
  if (!/^\/*$/.test(u.pathname) || u.search || u.hash || u.username || u.password) return "--public-url is the console's address alone, such as https://console.example.com, with no path.";
  if (u.port && u.port !== "443") return "--public-url must be on port 443: the firewall passes an agent's calls to the console on 443 only.";
  if (u.hostname === "localhost" || isIPv4(u.hostname) || u.hostname.startsWith("[")) return "--public-url must be a public name with a real certificate, not localhost or an address.";
  return null;
}

/** The Compose file: the console, its volume, the Docker socket, one published port; the quick tunnel when asked. */
export function consoleCompose(r: ConsoleRecord): string {
  const lines = [
    `name: ${CONSOLE_PROJECT}`,
    "services:",
    "  console:",
    `    image: ${r.image}`,
    "    restart: unless-stopped",
    "    ports:",
    `      - "${r.listen}:${r.port}:3000"`,
    // The settings that change between runs (the tunnel's address): read at each start.
    "    env_file:",
    "      - path: console.env",
    "        required: true",
    "    volumes:",
    "      - data:/data",
    // Root on this machine's Docker: the console creates the firewall and the agents with it.
    "      - /var/run/docker.sock:/var/run/docker.sock",
    // Its own network's name, and its name on it: the console relay joins that network.
    "    environment:",
    `      CC_CONSOLE_NETWORK: ${CONSOLE_NETWORK}`,
    "      CC_CONSOLE_SERVICE: console",
    "    labels:",
    "      bot.controlclaw.role: console",
  ];
  if (r.quickTunnel) {
    lines.push(
      "  tunnel:",
      `    image: ${CLOUDFLARED_IMAGE}`,
      "    restart: unless-stopped",
      "    command: [\"tunnel\", \"--no-autoupdate\", \"--url\", \"http://console:3000\"]",
      "    labels:",
      "      bot.controlclaw.role: console-tunnel",
    );
  }
  lines.push("networks:", "  default:", `    name: ${CONSOLE_NETWORK}`, "volumes:", "  data:", `    name: ${CONSOLE_VOLUME}`, "");
  return lines.join("\n");
}

/**
 * The address people open the console at, which its links use (BETTER_AUTH_URL): the owner's public
 * address when there is one (invitations reach people on other machines), else this machine's.
 */
export function consoleUrl(r: ConsoleRecord): string {
  return r.publicUrl ?? consoleAddress(r);
}

/**
 * The console's settings file. The console makes its own secrets into its volume; what is passed
 * through from the shell (SMTP_URL, GITHUB_TOKEN) can hold credentials, so the file is the owner's alone.
 */
export function consoleEnv(r: ConsoleRecord, callback: string | undefined): string {
  const vars: Record<string, string> = {
    BETTER_AUTH_URL: consoleUrl(r),
    CC_INSTALL_ID: r.installId,
    ...(callback ? { VM_CALLBACK_BASE_URL: callback } : {}),
    ...r.env,
    ...(r.acmeEmail ? { ACME_EMAIL: r.acmeEmail } : {}),
  };
  // Single quotes: Compose takes the value as it is, with no `$` interpolation and no ` #` comment.
  return `${Object.entries(vars).map(([k, v]) => `${k}='${v}'`).join("\n")}\n`;
}

/** Why a value cannot go into console.env as it is (a single quote, a line break); null when it can. */
export function envValueProblem(name: string, value: string): string | null {
  if (/['\r\n]/.test(value)) return `${name} has a single quote or a line break, which the console's settings file cannot hold as it is. Change it, or leave it out of this shell.`;
  return null;
}

const EMAIL = /^[^\s@']+@[^\s@']+\.[^\s@']+$/;

/** The newest setup token in the console's log (only the newest works), or null. */
export function consoleSetupToken(log: string): string | null {
  const all = [...log.matchAll(/one-time setup token: ([A-Za-z0-9_-]+)/g)];
  return all.length ? all[all.length - 1]![1]! : null;
}

/** The quick tunnel's address in cloudflared's log, the newest; or null. */
export function tunnelUrlIn(log: string): string | null {
  // Not api.trycloudflare.com, which cloudflared names when it cannot get a tunnel.
  const all = [...log.matchAll(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/g)];
  return all.length ? all[all.length - 1]![0] : null;
}

/** Settings passed through from this shell to the console, when set (docs/features/docker-agents.md). */
/** The settings kept from earlier runs, with what this shell sets now on top; null when none. */
function passedThrough(sys: Sys, kept: Record<string, string> | undefined): Record<string, string> | null {
  const env: Record<string, string> = { ...kept };
  for (const k of PASSED_THROUGH) if (sys.env[k]) env[k] = sys.env[k]!;
  return Object.keys(env).length ? env : null;
}

const PASSED_THROUGH = ["DOCKER_BOX_IMAGE", "DOCKER_AGENTS_ENABLED", "SMTP_URL", "MAIL_FROM", "GITHUB_TOKEN"];

export interface ConsoleUpOpts {
  /** --yes: trust the console's CA at a first private start, with no question. */
  yes?: boolean;
  /** --no-trust-ca: never ask, never trust. */
  noTrustCa?: boolean;
  port?: string;
  listen?: string;
  publicUrl?: string;
  quickTunnel?: boolean;
  image?: string;
  acmeEmail?: string;
}

export interface ConsoleDeps {
  /** Runs a command with the terminal as its output (logs --follow); its exit code. */
  passthrough: (argv: string[]) => Promise<number>;
  /** Waits between polls. */
  sleep: (ms: number) => Promise<void>;
  /** A yes or no from the person at the terminal; null when stdin is not a terminal (nobody to ask). */
  confirm?: (question: string) => Promise<boolean | null>;
  /** `console trust-ca`, and whether it is trusted already (the CLI passes both: console-trust.ts imports this file). */
  trustCa?: { run: (sys: Sys, io: Io) => Promise<number>; already: (sys: Sys) => Promise<boolean> };
}

export const realConsoleDeps: ConsoleDeps = {
  passthrough: (argv) =>
    new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { stdio: "inherit" });
      child.on("error", () => resolve(127));
      child.on("close", (code) => resolve(code ?? 1));
    }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  confirm: (question) =>
    new Promise((resolve) => {
      // No terminal, nobody to ask: console up in a script never waits here.
      if (process.stdin.isTTY !== true) return resolve(null);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let answered = false;
      // Ctrl+D (end of input): no answer, nothing trusted, and console up goes on.
      rl.on("close", () => answered || resolve(null));
      rl.question(question, (answer) => {
        answered = true;
        rl.close();
        resolve(/^\s*(y|yes)?\s*$/i.test(answer));
      });
    }),
  // Arrow functions: console-trust.ts imports this file, so its exports are read when called.
  trustCa: { run: (sys, io) => consoleTrustCa(sys, io), already: (sys) => consoleTrustedAlready(sys) },
};

/** `console up`: start it (or start it again with new settings), wait until it answers, print where it is. */
export async function consoleUp(sys: Sys, io: Io, o: ConsoleUpOpts, deps: ConsoleDeps = realConsoleDeps): Promise<number> {
  if (o.publicUrl && o.quickTunnel) {
    io.err("--public-url or --quick-tunnel, not both.");
    return 2;
  }
  if (o.publicUrl) {
    const why = publicUrlProblem(o.publicUrl);
    if (why) {
      io.err(why);
      return 2;
    }
  }
  if (o.acmeEmail !== undefined && !EMAIL.test(o.acmeEmail)) {
    io.err(`--acme-email ${o.acmeEmail} is not an email address.`);
    return 2;
  }
  if (o.acmeEmail === undefined && sys.env.ACME_EMAIL && !EMAIL.test(sys.env.ACME_EMAIL)) {
    io.err(`ACME_EMAIL in this shell (${sys.env.ACME_EMAIL}) is not an email address.`);
    return 2;
  }
  for (const k of PASSED_THROUGH) {
    const why = sys.env[k] ? envValueProblem(k, sys.env[k]!) : null;
    if (why) {
      io.err(why);
      return 2;
    }
  }
  const port = o.port === undefined ? undefined : Number(o.port);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) {
    io.err(`--port ${o.port} is not a port.`);
    return 2;
  }
  if (o.listen !== undefined && !isIPv4(o.listen)) {
    io.err(`--listen ${o.listen} is not an IPv4 address of this machine.`);
    return 2;
  }
  if (o.listen !== undefined && !o.listen.startsWith("127.")) {
    io.out(`Warning: --listen ${o.listen} publishes the console in plain HTTP${o.listen === "0.0.0.0" ? " on every network this machine is on" : ` on ${o.listen}`}: passwords and sessions cross the network unencrypted, and Docker's published ports pass by the machine's own firewall (UFW). Use it on a network you trust, or put HTTPS in front.`);
  }
  const problem = await dockerProblem(sys, "console up");
  if (problem) {
    io.err(problem);
    return 1;
  }
  if (await rootlessDocker(sys)) {
    io.err("This Docker is rootless: the agents' networks need a Docker that runs as root (Docker Engine as a service, or Docker Desktop).");
    return 1;
  }
  const before = loadConsole(sys);
  // Data on this Docker with no record here: a console started by another user (with or without sudo),
  // or a record removed. A new record would label boxes with a new install id and lose the old ones.
  if (!before && (await sys.run(["docker", "volume", "inspect", CONSOLE_VOLUME])).code === 0) {
    io.err(`A console's data is on this Docker already (volume ${CONSOLE_VOLUME}), but ${sys.euid === 0 ? "root" : "this user"} has no record of it. Run console up as the user who started it${sys.euid === 0 ? " (without sudo)" : " (with sudo, if it was started with sudo)"}.`);
    return 1;
  }
  const image = o.image ?? (before?.imagePinned ? before.image : null) ?? consoleImage() ?? before?.image;
  if (!image) {
    io.err("This is a development build of the CLI, which has no console image of its own: pass --image <image> (scripts/console-image/build.sh --load makes controlclaw-console:dev).");
    return 2;
  }
  // A flag changes a setting; leaving it out keeps the last one. --public-url and --quick-tunnel replace each other.
  const r: ConsoleRecord = {
    version: 1,
    at: before?.at ?? new Date().toISOString(),
    image,
    ...((o.image ?? (before?.imagePinned ? before.image : undefined)) ? { imagePinned: true } : {}),
    port: port ?? before?.port ?? DEFAULT_PORT,
    listen: o.listen ?? before?.listen ?? "127.0.0.1",
    installId: before?.installId ?? `cc-${randomBytes(6).toString("hex")}`,
    ...(passedThrough(sys, before?.env) ? { env: passedThrough(sys, before?.env)! } : {}),
    ...((o.acmeEmail ?? before?.acmeEmail ?? sys.env.ACME_EMAIL) ? { acmeEmail: o.acmeEmail ?? before?.acmeEmail ?? sys.env.ACME_EMAIL } : {}),
    ...(o.publicUrl ? { publicUrl: new URL(o.publicUrl).origin } : o.quickTunnel ? { quickTunnel: true } : before?.publicUrl ? { publicUrl: before.publicUrl } : before?.quickTunnel ? { quickTunnel: true, ...(before.tunnelUrl ? { tunnelUrl: before.tunnelUrl } : {}) } : {}),
  };
  const dir = consoleDir(sys);
  const compose = composeIn(CONSOLE_PROJECT, dir);
  try {
    await ensureImage(sys, io, image);
  } catch (e) {
    io.err((e as Error).message);
    return 1;
  }
  sys.write(join(dir, "compose.yaml"), consoleCompose(r));
  // Written before the tunnel starts: Compose reads every service's env_file, also for the tunnel alone.
  if (!sys.exists(join(dir, "console.env"))) sys.write(join(dir, "console.env"), consoleEnv(r, r.publicUrl), { mode: 0o600 });

  let callback = r.publicUrl;
  if (r.quickTunnel) {
    const t = await sys.run(compose("up", "-d", "--remove-orphans", "tunnel"), { timeoutMs: 300_000 });
    if (t.code !== 0) {
      io.err(`docker compose up tunnel: ${t.stderr.trim().split("\n").pop()}`);
      return 1;
    }
    let url: string | null = null;
    for (let i = 0; i < 30 && !url; i++) {
      url = tunnelUrlIn((await sys.run(compose("logs", "--no-color", "tunnel"), { timeoutMs: 30_000 })).stdout);
      if (!url) await deps.sleep(2000);
    }
    if (!url) {
      io.err(`The quick tunnel gave no address within a minute. Its log: docker compose -p ${CONSOLE_PROJECT} logs tunnel`);
      return 1;
    }
    if (r.tunnelUrl && r.tunnelUrl !== url) {
      io.out(`The quick tunnel's address changed (it was ${r.tunnelUrl}, now ${url}): it changes whenever the tunnel restarts. Agents and the firewall created before keep calling the old one, which no longer leads here: delete them in the console and create them again, or use --public-url with a name of your own.`);
    }
    r.tunnelUrl = url;
    callback = url;
  }
  sys.write(join(dir, "console.env"), consoleEnv(r, callback), { mode: 0o600 });
  // It keeps what was passed through from the shell (SMTP_URL with its password, GITHUB_TOKEN): the owner's alone.
  sys.write(recordPath(sys), `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });

  io.out(`Starting the console (${image})`);
  const up = await sys.run(compose("up", "-d", "--remove-orphans"), { timeoutMs: 300_000 });
  if (up.code !== 0) {
    io.err(`docker compose up: ${up.stderr.trim().split("\n").pop()}`);
    return 1;
  }
  const container = await containerId(sys, compose);
  // The first start migrates an empty database first: about a minute.
  let healthy = false;
  for (let i = 0; i < 90 && !healthy; i++) {
    healthy = container !== null && (await containerHealthy(sys, container));
    if (!healthy) await deps.sleep(2000);
  }
  if (!healthy) {
    io.err(`The console did not answer within 3 minutes. Its log: controlclaw console logs`);
    return 1;
  }
  const address = consoleAddress(r);
  io.out(`The console is up: ${address}${r.publicUrl ? ` (and at ${r.publicUrl}, which its links use)` : ""}`);
  const token = await currentSetupToken(sys, compose, container!);
  if (token) {
    // Only here, in this terminal: anyone with the token can make the first account.
    // With a public address the console's cookies are Secure (https), which some browsers (Safari)
    // drop on http://localhost: the link is the public one then.
    io.out(`First run: open ${r.publicUrl ?? address}/setup#token=${token}`);
    io.out("  The token works once and only until the console restarts.");
  }
  callbackLines(io, r, callback, !before && !callback && !!deps.trustCa && !o.noTrustCa);
  // A first start with nothing public: the agents' pages are at <agent>.localhost, signed by the
  // console's pages CA, which no browser trusts until this machine does.
  if (!before && !callback && deps.trustCa && !o.noTrustCa) {
    if (await deps.trustCa.already(sys)) return 0;
    const yes = o.yes || (await deps.confirm?.("Trust the console's certificate authority so https://<agent>.localhost opens in your browser? [Y/n] ")) === true;
    if (yes) {
      const code = await deps.trustCa.run(sys, io);
      if (code !== 0) io.out("The console is up, but its CA was not trusted. Try again later: controlclaw console trust-ca");
    } else {
      io.out("  Trust the console's certificate authority once, for those pages: controlclaw console trust-ca");
    }
  }
  return 0;
}

/** Where boxes call back, and what that means. */
function callbackLines(io: Io, r: ConsoleRecord, callback: string | undefined, askingNext = false): void {
  if (!callback) {
    // Nothing public: boxes on this machine call back through the console relay, and their pages are
    // at <agent>.localhost with the console's own certificates.
    io.out(`Nothing is published: agents on this machine call the console back at ${PRIVATE_CALLBACK}, a name only they can reach, and their pages are at https://<agent>.localhost on this machine.`);
    if (!askingNext) io.out("  Trust the console's certificate authority once, for those pages: controlclaw console trust-ca");
    io.out("  Agents on another server over SSH need a public address: console up --public-url https://<a name of yours>, or --quick-tunnel to try it.");
    io.out("Next: open the console and create your first agent.");
    return;
  }
  if (!r.acmeEmail) {
    io.out("Agents with public pages cannot be created yet: their certificates are registered with an email address. Run console up again with --acme-email <your address>.");
  }
  io.out(`Boxes call it back at ${callback}.`);
  if (r.quickTunnel) {
    io.out("The quick tunnel puts the whole console on the internet at that address: /setup (which needs the token above), the sign-in page and its APIs. Cloudflare's servers and the cloudflared container see every request in clear, sessions and passwords included. For trying it only: use --public-url with a name of your own for real use.");
  }
  io.out("Next: Settings → Docker servers → This machine, then New agent.");
}

/** A box the console's database names (apps/saas/docker/count-boxes.cjs). */
export interface ManagedBox {
  name: string;
  role: string;
  provider: string;
  status: string;
  host: string;
  host_kind: string;
}

/**
 * What a stopped console still manages, from its own database: the image's `boxes` command on the
 * data volume. Null when it cannot be read (the image refuses while a console runs on the volume).
 */
async function managedBoxes(sys: Sys, image: string): Promise<ManagedBox[] | null> {
  // An image from before the boxes command would ignore it and start a whole console on the volume.
  const has = await sys.run(["docker", "run", "--rm", "--entrypoint", "test", image, "-f", "/app/apps/saas/count-boxes.cjs"], { timeoutMs: 60_000 });
  if (has.code !== 0) return null;
  // A name of its own, so a read that runs out of time is removed with its container (and the volume's
  // lock it holds), not only its docker client.
  const name = `${CONSOLE_PROJECT}-boxes-${randomBytes(4).toString("hex")}`;
  const r = await sys.run(["docker", "run", "--rm", "--name", name, "-v", `${CONSOLE_VOLUME}:/data`, image, "boxes"], { timeoutMs: 180_000 });
  if (r.code !== 0) {
    await sys.run(["docker", "rm", "-f", name], { timeoutMs: 60_000 });
    return null;
  }
  try {
    const last = r.stdout.trim().split("\n").pop() ?? "";
    const j = JSON.parse(last) as { boxes?: ManagedBox[] };
    return Array.isArray(j.boxes) ? j.boxes : null;
  } catch {
    return null;
  }
}

/** The console container's id, or null when there is none. */
async function containerId(sys: Sys, compose: (...a: string[]) => string[]): Promise<string | null> {
  const r = await sys.run(compose("ps", "-q", "console"));
  const id = r.stdout.trim().split("\n")[0]?.trim();
  return r.code === 0 && id ? id : null;
}

/** The setup token the running console printed since it started; null once there is an account. */
async function currentSetupToken(sys: Sys, compose: (...a: string[]) => string[], container: string): Promise<string | null> {
  const started = (await sys.run(["docker", "inspect", "-f", "{{.State.StartedAt}}", container])).stdout.trim();
  const logs = await sys.run(["docker", "logs", ...(started ? ["--since", started] : []), container], { timeoutMs: 30_000 });
  // The console logs to stdout and stderr.
  return consoleSetupToken(`${logs.stdout}\n${logs.stderr}`);
}

/** Containers this console created (firewall, agents, the front proxy), by role. */
async function boxesOf(sys: Sys, installId: string): Promise<{ name: string; role: string; state: string }[] | null> {
  const r = await sys.run(["docker", "ps", "-a", "--filter", `label=${INSTALL_LABEL}=${installId}`, "--format", '{{.Names}}\t{{.Label "bot.controlclaw.role"}}\t{{.State}}']);
  if (r.code !== 0) return null;
  return r.stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      const [name = "", role = "", state = ""] = l.split("\t");
      return { name, role, state };
    });
}

/**
 * `console down`: the console's containers go, its data stays (the volume). The agents and the
 * firewall it created keep running: they are containers of their own, and find the console again
 * when it is back at the same address. `--purge` also deletes its data, which strands them for good,
 * so it is refused while any of them is there (unless `--force`).
 */
export async function consoleDown(sys: Sys, io: Io, o: { purge?: boolean; force?: boolean }): Promise<number> {
  const r = loadConsole(sys);
  if (!r) {
    io.err("No console was started here with controlclaw console up.");
    return 1;
  }
  const dir = consoleDir(sys);
  const compose = composeIn(CONSOLE_PROJECT, dir);
  const listed = await boxesOf(sys, r.installId);
  const boxes = listed ?? [];
  if (o.purge && !o.force) {
    // The console's own database is the only record of what it manages: agents and firewalls on this
    // machine, on servers over SSH and at Hetzner. It is read with the console stopped (one process per
    // volume), and the console is started again when anything is left or the record cannot be read.
    // Started again after a refused purge only when it was running: a console stopped with
    // `console down` stays stopped.
    const wasRunning = (await containerId(sys, compose)) !== null;
    io.out(wasRunning ? "Stopping the console to read what it still manages" : "Reading what the stopped console still manages");
    const stop = await sys.run(compose("rm", "--stop", "--force", "console"), { timeoutMs: 300_000 });
    if (stop.code !== 0) {
      io.err(`docker compose rm console: ${stop.stderr.trim().split("\n").pop()}. Nothing was deleted.`);
      return 1;
    }
    const managed = await managedBoxes(sys, r.image);
    if (managed === null || managed.length) {
      let after = "the console stays stopped, as it was";
      if (wasRunning) {
        const again = await sys.run(compose("up", "-d", "console"), { timeoutMs: 300_000 });
        after = again.code === 0 ? "the console is started again" : `the console could not be started again (${again.stderr.trim().split("\n").pop()}): controlclaw console up`;
      }
      if (managed === null) {
        io.err(`The console's database could not be read, so it is not known whether the console still manages agents: nothing was deleted, and ${after}. Try again, or add --force.`);
      } else {
        const where = (b: ManagedBox) => (b.provider === "docker" ? (b.host_kind === "ssh" ? `on ${b.host || "a server"} over SSH` : `on ${b.host || "this machine"}`) : `at ${b.provider}`);
        io.err(`The console still manages ${managed.length} box(es): ${managed.map((b) => `${b.name} (${b.role} ${where(b)})`).join(", ")}. Delete its agents in the console first: --purge deletes the only record of them, their keys and the console's SSH keys to its servers. Nothing was deleted, and ${after}. Or add --force to leave them as they are.`);
      }
      return 1;
    }
  }
  // The console relay is on the console's network, which `compose down` removes: Docker refuses while
  // a container is on it. --purge removes the relay; otherwise it only leaves the network, keeps its
  // place on the organizations' networks, and the console puts it back on its own when it starts.
  if (o.purge) await removeRelay(sys, r.installId);
  else await relayLeavesConsoleNetwork(sys, r.installId);
  // Without --purge the quick tunnel stays: its address is the one the boxes call, and a new start of
  // cloudflared would get another.
  const down = await sys.run(o.purge || !r.quickTunnel ? compose("down", ...(o.purge ? ["--volumes"] : [])) : compose("rm", "--stop", "--force", "console"), { timeoutMs: 300_000 });
  if (down.code !== 0) {
    io.err(`docker compose down: ${down.stderr.trim().split("\n").pop()}`);
    return 1;
  }
  if (o.purge) {
    sys.remove(dir);
    io.out("The console and its data are removed.");
    for (const line of trustLeftLines(sys)) io.out(line);
  } else {
    io.out(`The console is stopped. Its data is kept in the volume ${CONSOLE_VOLUME}: controlclaw console up starts it again.`);
    if (r.quickTunnel) io.out("The quick tunnel keeps running, so its address stays the one the boxes call.");
  }
  // The relay is the console's own: --purge removed it, and without --purge it is no box either.
  const running = boxes.filter((b) => b.state === "running" && b.role !== "consolerelay");
  if (running.length) {
    io.out(`${running.length} of its container(s) keep running (${running.map((b) => b.name).join(", ")}): they reach the console again when it is back at the same address. Stop them in the console first, or with docker stop.`);
  }
  return 0;
}

const relayFilter = (installId: string) => ["--filter", `label=${INSTALL_LABEL}=${installId}`, "--filter", "label=bot.controlclaw.role=consolerelay"];

/** Takes the console relay off the console's network (`console down`); the console reconnects it. */
async function relayLeavesConsoleNetwork(sys: Sys, installId: string): Promise<void> {
  const c = await sys.run(["docker", "ps", "-aq", ...relayFilter(installId)]);
  for (const id of c.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) await sys.run(["docker", "network", "disconnect", "--force", CONSOLE_NETWORK, id]);
}

/** The console relay and its volume (labels: this install, role `consolerelay`): it goes with the console's data. */
async function removeRelay(sys: Sys, installId: string): Promise<void> {
  const filter = relayFilter(installId);
  const c = await sys.run(["docker", "ps", "-aq", ...filter]);
  for (const id of c.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) await sys.run(["docker", "rm", "-f", id]);
  const v = await sys.run(["docker", "volume", "ls", "-q", ...filter]);
  for (const name of v.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) await sys.run(["docker", "volume", "rm", name]);
}

/** `console status`: the console's container, its address, and the containers it created. */
export async function consoleStatus(sys: Sys, io: Io, o: { json?: boolean }): Promise<number> {
  const r = loadConsole(sys);
  if (!r) {
    if (o.json) io.out(JSON.stringify({ installed: false }));
    else io.out("No console here. Start one with: controlclaw console up");
    return o.json ? 0 : 1;
  }
  const compose = composeIn(CONSOLE_PROJECT, consoleDir(sys));
  const id = await containerId(sys, compose);
  const state = id ? (await sys.run(["docker", "inspect", "-f", "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", id])).stdout.trim() : "";
  const [status = "not running", health = ""] = state ? state.split(" ") : [];
  const callback = r.publicUrl ?? r.tunnelUrl;
  const boxes = (await boxesOf(sys, r.installId)) ?? [];
  // A quick tunnel gets a new address at every start of cloudflared (a reboot too): the console still gives out the old one.
  const now = r.quickTunnel ? tunnelUrlIn((await sys.run(compose("logs", "--no-color", "tunnel"), { timeoutMs: 30_000 })).stdout) : null;
  const moved = r.quickTunnel && now && now !== r.tunnelUrl ? now : null;
  if (o.json) {
    io.out(JSON.stringify({ installed: true, address: consoleUrl(r), image: r.image, status, health: health || null, callback: callback ?? null, quickTunnel: r.quickTunnel === true, tunnelMoved: moved, boxes }));
    return 0;
  }
  io.out(`Console: ${consoleUrl(r)} (${status}${health ? `, ${health}` : ""})`);
  io.out(`  image ${r.image}`);
  io.out(`  boxes call it back at ${callback ?? `${PRIVATE_CALLBACK} (this machine only, nothing published)`}${r.quickTunnel ? " (quick tunnel)" : ""}`);
  if (moved) io.out(`  the quick tunnel restarted and is now at ${moved}: boxes cannot reach the console. Run controlclaw console up to give new boxes that address; boxes made before need to be made again.`);
  if (boxes.length) for (const b of boxes) io.out(`  ${b.role || "container"} ${b.name}: ${b.state}`);
  else io.out("  no firewall or agent on this Docker yet");
  return status === "running" && !moved ? 0 : 1;
}

/** `console logs`: the console's log; `--follow` keeps printing. */
export async function consoleLogs(sys: Sys, io: Io, o: { follow?: boolean; tail?: string }, deps: ConsoleDeps = realConsoleDeps): Promise<number> {
  if (!loadConsole(sys)) {
    io.err("No console was started here with controlclaw console up.");
    return 1;
  }
  const tail = o.tail ?? "200";
  if (!/^(\d+|all)$/.test(tail)) {
    io.err("--tail is a number of lines, or all.");
    return 2;
  }
  const compose = composeIn(CONSOLE_PROJECT, consoleDir(sys));
  return deps.passthrough(compose("logs", "--no-color", "--tail", tail, ...(o.follow ? ["--follow"] : []), "console"));
}
