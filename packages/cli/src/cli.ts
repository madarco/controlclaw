import { createInterface } from "node:readline";
import { AGENT_VERSION_MARK, adoptAgent, adoptFirewall, CONSOLE_URL_RULE, consoleOrigin, joinedAlready, joinedConsole, joinedLine, updateFromRequest } from "./adopt.js";
import { brainConnect, brainDisconnect, brainInstall, brainStatus } from "./brain.js";
import { type ConsoleDeps, consoleDown, consoleLogs, consoleStatus, consoleUp, realConsoleDeps } from "./console.js";
import { consoleTrustCa, consoleUntrustCa } from "./console-trust.js";
import { type ParseArgsConfig, parseArgs } from "node:util";
import { connect, disconnect, doctor, type Io, readCode, realNet, status } from "./commands.js";
import { normalizeCode } from "./pair.js";
import { type Ask, terminalAsk } from "./menu.js";
import { open } from "./open.js";
import { openclawInstall } from "./openclaw-install.js";
import { connectHere, type HereNet, installFirewall, uninstall, upAll, upHere } from "./up.js";
import { starPrompt } from "./star.js";
import { realSys, type Sys } from "./sys.js";
import { loadRecord, sudoUserRecord } from "./state.js";

declare const __CC_CLI_VERSION__: string;
const VERSION = typeof __CC_CLI_VERSION__ === "string" ? __CC_CLI_VERSION__ : "0.0.0-dev";

export const USAGE = `controlclaw ${VERSION}

  Put OpenClaw behind a ControlClaw firewall: the firewall, OpenClaw, and the connection between them.

  controlclaw up [--all | --here]
      A menu of the ways to set it up, run in order. --all: the firewall and a new OpenClaw here
      (install, openclaw install, connect: two containers, the strongest). --here: the firewall next
      to the OpenClaw already here (install, then connect). up --local is up --all.

  controlclaw install [--docker | --host] [--listen <private ip>] [--wireguard <public ip>[:port]] [--firewall-image <image>]
      The firewall on this machine: a container (default), or install.sh's systemd units (--host).
      --listen: also for OpenClaw on other machines of your network, at that address. Opens the panel.
      --wireguard (container): also for OpenClaw on other machines over WireGuard, reached at that
      address (UDP 51820 unless a port is given); they pair at <that address>:8801.

  controlclaw openclaw install [--docker | --host] [--firewall <url>]
      A new OpenClaw here: in Docker (default) or with OpenClaw's own installer as its own user
      (--host). Then connects it: to --firewall, or to the firewall installed here.

  controlclaw connect [--mode auto|docker|host|proxy|remote] [--firewall <url>] [--capture-only]
                      [--code - | --code-file <file>] [--name <agent name>] [--user <name>] [--vm-agent <path>]
      This machine's OpenClaw behind a firewall: the vm-agent and the capture for the mode (auto: docker
      for an OpenClaw in a container, else host). Without --firewall, the firewall installed here, paired
      with no code. With --firewall (its pairing address, such as http://10.0.0.2:8801), a one-time
      code from its panel, asked for (--code - reads stdin; --code <code> is refused: others can read it).
      --capture-only: the traffic only, no vm-agent (the panel cannot set models or bots here).

  controlclaw connect --mode ... --firewall <url> --ca <file> [--firewall-key <pem>] ...
      The same without pairing: the firewall's CA and key by hand.

  controlclaw install --console <url> [--code - | --code-file <file>] [--docker | --host] [--listen <private ip>]
      The firewall on this machine (or the one here, one install.sh installed included: used as it
      is, with its own options), joined to a ControlClaw console: the console's code, asked for
      (--code - reads stdin). Prints the firewall's key: check the console shows the same, then press
      This is my machine there. Run it with sudo, for the update unit.

  controlclaw connect --firewall <url> --console <url> [--mode ...] ...
      As connect, for an agent the console added (Add an agent you run): the code is the one the
      console shows. The vm-agent also reports to the console. On a machine connected already,
      without --firewall: only the console's part and the update unit again, with no pairing. A
      vm-agent whose release was not recorded gets it recorded when it is one of the releases from
      0.15.0 on (found by its checksum in their signed files); nothing is installed or replaced.
      Next to a firewall that joined the console, without --firewall: paired with it by itself.

  controlclaw up --all --console <url> [--code - | --code-file <file>]
      up --all, with the firewall joined to the console and OpenClaw reporting to it.

  Next to a firewall that joined a console, connect and up --all use that console with no --console.

  controlclaw update --from-request <state folder> --kind firewall-docker|firewall-host|agent
      Run by the update unit an adopted machine gets: one update, to a signed release.

  controlclaw open
      Opens the panel of the firewall on this machine; before the first sign-in, with its setup token.

  controlclaw status [--json]
      Whether the firewall here, the capture and the vm-agent are up.

  controlclaw disconnect [--restore-config] [--force]
      Undo connect. --restore-config also puts back OpenClaw's config as it was before connect.

  controlclaw uninstall [--purge] [--force]
      disconnect, then remove the firewall installed here. Its data (rules, password, CA) only with --purge.

  controlclaw doctor [--json]
      What this machine has, which modes it can do, and how much each protects.

  controlclaw brain install [--firewall <url>] [--pages-name <host>] [--name <name>] [--vm-agent <path>] [--pages-ui <dir>]
      A brain (GBrain) for the agents: GBrain and Postgres in Docker, the vm-agent next to them,
      its traffic through the firewall. Without --firewall, the firewall installed here, no code; with
      it, a code made for the brain (pair-code --role gbrain) and WireGuard. --pages-name: the name the
      firewall relays the brain's pages under (PUT /api/brain/pages there). Needs sudo.

  controlclaw brain connect [--firewall <url>] [--gbrain-unit <unit>] [--gbrain-port <port>] ...
      The GBrain already running here as a systemd service, behind the firewall: the vm-agent and
      GBrain's helpers next to it, and its traffic held to the firewall. Needs sudo.

  controlclaw brain disconnect [--purge] [--force]
      Undo brain install or brain connect. --purge also deletes what an installed brain learned.

  controlclaw brain status [--json]

  controlclaw console up [--port <port>] [--listen <ip>] [--public-url <https url> | --quick-tunnel] [--acme-email <address>] [--image <image>] [--yes | --no-trust-ca]
      A self-hosted ControlClaw console in a container on this machine's Docker (Linux, or macOS with
      Docker Desktop). It creates the firewall and the agents as containers next to it. Prints its
      address and, on the first run, the /setup link with its one-time token. With no public address,
      nothing is published: agents on this machine call the console back on a private name, and
      their pages are at https://<agent>.localhost on this machine (trust-ca, below). Agents on other
      servers need a public address: --public-url (a name of yours), or --quick-tunnel (to try it;
      the address changes when the tunnel restarts). --acme-email: the address the agents' public
      certificates are registered with. Run again to change a setting. At the first start with
      nothing public it asks whether to trust the console's certificate authority (trust-ca): --yes
      answers yes, --no-trust-ca skips it, and there is no question when stdin is not a terminal.

  controlclaw console down [--purge [--force]]
      Stops the console. Its data stays, and so do the agents it made, which keep running.
      --purge also deletes its data (refused while it still has agents, unless --force).

  controlclaw console status [--json]
  controlclaw console logs [--follow] [--tail <lines>]

  controlclaw console trust-ca
      This machine trusts the console's own certificate authority, for the agents' .localhost
      pages: your login keychain on macOS (it checks after adding that a certificate for another name
      is refused, and takes the trust back if not), your browsers' store on Linux (with sudo: the
      system's). The authority can sign names under .localhost only, and no IP address.
  controlclaw console untrust-ca
      Takes back what trust-ca added.

  Host mode and install --host need root (sudo). Docker mode needs a user who can use Docker (the
  docker group, which can do what root does). Proxy mode works without either.
`;

/** `up`'s menu: what each choice runs. */
export const UP_CHOICES = [
  { id: "all", label: "Firewall + new OpenClaw here", hint: "Two containers, OpenClaw's only way out is the firewall. Strongest." },
  { id: "here", label: "Protect the OpenClaw here", hint: "Keeps your install. The firewall runs next to it." },
  { id: "firewall", label: "Firewall only", hint: "For OpenClaw on other machines. They run `controlclaw connect`." },
  { id: "openclaw", label: "New OpenClaw only", hint: "Behind a firewall on another machine." },
  { id: "connect", label: "Connect this OpenClaw", hint: "To a firewall on another machine." },
] as const;

/** Runs a command; `ask` is the menu's (swapped in tests). */
export async function run(argv: string[], io: Io, sys: Sys = realSys(), ask: Ask = terminalAsk, net: HereNet = realNet): Promise<number> {
  let [command, ...rest] = argv;
  // `brain install|connect|disconnect|status`: two words.
  if (command === "brain") {
    if (!["install", "connect", "disconnect", "status"].includes(rest[0] ?? "")) {
      io.err("controlclaw brain install | connect | disconnect | status");
      return 2;
    }
    command = `brain ${rest[0]}`;
    rest = rest.slice(1);
  }
  // `console up|down|status|logs`: two words.
  if (command === "console") {
    if (!["up", "down", "status", "logs", "trust-ca", "untrust-ca"].includes(rest[0] ?? "")) {
      io.err("controlclaw console up | down | status | logs | trust-ca | untrust-ca");
      return 2;
    }
    return consoleCommand(rest[0]!, rest.slice(1), sys, io);
  }
  // `openclaw install`: one command of two words.
  if (command === "openclaw") {
    if (rest[0] !== "install") {
      io.err("controlclaw openclaw install [--docker | --host] [--firewall <url>]");
      return 2;
    }
    command = "openclaw install";
    rest = rest.slice(1);
  }
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: rest,
      strict: true,
      options: {
        json: { type: "boolean" },
        force: { type: "boolean" },
        mode: { type: "string" },
        firewall: { type: "string" },
        ca: { type: "string" },
        "firewall-key": { type: "string" },
        proxy: { type: "string" },
        dns: { type: "string" },
        user: { type: "string" },
        "vm-agent": { type: "string" },
        code: { type: "string" },
        "code-file": { type: "string" },
        name: { type: "string" },
        local: { type: "boolean" },
        all: { type: "boolean" },
        here: { type: "boolean" },
        docker: { type: "boolean" },
        host: { type: "boolean" },
        listen: { type: "string" },
        purge: { type: "boolean" },
        "restore-config": { type: "boolean" },
        "capture-only": { type: "boolean" },
        "firewall-image": { type: "string" },
        wireguard: { type: "string" },
        "openclaw-image": { type: "string" },
        dir: { type: "string" },
        "pages-ui": { type: "string" },
        "pages-name": { type: "string" },
        "gbrain-unit": { type: "string" },
        "gbrain-port": { type: "string" },
        console: { type: "string" },
        "from-request": { type: "string" },
        kind: { type: "string" },
      },
    }));
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  const s = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const b = (k: string) => values[k] === true;
  if (b("docker") && b("host")) {
    io.err("--docker or --host, not both.");
    return 2;
  }
  // `--console`: the console's origin and its code, read before anything is installed.
  let joining: { origin: string; code: string; inferred?: boolean } | null = null;
  // An OpenClaw next to a firewall that joined a console reports to that console, also when the
  // command left --console out (F1): without it the agent gets no update unit. Only on a machine not
  // connected yet: on one connected already, these commands go on as before (they check, or resume),
  // and connect --console is how the console's part is added there.
  // As root only: the console's part (the vm-agent's config and the update unit) is root's, and
  // without root these commands go on as they did in 0.15.1, with a line saying what to run instead.
  // The address comes from the firewall's adopted.json: it must be a console origin (consoleOrigin), is
  // printed, and decides only where the vm-agent reports. What root runs (the unit's command, the
  // release URL and key) never comes from it.
  const inferable = s("console") === undefined && !loadRecord(sys) && ((command === "connect" && !s("firewall")) || (command === "up" && (b("all") || b("local"))));
  const here = inferable ? await joinedConsole(sys) : null;
  if (here && sys.euid === 0) {
    io.out(`The firewall on this machine joined the console at ${here}: this agent reports to it too (as with --console ${here}).`);
    joining = { origin: here, code: "", inferred: true };
  } else if (here) {
    io.out(`The firewall on this machine joined the console at ${here}. Without sudo this agent does not report to it, and the console cannot update it: run this again with sudo for that.`);
  }
  if (s("console") !== undefined) {
    if (!["install", "connect", "up"].includes(command ?? "")) {
      io.err("--console goes with install, connect or up --all.");
      return 2;
    }
    const origin = consoleOrigin(s("console")!);
    if (!origin) {
      io.err(`--console: ${CONSOLE_URL_RULE}, not ${s("console")}`);
      return 2;
    }
    if (command === "up" && !(b("all") || b("local"))) {
      io.err("--console goes with up --all.");
      return 2;
    }
    // Without --firewall: on a machine connected already, the console's part again; else next to a
    // firewall that joined this console, paired with it by itself (below).
    if (command === "connect" && !s("firewall") && !loadRecord(sys) && !(await joinedAlready(sys, origin))) {
      const theirs = await sudoUserRecord(sys);
      if (theirs) {
        io.err(`This machine was connected by ${theirs.user.name} without sudo: the update unit needs a connect made with sudo. As ${theirs.user.name}, run controlclaw disconnect; then connect again with sudo and the command the console shows.`);
        return 1;
      }
      io.err("connect --console needs --firewall <url>: the firewall's pairing address.");
      return 2;
    }
    // connect reads its own code (the firewall's pairing, made for the console's agent).
    if (command !== "connect" && (await joinedAlready(sys, origin))) {
      // Joined this console on an earlier run: no code again, the rest goes on.
      joining = { origin, code: "" };
    } else if (command !== "connect") {
      const code = await readCode(sys, io, { code: s("code"), codeFile: s("code-file") }, "Code from the console: ");
      if (code === null) return 2;
      if (!normalizeCode(code)) {
        io.err("The console's code is 12 letters and digits, like 4F7K-92QD-XM3P.");
        return 2;
      }
      joining = { origin, code };
    } else {
      joining = { origin, code: "" };
    }
  }
  switch (command) {
    case "update":
      if (!s("from-request") || !s("kind")) {
        io.err("controlclaw update --from-request <state folder> --kind firewall-docker|firewall-host|agent");
        return 2;
      }
      return updateFromRequest(sys, io, s("from-request")!, s("kind")!);
    case "doctor":
      return doctor(sys, io, { json: b("json"), user: s("user"), vmAgent: s("vm-agent") });
    case "install": {
      const installed = await installFirewall(sys, io, { host: b("host"), docker: b("docker"), listen: s("listen"), firewallImage: s("firewall-image"), name: s("name"), ...(s("wireguard") ? { wireguard: s("wireguard") } : {}), ...(joining ? { noOpen: true } : {}) }, net);
      if (installed !== 0 || !joining) return installed;
      const joined = await adoptFirewall(sys, io, joining.origin, joining.code);
      if (!joined) return 1;
      io.out(joinedLine(joined));
      return 0;
    }
    case "openclaw install":
      return openclawInstall(sys, io, { host: b("host"), firewall: s("firewall"), openclawImage: s("openclaw-image"), dir: s("dir"), name: s("name"), vmAgent: s("vm-agent"), user: s("user") }, net);
    case "connect":
      // Connected already: no pairing again, only the console's part (its address in the vm-agent's
      // config and the update unit, written again by this CLI: how a machine adopted with an older
      // one gets the current unit).
      if (!s("firewall") && joining && loadRecord(sys)) {
        const stray = ["ca", "code", "code-file", "proxy", "dns", "mode", "vm-agent", "user", "name"].filter((k) => s(k) !== undefined || b(k));
        if (stray.length) {
          io.err(`Connected already: connect --console here sets up only the console's part, with no pairing, and takes no ${stray.map((k) => `--${k}`).join(", ")}. To pair again, run controlclaw disconnect first.`);
          return 2;
        }
        if (sys.euid !== 0) {
          io.err("This needs root (sudo): the update unit is root's.");
          return 1;
        }
        io.out("Connected already: setting up the console's part again, with no pairing.");
        // The vm-agent's release: kept when recorded, learned when not (`learnVmAgentRelease`).
        const ok = await adoptAgent(sys, io, joining.origin, { found: true });
        return ok && sys.exists(AGENT_VERSION_MARK) ? 0 : 1;
      }
      if (!s("firewall")) {
        if (s("ca") || s("code") || s("code-file") || s("proxy") || s("dns")) {
          io.err("--ca, --code, --proxy and --dns go with --firewall <url>. Without it, connect pairs with the firewall on this machine by itself.");
          return 2;
        }
        const here = await connectHere(sys, io, { mode: s("mode"), name: s("name"), user: s("user"), vmAgent: s("vm-agent"), captureOnly: b("capture-only"), noOpen: !!joining }, net);
        if (here !== 0 || !joining || b("capture-only")) return here;
        if (sys.euid !== 0) {
          io.out("  Not as root: this agent does not report to the console, and the console cannot update it. Run it again with sudo.");
          return here;
        }
        return (await adoptAgent(sys, io, joining.origin, { vmAgentByHand: !!s("vm-agent") })) ? 0 : 1;
      }
    {
      const connected = await connect(sys, io, {
        mode: s("mode"),
        firewall: s("firewall"),
        ca: s("ca"),
        firewallKey: s("firewall-key"),
        proxy: s("proxy"),
        dns: s("dns"),
        user: s("user"),
        vmAgent: s("vm-agent"),
        code: s("code"),
        codeFile: s("code-file"),
        name: s("name"),
        captureOnly: b("capture-only"),
      }, net);
      if (connected !== 0 || !joining) return connected;
      return (await adoptAgent(sys, io, joining.origin, { vmAgentByHand: !!s("vm-agent") })) ? 0 : 1;
    }
    case "up": {
      const code = await up(sys, io, ask, net, b, s, joining);
      // After a good up only, and only with a person at the terminal.
      if (code === 0) await starPrompt(sys, io, ask);
      return code;
    }
    case "disconnect":
      return disconnect(sys, io, { force: b("force"), restoreConfig: b("restore-config") }, net.post);
    case "uninstall":
      return uninstall(sys, io, { purge: b("purge"), force: b("force") }, net.post);
    case "status":
      return status(sys, io, { json: b("json") });
    case "brain install":
    case "brain connect": {
      const bo = { firewall: s("firewall"), code: s("code"), codeFile: s("code-file"), name: s("name"), vmAgent: s("vm-agent"), pagesUi: s("pages-ui"), pagesName: s("pages-name"), gbrainUnit: s("gbrain-unit"), gbrainPort: s("gbrain-port") };
      return command === "brain install" ? brainInstall(sys, io, bo, net) : brainConnect(sys, io, bo, net);
    }
    case "brain disconnect":
      return brainDisconnect(sys, io, { purge: b("purge"), force: b("force") }, net.post);
    case "brain status":
      return brainStatus(sys, io, { json: b("json") });
    case "open":
      return open(sys, io, net.open);
    case "--version":
    case "version":
      io.out(VERSION);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out(USAGE);
      return command === undefined ? 2 : 0;
    default:
      io.err(`Unknown command: ${command}\n`);
      io.err(USAGE);
      return 2;
  }
}

/** `console <sub>`: its own options, so the firewall's commands keep theirs. */
export async function consoleCommand(sub: string, args: string[], sys: Sys, io: Io, deps: ConsoleDeps = realConsoleDeps): Promise<number> {
  const options: Record<string, ParseArgsConfig["options"]> = {
    up: { port: { type: "string" }, listen: { type: "string" }, "public-url": { type: "string" }, "quick-tunnel": { type: "boolean" }, image: { type: "string" }, "acme-email": { type: "string" }, yes: { type: "boolean", short: "y" }, "no-trust-ca": { type: "boolean" } },
    down: { purge: { type: "boolean" }, force: { type: "boolean" } },
    status: { json: { type: "boolean" } },
    logs: { follow: { type: "boolean", short: "f" }, tail: { type: "string" } },
    "trust-ca": {},
    "untrust-ca": {},
  };
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({ args, strict: true, allowPositionals: false, options: options[sub] }) as { values: Record<string, string | boolean | undefined> });
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  const s = (k: string) => (typeof values[k] === "string" ? (values[k] as string) : undefined);
  const b = (k: string) => values[k] === true;
  switch (sub) {
    case "up":
      return consoleUp(sys, io, { port: s("port"), listen: s("listen"), publicUrl: s("public-url"), quickTunnel: b("quick-tunnel"), image: s("image"), acmeEmail: s("acme-email"), yes: b("yes"), noTrustCa: b("no-trust-ca") }, deps);
    case "down":
      return consoleDown(sys, io, { purge: b("purge"), force: b("force") });
    case "status":
      return consoleStatus(sys, io, { json: b("json") });
    case "trust-ca":
      return consoleTrustCa(sys, io);
    case "untrust-ca":
      return consoleUntrustCa(sys, io);
    default:
      return consoleLogs(sys, io, { follow: b("follow"), tail: s("tail") }, deps);
  }
}

/** `up`: the menu, or what --all or --here picked. */
async function up(sys: Sys, io: Io, ask: Ask, net: HereNet, b: (k: string) => boolean, s: (k: string) => string | undefined, joining: { origin: string; code: string; inferred?: boolean } | null = null): Promise<number> {
  const picked = [b("all") || b("local"), b("here")].filter(Boolean).length;
  if (picked > 1) {
    io.err("up --all or up --here, not both.");
    return 2;
  }
  if (!picked) return upMenu(sys, io, ask, net, { firewallImage: s("firewall-image"), name: s("name"), vmAgent: s("vm-agent") });
  if (b("here")) return upHere(sys, io, { mode: s("mode"), firewallImage: s("firewall-image"), name: s("name"), user: s("user"), vmAgent: s("vm-agent"), listen: s("listen") }, net);
  if (s("mode")) {
    io.err("up --all starts its own OpenClaw in Docker: leave out --mode.");
    return 2;
  }
  return upAll(sys, io, { firewallImage: s("firewall-image"), openclawImage: s("openclaw-image"), dir: s("dir"), name: s("name"), vmAgent: s("vm-agent"), ...(s("wireguard") ? { wireguard: s("wireguard") } : {}), ...(joining ? { console: joining } : {}) }, net);
}

/** `up` with no flag: the menu, then what was picked. Without a terminal, it asks for a flag. */
async function upMenu(sys: Sys, io: Io, ask: Ask, net: HereNet, o: { firewallImage?: string; name?: string; vmAgent?: string }): Promise<number> {
  const at = await ask.pick("What do you want to set up?", UP_CHOICES.map((c) => ({ label: c.label, hint: c.hint })));
  if (at === null) {
    io.err("No terminal to show the menu on: run up --all (the firewall and a new OpenClaw here), up --here (the firewall next to the OpenClaw here), or the commands themselves (controlclaw --help).");
    return 2;
  }
  const askUrl = async (): Promise<string | null> => {
    const u = (await ask.line("The firewall's pairing address (such as http://10.0.0.2:8801): "))?.trim();
    if (!u) io.err("No address: nothing was done.");
    return u || null;
  };
  switch (UP_CHOICES[at]!.id) {
    case "all":
      return upAll(sys, io, o, net);
    case "here":
      return upHere(sys, io, o, net);
    case "firewall": {
      const l = (await ask.line("This machine's private address, where other machines reach it (empty: this machine only): "))?.trim();
      return installFirewall(sys, io, { firewallImage: o.firewallImage, name: o.name, ...(l ? { listen: l } : {}) }, net);
    }
    case "openclaw": {
      const url = await askUrl();
      return url ? openclawInstall(sys, io, { firewall: url, name: o.name, vmAgent: o.vmAgent }, net) : 1;
    }
    default: {
      const url = await askUrl();
      return url ? connect(sys, io, { firewall: url, name: o.name, vmAgent: o.vmAgent }, net) : 1;
    }
  }
}

export function terminalIo(): Io {
  return { out: (l) => console.log(l), err: (l) => console.error(l), ask };
}

/** A line from the person at the terminal, not echoed; or the first line of stdin when it is not a terminal. */
function ask(prompt: string): Promise<string | null> {
  return new Promise((resolve) => {
    const tty = process.stdin.isTTY === true;
    const rl = createInterface({ input: process.stdin, output: tty ? process.stderr : undefined, terminal: tty });
    if (tty) {
      process.stderr.write(prompt);
      // Echo nothing of what is typed.
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
    }
    let done = false;
    rl.once("line", (line) => {
      done = true;
      if (tty) process.stderr.write("\n");
      rl.close();
      resolve(line);
    });
    rl.once("close", () => {
      if (!done) resolve(null);
    });
    // Ctrl+C at the prompt stops connect, as anywhere else.
    rl.once("SIGINT", () => {
      if (tty) process.stderr.write("\n");
      rl.close();
      process.exit(130);
    });
  });
}
