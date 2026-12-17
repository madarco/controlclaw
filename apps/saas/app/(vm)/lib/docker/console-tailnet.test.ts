import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TAILNET_TAGS,
  TAILSCALE_IMAGE,
  credentialKind,
  mintKeyBody,
  parseTailnetStatus,
  serveConfig,
  tailnetNames,
  tailnetOrigin,
  tailnetRunArgs,
} from "./console-tailnet";
import { ensureConsoleTailnet, removeConsoleTailnet } from "./console-tailnet.server";
import type { DockerTarget, RunOptions, RunResult } from "./docker-target.server";

test("console tailnet: the image is pinned by digest, and the container has no capability, no device, nothing published, no key", () => {
  assert.match(TAILSCALE_IMAGE, /^tailscale\/tailscale:v[\d.]+@sha256:[0-9a-f]{64}$/);
  const args = tailnetRunArgs({ consoleNetwork: "controlclaw-console", volume: "v", image: TAILSCALE_IMAGE, hostname: "controlclaw" });
  const line = args.join(" ");
  assert.match(line, /--cap-drop ALL/);
  assert.match(line, /--read-only/);
  assert.match(line, /TS_USERSPACE=true/);
  assert.match(line, /TS_ACCEPT_DNS=false/);
  assert.doesNotMatch(line, /--cap-add|--device|--privileged|-p |--publish|TS_AUTHKEY|tskey/);
  assert.deepEqual(args.filter((a) => a === "--network"), ["--network"]);
  assert.equal(args[args.indexOf("--network") + 1], "controlclaw-console");
  assert.deepEqual(tailnetNames("abcd1234"), { container: "cc-abcd1234-console-tailscale", volume: "cc-abcd1234-console-tailscale" });
});

test("console tailnet: Serve answers HTTPS on 443 for the node's name, to the console, never Funnel", () => {
  const cfg = JSON.parse(serveConfig("console:3000"));
  assert.deepEqual(cfg.TCP, { "443": { HTTPS: true } });
  assert.deepEqual(cfg.Web, { "${TS_CERT_DOMAIN}:443": { Handlers: { "/": { Proxy: "http://console:3000" } } } });
  assert.deepEqual(cfg.AllowFunnel, { "${TS_CERT_DOMAIN}:443": false });
});

test("console tailnet: the status read; only a ts.net name becomes an origin", () => {
  const s = parseTailnetStatus(JSON.stringify({ BackendState: "Running", Self: { DNSName: "ControlClaw.tail1234.ts.net.", TailscaleIPs: ["100.64.0.1"] }, CertDomains: ["controlclaw.tail1234.ts.net"] }));
  assert.deepEqual(s, { backendState: "Running", dnsName: "controlclaw.tail1234.ts.net", httpsOn: true, ips: ["100.64.0.1"] });
  // Before login: no name, and no AuthURL carried anywhere.
  const login = parseTailnetStatus(JSON.stringify({ BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/x", Self: { DNSName: "" } }));
  assert.deepEqual(login, { backendState: "NeedsLogin", dnsName: null, httpsOn: false, ips: [] });
  assert.equal(parseTailnetStatus("not json"), null);
  assert.equal(parseTailnetStatus("{}"), null);

  assert.equal(tailnetOrigin("controlclaw.tail1234.ts.net."), "https://controlclaw.tail1234.ts.net");
  for (const bad of [null, "", "localhost", "evil.example.com", "ts.net", "a.ts.net.evil.com", "a b.ts.net", "https://x.ts.net"]) assert.equal(tailnetOrigin(bad), null, String(bad));
});

test("console tailnet: credentials by their prefix; a minted key is single use, tagged, ten minutes", () => {
  assert.equal(credentialKind("tskey-client-kAbC123-xyzXYZ789"), "oauth");
  assert.equal(credentialKind(" tskey-auth-kAbC123-xyzXYZ789 "), "authkey");
  assert.equal(credentialKind("tskey-api-kAbC123-xyz"), null);
  assert.equal(credentialKind("hello"), null);

  const agent = mintKeyBody("agent", "ControlClaw agent atlas_1!") as { capabilities: { devices: { create: Record<string, unknown> } }; expirySeconds: number; description: string };
  // Not ephemeral: a stopped agent or a sleeping console host keeps its machine and its name.
  assert.deepEqual(agent.capabilities.devices.create, { reusable: false, ephemeral: false, preauthorized: true, tags: [TAILNET_TAGS.agent] });
  assert.equal(agent.expirySeconds, 600);
  assert.equal(agent.description, "ControlClaw agent atlas-1-");
  const consoleKey = mintKeyBody("console", "c") as typeof agent;
  assert.equal(consoleKey.capabilities.devices.create.ephemeral, false);
  assert.deepEqual(consoleKey.capabilities.devices.create.tags, [TAILNET_TAGS.console]);
});

/** A Docker with the one container, whose tailscaled is logged out until `login` gets a key on stdin. */
class FakeTs implements DockerTarget {
  calls: { argv: string[]; stdin?: string }[] = [];
  box: { labels: Record<string, string>; running: boolean; networks: string[] } | null = null;
  volume: Record<string, string> | null = null;
  loggedIn = false;
  refuseKey = false;
  files = new Map<string, string>();
  kind = "local" as const;
  check = async () => {
    throw new Error("not used");
  };
  close = async () => {};
  async run(argv: string[], o: RunOptions = {}): Promise<RunResult> {
    this.calls.push({ argv, ...(o.stdin !== undefined ? { stdin: String(o.stdin) } : {}) });
    const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
    const [cmd, ...rest] = argv;
    if (cmd === "container" && rest[0] === "inspect") {
      if (!this.box) return { code: 1, stdout: "", stderr: "Error: No such container" };
      return ok(`${JSON.stringify(this.box.labels)}\t${this.box.running}\t${JSON.stringify(Object.fromEntries(this.box.networks.map((n) => [n, {}])))}\n`);
    }
    if (cmd === "volume" && rest[0] === "create") {
      const labels: Record<string, string> = {};
      for (let i = 0; i < rest.length; i++) if (rest[i] === "--label") { const [k, v] = rest[i + 1]!.split("="); labels[k!] = v!; }
      this.volume = labels;
      return ok();
    }
    if (cmd === "volume" && rest[0] === "inspect") return this.volume ? ok(JSON.stringify(this.volume)) : { code: 1, stdout: "", stderr: "no such volume" };
    if (cmd === "volume" && rest[0] === "rm") return (this.volume = null), ok();
    if (cmd === "create") {
      const labels: Record<string, string> = {};
      for (let i = 0; i < rest.length; i++) if (rest[i] === "--label") { const [k, v] = rest[i + 1]!.split("="); labels[k!] = v!; }
      this.box = { labels, running: false, networks: [rest[rest.indexOf("--network") + 1]!] };
      return ok();
    }
    if (cmd === "cp") return this.files.set(rest[1]!, String(o.stdin ?? "")), ok();
    if (cmd === "start") return (this.box!.running = true), ok();
    if (cmd === "rm") return (this.box = null), ok();
    if (cmd === "exec") {
      const sub = argv.slice(argv.indexOf("tailscale") + 3);
      if (sub[0] === "status") {
        return ok(JSON.stringify(this.loggedIn ? { BackendState: "Running", Self: { DNSName: "controlclaw.tail1234.ts.net.", TailscaleIPs: ["100.64.0.9"] }, CertDomains: ["controlclaw.tail1234.ts.net"] } : { BackendState: "NeedsLogin", AuthURL: "https://login.tailscale.com/a/secret", Self: { DNSName: "" } }));
      }
      if (sub[0] === "login") {
        if (this.refuseKey) return { code: 1, stdout: "", stderr: "backend error: invalid key: API key does not exist" };
        this.loggedIn = true;
        return ok();
      }
      if (sub[0] === "logout") return (this.loggedIn = false), ok();
    }
    return { code: 1, stdout: "", stderr: `unexpected ${argv.join(" ")}` };
  }
}

const INSTALL = "cc-abcdef123456";

test("console tailnet: made, started, then logged in with the key on stdin (never on a command line), then its name", async () => {
  process.env.CC_CONSOLE_NETWORK = "controlclaw-console";
  const d = new FakeTs();
  let minted = 0;
  const s = await ensureConsoleTailnet(d, INSTALL, { hostname: "controlclaw", key: async () => (minted++, "tskey-auth-kNEW-secretSECRET"), sleep: async () => {} });
  assert.equal(s.dnsName, "controlclaw.tail1234.ts.net");
  assert.equal(minted, 1);
  const login = d.calls.find((c) => c.argv.includes("login"))!;
  assert.equal(login.stdin, "tskey-auth-kNEW-secretSECRET\n");
  assert.ok(login.argv.includes("--auth-key=file:/dev/stdin"));
  for (const c of d.calls) assert.ok(!c.argv.join(" ").includes("tskey-"), c.argv.join(" "));
  // The Serve config went into the state volume before the start.
  const cp = d.calls.findIndex((c) => c.argv[0] === "cp");
  // Readable by the container's root, which has no capability (the tar's owner is another uid).
  assert.equal(d.calls[cp]!.stdin!.slice(100, 107), "0000644");
  const start = d.calls.findIndex((c) => c.argv[0] === "start");
  assert.ok(cp >= 0 && cp < start);

  // Again: on the tailnet already, no key is made and nothing is logged in again.
  d.calls = [];
  await ensureConsoleTailnet(d, INSTALL, { hostname: "controlclaw", key: async () => (minted++, "x"), sleep: async () => {} });
  assert.equal(minted, 1);
  assert.ok(!d.calls.some((c) => c.argv[0] === "create" || c.argv.includes("login")));

  // Off: logged out first (Tailscale removes the node), then the container and its volume.
  const r = await removeConsoleTailnet(d, INSTALL);
  assert.deepEqual(r, { loggedOut: true });
  assert.equal(d.box, null);
  assert.equal(d.volume, null);
});

test("console tailnet: a refused key is a sentence for the person; Tailscale's own answer is not shown", async () => {
  process.env.CC_CONSOLE_NETWORK = "controlclaw-console";
  const d = new FakeTs();
  d.refuseKey = true;
  await assert.rejects(
    ensureConsoleTailnet(d, INSTALL, { hostname: "controlclaw", key: async () => "tskey-auth-kX-y", sleep: async () => {} }),
    (e: Error) => /Tailscale refused the key/.test(e.message) && !e.message.includes("tskey"),
  );
});

test("console tailnet: a container of the same name this console did not make is refused, never replaced", async () => {
  process.env.CC_CONSOLE_NETWORK = "controlclaw-console";
  const d = new FakeTs();
  d.box = { labels: { other: "yes" }, running: true, networks: [] };
  await assert.rejects(ensureConsoleTailnet(d, INSTALL, { hostname: "controlclaw", key: async () => "k", sleep: async () => {} }), /this console did not make it/);
  assert.ok(!d.calls.some((c) => c.argv[0] === "rm"));
});
