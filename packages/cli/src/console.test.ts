import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./cli.js";
import type { Io } from "./commands.js";
import { type ConsoleDeps, consoleCompose, consoleDown, consoleEnv, type ConsoleRecord, consoleSetupToken, consoleStatus, consoleUp, loadConsole, publicUrlProblem, tunnelUrlIn } from "./console.js";
import { FakeSys } from "./sys.js";

function io(): Io & { lines: string[] } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l), err: (l) => lines.push(l) };
}

const DIR = "/home/me/.config/controlclaw/console";
const COMPOSE = `docker compose -p controlclaw-console --project-directory ${DIR} -f ${DIR}/compose.yaml`;
const TOKEN = "Zq3_secret-token";
const deps: ConsoleDeps & { ran: string[][] } = { ran: [], passthrough: async (argv) => (deps.ran.push(argv), 0), sleep: async () => {} };

/** A Mac or Linux machine with Docker Desktop or Engine, as a user (not root). */
function machine(): FakeSys {
  const sys = new FakeSys();
  sys.euid = 501;
  sys.env = { HOME: "/home/me" };
  sys.on("docker compose version", { stdout: "2.40.3\n" });
  sys.on("docker version", { stdout: "29.1.3\n" });
  sys.on("docker info", { stdout: '["name=seccomp,profile=builtin","name=cgroupns"]\n' });
  // No console's data on this Docker yet.
  sys.on("docker volume inspect", { code: 1, stderr: "no such volume" });
  sys.on(`${COMPOSE} ps -q console`, { stdout: "c0ffee\n" });
  sys.on("{{.State.Health.Status}}", { stdout: "healthy\n" });
  sys.on("{{.State.StartedAt}}", { stdout: "2026-12-04T10:00:00Z\n" });
  // An older start's token, then this start's: only the newest works.
  sys.on("docker logs --since 2026-12-04T10:00:00Z c0ffee", { stderr: `[setup] no account yet: open /setup on this console and enter this one-time setup token: ${TOKEN}\n` });
  return sys;
}

test("console: the Compose file publishes one port on loopback, mounts the socket and keeps the data in a named volume", () => {
  const r: ConsoleRecord = { version: 1, at: "x", image: "ghcr.io/madarco/controlclaw-console:0.16.0", port: 3000, listen: "127.0.0.1", installId: "cc-abc" };
  const c = consoleCompose(r);
  assert.match(c, /^name: controlclaw-console$/m);
  assert.match(c, /      - "127\.0\.0\.1:3000:3000"/);
  assert.match(c, /      - \/var\/run\/docker\.sock:\/var\/run\/docker\.sock/);
  assert.match(c, /volumes:\n  data:\n    name: controlclaw-console-data/);
  // The console's network by name, given to it: its relay joins it.
  assert.match(c, /networks:\n  default:\n    name: controlclaw-console\n/);
  assert.match(c, /      CC_CONSOLE_NETWORK: controlclaw-console\n      CC_CONSOLE_SERVICE: console\n/);
  assert.doesNotMatch(c, /tunnel|SECRET/);
  assert.match(consoleCompose({ ...r, quickTunnel: true }), /  tunnel:\n    image: cloudflare\/cloudflared:\d{4}\.\d+\.\d+@sha256:[0-9a-f]{64}\n/);
  const env = consoleEnv({ ...r, env: { DOCKER_BOX_IMAGE: "ghcr.io/madarco/controlclaw-box:1.57.0" } }, "https://x.trycloudflare.com");
  assert.equal(env, "BETTER_AUTH_URL='http://localhost:3000'\nCC_INSTALL_ID='cc-abc'\nVM_CALLBACK_BASE_URL='https://x.trycloudflare.com'\nDOCKER_BOX_IMAGE='ghcr.io/madarco/controlclaw-box:1.57.0'\n");
  // With the owner's own address, the console's links use it: invitations reach other machines.
  assert.match(consoleEnv({ ...r, publicUrl: "https://console.example.com" }, "https://console.example.com"), /^BETTER_AUTH_URL='https:\/\/console\.example\.com'$/m);
});

test("console: --public-url must be what boxes can call back (https, a public name, 443, no path)", () => {
  assert.equal(publicUrlProblem("https://console.example.com"), null);
  assert.equal(publicUrlProblem("https://console.example.com/"), null);
  assert.match(publicUrlProblem("http://console.example.com")!, /https/);
  assert.match(publicUrlProblem("https://console.example.com/app")!, /no path/);
  assert.match(publicUrlProblem("https://console.example.com:8443")!, /443/);
  assert.match(publicUrlProblem("https://localhost")!, /public name/);
  assert.match(publicUrlProblem("https://192.168.1.4")!, /public name/);
  assert.match(publicUrlProblem("nope")!, /not an address/);
});

test("console: the newest setup token and tunnel address in a log", () => {
  assert.equal(consoleSetupToken("one-time setup token: old1\nx\none-time setup token: new2\n"), "new2");
  assert.equal(consoleSetupToken("[cloud-setup] nothing made yet\n"), null);
  assert.equal(tunnelUrlIn("INF |  https://a-b.trycloudflare.com  |\nINF https://c-d.trycloudflare.com\n"), "https://c-d.trycloudflare.com");
  // cloudflared names its API when it cannot get a tunnel: that is not an address for boxes.
  assert.equal(tunnelUrlIn('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": 429\n'), null);
});

test("console up: a dev build needs --image; a bad flag changes nothing", async () => {
  const sys = machine();
  const o = io();
  assert.equal(await consoleUp(sys, o, {}, deps), 2);
  assert.match(o.lines.join("\n"), /--image/);
  assert.equal(await consoleUp(sys, io(), { image: "x", publicUrl: "https://a.example.com", quickTunnel: true }, deps), 2);
  assert.equal(await consoleUp(sys, io(), { image: "x", port: "70000" }, deps), 2);
  assert.equal(await consoleUp(sys, io(), { image: "x", listen: "my-mac" }, deps), 2);
  assert.equal(sys.calls.filter((c) => c.argv.includes("compose") && c.argv.includes("up")).length, 0);
  assert.equal(loadConsole(sys), null);
});

test("console up: starts it, prints the address and the setup link once, and says nothing is published", async () => {
  const sys = machine();
  const o = io();
  assert.equal(await consoleUp(sys, o, { image: "controlclaw-console:dev" }, deps), 0);
  const out = o.lines.join("\n");
  assert.match(out, /The console is up: http:\/\/localhost:3000/);
  assert.match(out, new RegExp(`First run: open http://localhost:3000/setup#token=${TOKEN}`));
  assert.match(out, /Nothing is published: agents on this machine call the console back at https:\/\/console\.controlclaw\.internal/);
  assert.match(out, /controlclaw console trust-ca/);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} up -d --remove-orphans`));
  const env = sys.read(`${DIR}/console.env`)!;
  assert.match(env, /^BETTER_AUTH_URL='http:\/\/localhost:3000'$/m);
  assert.match(env, /^CC_INSTALL_ID='cc-[0-9a-f]{12}'$/m);
  assert.doesNotMatch(env, /VM_CALLBACK_BASE_URL|SECRET/);
  assert.equal(sys.stat(`${DIR}/console.env`)!.mode, 0o600);
  // The token is printed, never written anywhere.
  for (const [path, data] of sys.files) assert.ok(!data.includes(TOKEN), path);
  const r = loadConsole(sys)!;
  assert.equal(r.image, "controlclaw-console:dev");
  // Run again with a public address: the same install id, the same port, the callback set.
  const o2 = io();
  assert.equal(await consoleUp(sys, o2, { publicUrl: "https://console.example.com/" }, deps), 0);
  assert.equal(loadConsole(sys)!.installId, r.installId);
  assert.match(sys.read(`${DIR}/console.env`)!, /^VM_CALLBACK_BASE_URL='https:\/\/console\.example\.com'$/m);
  assert.match(o2.lines.join("\n"), /Boxes call it back at https:\/\/console\.example\.com\./);
});

test("console up: --acme-email is kept and given to the console; without it the output says agents need it", async () => {
  const sys = machine();
  const o = io();
  assert.equal(await consoleUp(sys, o, { image: "i", publicUrl: "https://c.example.com" }, deps), 0);
  assert.match(o.lines.join("\n"), /--acme-email/);
  assert.equal(await consoleUp(sys, io(), { acmeEmail: "not an address" }, deps), 2);
  assert.equal(await consoleUp(sys, io(), { acmeEmail: "ops@example.org" }, deps), 0);
  assert.equal(await consoleUp(sys, io(), {}, deps), 0);
  assert.match(sys.read(`${DIR}/console.env`)!, /^ACME_EMAIL='ops@example\.org'$/m);
  assert.equal(loadConsole(sys)!.acmeEmail, "ops@example.org");
});

test("console up: settings for agents in Docker are passed through from the shell", async () => {
  const sys = machine();
  sys.env.DOCKER_BOX_IMAGE = "ghcr.io/madarco/controlclaw-box:1.57.0";
  sys.env.BETTER_AUTH_SECRET = "not-passed";
  assert.equal(await consoleUp(sys, io(), { image: "i" }, deps), 0);
  const env = sys.read(`${DIR}/console.env`)!;
  assert.match(env, /^DOCKER_BOX_IMAGE='ghcr\.io\/madarco\/controlclaw-box:1\.57\.0'$/m);
  assert.doesNotMatch(env, /not-passed/);
  // A later run from a shell without it keeps it; one with another value changes it.
  delete sys.env.DOCKER_BOX_IMAGE;
  sys.env.SMTP_URL = "smtp://u:p@mail.example.com";
  assert.equal(await consoleUp(sys, io(), { port: "3001" }, deps), 0);
  const again = sys.read(`${DIR}/console.env`)!;
  assert.match(again, /^DOCKER_BOX_IMAGE='ghcr\.io\/madarco\/controlclaw-box:1\.57\.0'$/m);
  assert.match(again, /^SMTP_URL='smtp:\/\/u:p@mail\.example\.com'$/m);
  assert.equal(sys.stat(`${DIR}/console.env`)!.mode, 0o600);
});

test("console up --quick-tunnel: the tunnel first, its address as the callback; a changed address is said", async () => {
  const sys = machine();
  sys.on(`${COMPOSE} logs --no-color tunnel`, { stdout: "tunnel-1 | INF |  https://first-one.trycloudflare.com  |\n" });
  const o = io();
  assert.equal(await consoleUp(sys, o, { image: "i", quickTunnel: true }, deps), 0);
  const ups = sys.calls.map((c) => c.argv.join(" ")).filter((l) => l.startsWith(`${COMPOSE} up`));
  assert.deepEqual(ups, [`${COMPOSE} up -d --remove-orphans tunnel`, `${COMPOSE} up -d --remove-orphans`]);
  assert.match(sys.read(`${DIR}/console.env`)!, /^VM_CALLBACK_BASE_URL='https:\/\/first-one\.trycloudflare\.com'$/m);
  assert.match(sys.read(`${DIR}/compose.yaml`)!, /  tunnel:/);
  assert.match(o.lines.join("\n"), /quick tunnel puts the whole console on the internet/);
  sys.on(`${COMPOSE} logs --no-color tunnel`, { stdout: "tunnel-1 | INF |  https://second-one.trycloudflare.com  |\n" });
  const o2 = io();
  assert.equal(await consoleUp(sys, o2, {}, deps), 0);
  assert.match(o2.lines.join("\n"), /address changed \(it was https:\/\/first-one\.trycloudflare\.com, now https:\/\/second-one/);
  assert.equal(loadConsole(sys)!.tunnelUrl, "https://second-one.trycloudflare.com");
  // --public-url replaces the tunnel.
  assert.equal(await consoleUp(sys, io(), { publicUrl: "https://c.example.com" }, deps), 0);
  assert.doesNotMatch(sys.read(`${DIR}/compose.yaml`)!, /tunnel:/);
  assert.equal(loadConsole(sys)!.quickTunnel, undefined);
});

test("console up: refuses rootless Docker and an old Compose before writing anything", async () => {
  const rootless = machine();
  rootless.on("docker info", { stdout: '["name=rootless"]\n' });
  const o = io();
  assert.equal(await consoleUp(rootless, o, { image: "i" }, deps), 1);
  assert.match(o.lines.join("\n"), /rootless/);
  const old = machine();
  old.on("docker compose version", { stdout: "2.20.0\n" });
  assert.equal(await consoleUp(old, io(), { image: "i" }, deps), 1);
  assert.equal(loadConsole(rootless), null);
  assert.equal(loadConsole(old), null);
});

test("console down: keeps the data and the agents; --purge asks the console's own database first", async () => {
  const sys = machine();
  assert.equal(await consoleUp(sys, io(), { image: "i" }, deps), 0);
  const id = loadConsole(sys)!.installId;
  sys.on(`label=bot.controlclaw.install=${id}`, { stdout: "cc-x-fw\tmitm\trunning\ncc-x-atlas\tagent\trunning\n" });
  const o = io();
  assert.equal(await consoleDown(sys, o, {}), 0);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} down`));
  assert.match(o.lines.join("\n"), /2 of its container\(s\) keep running/);
  assert.ok(loadConsole(sys), "the record stays for the next up");
  // An agent on a server over SSH, which this machine's Docker does not show: the database does.
  sys.on("-v controlclaw-console-data:/data i boxes", {
    stdout: JSON.stringify({ boxes: [{ name: "vega", role: "openclaw", provider: "docker", status: "running", host: "build-01", host_kind: "ssh" }] }) + "\n",
  });
  const p = io();
  assert.equal(await consoleDown(sys, p, { purge: true }), 1);
  assert.match(p.lines.join("\n"), /still manages 1 box\(es\): vega \(openclaw on build-01 over SSH\)/);
  assert.ok(!sys.calls.some((c) => c.argv.includes("--volumes")));
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} up -d console`), "started again");
  // Nothing left: purged.
  sys.on("-v controlclaw-console-data:/data i boxes", { stdout: '{"boxes":[]}\n' });
  assert.equal(await consoleDown(sys, io(), { purge: true }), 0);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} down --volumes`));
  assert.equal(loadConsole(sys), null);
});

test("console down --purge --force: no question asked", async () => {
  const sys = machine();
  assert.equal(await consoleUp(sys, io(), { image: "i" }, deps), 0);
  assert.equal(await consoleDown(sys, io(), { purge: true, force: true }), 0);
  assert.ok(!sys.calls.some((c) => c.argv.includes("boxes")));
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} down --volumes`));
});

test("console status --json: the console and the containers it made", async () => {
  const sys = machine();
  const none = io();
  assert.equal(await consoleStatus(sys, none, { json: true }), 0);
  assert.deepEqual(JSON.parse(none.lines[0]!), { installed: false });
  assert.equal(await consoleUp(sys, io(), { image: "i", publicUrl: "https://c.example.com" }, deps), 0);
  sys.on("{{.State.Status}} {{if .State.Health}}", { stdout: "running healthy\n" });
  sys.on("label=bot.controlclaw.install=", { stdout: "cc-x-fw\tmitm\trunning\n" });
  const o = io();
  assert.equal(await consoleStatus(sys, o, { json: true }), 0);
  const j = JSON.parse(o.lines[0]!);
  assert.equal(j.status, "running");
  assert.equal(j.health, "healthy");
  assert.equal(j.callback, "https://c.example.com");
  assert.deepEqual(j.boxes, [{ name: "cc-x-fw", role: "mitm", state: "running" }]);
});

test("console: the command line (subcommands, their own flags, logs)", async () => {
  const sys = machine();
  const o = io();
  assert.equal(await run(["console"], o, sys), 2);
  assert.match(o.lines.join("\n"), /console up \| down \| status \| logs/);
  assert.equal(await run(["console", "up", "--purge"], io(), sys), 2, "a flag of another subcommand");
  assert.equal(await run(["console", "down", "--image", "x"], io(), sys), 2);
  const usage = io();
  assert.equal(await run(["help"], usage, sys), 0);
  assert.match(usage.lines.join("\n"), /controlclaw console up/);
  const { consoleCommand } = await import("./cli.js");
  assert.equal(await consoleCommand("logs", ["-f"], sys, io(), deps), 1, "no console here");
  assert.equal(await consoleCommand("up", ["--image", "i"], sys, io(), deps), 0);
  deps.ran.length = 0;
  assert.equal(await consoleCommand("logs", ["-f", "--tail", "50"], sys, io(), deps), 0);
  assert.deepEqual(deps.ran, [[...COMPOSE.split(" "), "logs", "--no-color", "--tail", "50", "--follow", "console"]]);
});

test("console up: a newer CLI starts its own release's image unless --image pinned one", async () => {
  const sys = machine();
  assert.equal(await consoleUp(sys, io(), { image: "mine:1" }, deps), 0);
  assert.equal(await consoleUp(sys, io(), {}, deps), 0);
  assert.equal(loadConsole(sys)!.image, "mine:1", "a pinned image is kept");
  // A record from a release's CLI, not pinned: a dev build keeps it (it has none of its own).
  sys.write(`${DIR}/console.json`, JSON.stringify({ ...loadConsole(sys)!, image: "ghcr.io/madarco/controlclaw-console:0.16.0", imagePinned: undefined }));
  assert.equal(await consoleUp(sys, io(), {}, deps), 0);
  assert.equal(loadConsole(sys)!.image, "ghcr.io/madarco/controlclaw-console:0.16.0");
  const { consoleImage } = await import("./console.js");
  assert.equal(consoleImage("0.17.0"), "ghcr.io/madarco/controlclaw-console:0.17.0");
});

test("console up: refuses a console's data with no record here (another user, or sudo), so the install id is not replaced", async () => {
  const sys = machine();
  sys.on("docker volume inspect", { stdout: "[{}]" });
  const o = io();
  assert.equal(await consoleUp(sys, o, { image: "i" }, deps), 1);
  assert.match(o.lines.join("\n"), /data is on this Docker already .*with sudo, if it was started with sudo/);
  assert.equal(loadConsole(sys), null);
});

test("console down --purge: refused when the console's database cannot be read", async () => {
  const sys = machine();
  assert.equal(await consoleUp(sys, io(), { image: "i" }, deps), 0);
  sys.on("-v controlclaw-console-data:/data i boxes", { code: 1, stderr: "another console runs on this data volume" });
  const o = io();
  assert.equal(await consoleDown(sys, o, { purge: true }), 1);
  assert.match(o.lines.join("\n"), /could not be read/);
  assert.ok(!sys.calls.some((c) => c.argv.includes("--volumes")));
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} up -d console`));
});
test("console status: says when the quick tunnel restarted at another address", async () => {
  const sys = machine();
  sys.on(`${COMPOSE} logs --no-color tunnel`, { stdout: "INF https://first-one.trycloudflare.com\n" });
  assert.equal(await consoleUp(sys, io(), { image: "i", quickTunnel: true }, deps), 0);
  sys.on("{{.State.Status}} {{if .State.Health}}", { stdout: "running healthy\n" });
  assert.equal(await consoleStatus(sys, io(), {}), 0);
  sys.on(`${COMPOSE} logs --no-color tunnel`, { stdout: "INF https://first-one.trycloudflare.com\nINF https://after-reboot.trycloudflare.com\n" });
  const o = io();
  assert.equal(await consoleStatus(sys, o, {}), 1);
  assert.match(o.lines.join("\n"), /restarted and is now at https:\/\/after-reboot\.trycloudflare\.com/);
});

test("console down: with a quick tunnel, only the console goes, so the tunnel keeps its address", async () => {
  const sys = machine();
  sys.on(`${COMPOSE} logs --no-color tunnel`, { stdout: "INF https://first-one.trycloudflare.com\n" });
  assert.equal(await consoleUp(sys, io(), { image: "i", quickTunnel: true }, deps), 0);
  const o = io();
  assert.equal(await consoleDown(sys, o, {}), 0);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} rm --stop --force console`));
  assert.ok(!sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} down`));
  assert.match(o.lines.join("\n"), /quick tunnel keeps running/);
});

test("console up: values go into console.env literally, and ones it cannot hold are refused", async () => {
  const sys = machine();
  sys.env.SMTP_URL = "smtp://u:pa$s #1@mail.example.com";
  assert.equal(await consoleUp(sys, io(), { image: "i" }, deps), 0);
  assert.match(sys.read(`${DIR}/console.env`)!, /^SMTP_URL='smtp:\/\/u:pa\$s #1@mail\.example\.com'$/m);
  // The record holds it too: the owner's alone.
  assert.equal(sys.stat(`${DIR}/console.json`)!.mode, 0o600);
  sys.env.SMTP_URL = "smtp://u:it's@mail.example.com";
  const o = io();
  assert.equal(await consoleUp(sys, o, {}, deps), 2);
  assert.match(o.lines.join("\n"), /SMTP_URL has a single quote/);
  delete sys.env.SMTP_URL;
  sys.env.ACME_EMAIL = "not an address";
  assert.equal(await consoleUp(sys, io(), {}, deps), 2);
});

test("console up: --listen off loopback warns; --public-url prints the public setup link and says what a quick tunnel exposes", async () => {
  const sys = machine();
  const o = io();
  assert.equal(await consoleUp(sys, o, { image: "i", listen: "0.0.0.0", publicUrl: "https://c.example.com" }, deps), 0);
  const out = o.lines.join("\n");
  assert.match(out, /Warning: --listen 0\.0\.0\.0 publishes the console in plain HTTP on every network/);
  assert.match(out, new RegExp(`First run: open https://c\\.example\\.com/setup#token=${TOKEN}`));
  assert.ok(!io().lines.length);
  const q = machine();
  q.on(`${COMPOSE} logs --no-color tunnel`, { stdout: "INF https://w-x.trycloudflare.com\n" });
  const t = io();
  assert.equal(await consoleUp(q, t, { image: "i", quickTunnel: true }, deps), 0);
  assert.match(t.lines.join("\n"), /puts the whole console on the internet .* see every request in clear/);
  assert.match(q.read(`${DIR}/compose.yaml`)!, /image: cloudflare\/cloudflared:[\d.]+@sha256:[0-9a-f]{64}/);
});

test("console down: the relay leaves the console's network first, so Compose can remove it; --purge removes the relay", async () => {
  const sys = machine();
  const o = io();
  assert.equal(await consoleUp(sys, o, { image: "controlclaw-console:dev" }, deps), 0);
  sys.on("label=bot.controlclaw.role=consolerelay", { stdout: "relay1\n" });
  assert.equal(await consoleDown(sys, io(), {}), 0);
  const ran = sys.calls.map((c) => c.argv.join(" "));
  const leave = ran.findIndex((l) => l === "docker network disconnect --force controlclaw-console relay1");
  const down = ran.findIndex((l) => l.startsWith(`${COMPOSE} down`));
  assert.ok(leave >= 0 && down > leave, "disconnect, then compose down");
  assert.ok(!ran.some((l) => l === "docker rm -f relay1"), "kept without --purge");
  assert.equal(await consoleUp(sys, io(), { image: "controlclaw-console:dev" }, deps), 0);
  assert.equal(await consoleDown(sys, io(), { purge: true, force: true }), 0);
  const ran2 = sys.calls.map((c) => c.argv.join(" "));
  const rm = ran2.lastIndexOf("docker rm -f relay1");
  assert.ok(rm >= 0 && ran2.findLastIndex((l) => l.startsWith(`${COMPOSE} down --volumes`)) > rm, "the relay goes before the network");
});

test("console down --purge: a stopped console stays stopped after a refusal; an image with no boxes command and a read that fails are refused", async () => {
  const sys = machine();
  assert.equal(await consoleUp(sys, io(), { image: "i" }, deps), 0);
  // console down, then down --purge with a box left: the console is not started by the refusal.
  sys.on(`${COMPOSE} ps -q console`, { stdout: "" });
  sys.on("-v controlclaw-console-data:/data i boxes", { stdout: JSON.stringify({ boxes: [{ name: "fw", role: "mitm", provider: "docker", status: "running", host: "", host_kind: "local" }] }) + "\n" });
  sys.calls = [];
  const o = io();
  assert.equal(await consoleDown(sys, o, { purge: true }), 1);
  assert.match(o.lines.join("\n"), /the console stays stopped, as it was/);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ") === `${COMPOSE} up -d console`));
  // An image from before the boxes command: never run on the volume.
  sys.on("--entrypoint test i -f /app/apps/saas/count-boxes.cjs", { code: 1 });
  sys.calls = [];
  assert.equal(await consoleDown(sys, io(), { purge: true }), 1);
  assert.ok(!sys.calls.some((c) => c.argv.includes("boxes")));
  // A read that fails (or runs out of time): its container is removed by name, with the lock it holds.
  sys.on("--entrypoint test i -f /app/apps/saas/count-boxes.cjs", { code: 0 });
  sys.on("-v controlclaw-console-data:/data i boxes", { code: 137 });
  sys.calls = [];
  assert.equal(await consoleDown(sys, io(), { purge: true }), 1);
  const run = sys.calls.find((c) => c.argv.includes("boxes"))!.argv;
  const name = run[run.indexOf("--name") + 1];
  assert.match(name!, /^controlclaw-console-boxes-[0-9a-f]{8}$/);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `docker rm -f ${name}`));
  assert.ok(!sys.calls.some((c) => c.argv.includes("--volumes")));
});

/** The CA question at a first private start: what was asked, and whether trust-ca ran. */
function trustDeps(o: { answer: boolean | null; already?: boolean; code?: number }) {
  const seen = { asked: [] as string[], trusted: 0 };
  const d: ConsoleDeps = {
    ...deps,
    confirm: async (q) => (seen.asked.push(q), o.answer),
    trustCa: { run: async () => (seen.trusted++, o.code ?? 0), already: async () => o.already ?? false },
  };
  return { d, seen };
}

test("console up: a first private start asks to trust the CA, and runs trust-ca on yes", async () => {
  const { d, seen } = trustDeps({ answer: true });
  const o = io();
  assert.equal(await consoleUp(machine(), o, { image: "i" }, d), 0);
  assert.equal(seen.asked.length, 1);
  assert.match(seen.asked[0]!, /Trust the console's certificate authority so https:\/\/<agent>\.localhost opens in your browser\? \[Y\/n\]/);
  assert.equal(seen.trusted, 1);
  // The hint is not printed as well: the question took its place.
  assert.doesNotMatch(o.lines.join("\n"), /Trust the console's certificate authority once/);
});

test("console up: no, no terminal, --no-trust-ca: nothing is trusted, and the command is printed or nothing asked", async () => {
  for (const answer of [false, null]) {
    const { d, seen } = trustDeps({ answer });
    const o = io();
    assert.equal(await consoleUp(machine(), o, { image: "i" }, d), 0);
    assert.equal(seen.trusted, 0);
    assert.match(o.lines.join("\n"), /controlclaw console trust-ca/);
  }
  const { d, seen } = trustDeps({ answer: true });
  const skipped = io();
  assert.equal(await consoleUp(machine(), skipped, { image: "i", noTrustCa: true }, d), 0);
  assert.deepEqual(seen.asked, []);
  assert.equal(seen.trusted, 0);
  // Skipped, not forgotten: the command is still printed.
  assert.match(skipped.lines.join("\n"), /controlclaw console trust-ca/);
});

test("console up: --yes trusts with no question; an already trusted CA is not asked about; a second start never asks", async () => {
  const yes = trustDeps({ answer: false });
  assert.equal(await consoleUp(machine(), io(), { image: "i", yes: true }, yes.d), 0);
  assert.deepEqual(yes.seen.asked, []);
  assert.equal(yes.seen.trusted, 1);

  const already = trustDeps({ answer: true, already: true });
  assert.equal(await consoleUp(machine(), io(), { image: "i" }, already.d), 0);
  assert.deepEqual(already.seen.asked, []);
  assert.equal(already.seen.trusted, 0);

  const sys = machine();
  const again = trustDeps({ answer: true });
  assert.equal(await consoleUp(sys, io(), { image: "i" }, again.d), 0);
  assert.equal(await consoleUp(sys, io(), {}, again.d), 0);
  assert.equal(again.seen.asked.length, 1);
});

test("console up: a failed trust-ca leaves the console up and says how to try again; a public address never asks", async () => {
  const failed = trustDeps({ answer: true, code: 1 });
  const o = io();
  assert.equal(await consoleUp(machine(), o, { image: "i" }, failed.d), 0);
  assert.match(o.lines.join("\n"), /its CA was not trusted\. Try again later: controlclaw console trust-ca/);

  const pub = trustDeps({ answer: true });
  assert.equal(await consoleUp(machine(), io(), { image: "i", publicUrl: "https://c.example.com" }, pub.d), 0);
  assert.deepEqual(pub.seen.asked, []);
});
