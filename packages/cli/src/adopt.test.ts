import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { AGENT_UPDATE_DIR, AGENT_VERSION_MARK, adoptAgent, adoptArgv, adoptFirewall, consoleOrigin, imageIdSigned, firewallHere, installUpdater, startedSinceJoin, joinedAlready, joinedLine, learnVmAgentRelease, newerUnitCli, VM_AGENT_BIN, oneLine, refreshUpdaterCli, removeUpdater, requestedVersion, restartArgv, UPDATER_CLI, updateFromRequest, updaterUnits } from "./adopt.js";
import type { releaseAsset, releaseFile } from "./release.js";
import { run } from "./cli.js";
import { pair } from "./pair.js";
import { disconnect, type Io } from "./commands.js";
import { scriptFirewall } from "./state.js";
import { FakeSys } from "./sys.js";

function io(): Io & { lines: string[] } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l), err: (l) => lines.push(l) };
}

const FP = "ab12 cd34 ef56 7890 ab12 cd34 ef56 7890";
const RECORD = { version: 1, kind: "docker", at: "x", image: "ghcr.io/madarco/controlclaw-firewall:1.0.0", dir: "/etc/controlclaw/firewall", project: "controlclaw-firewall", steps: [] };

function machine(): FakeSys {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/firewall.json", JSON.stringify(RECORD));
  sys.on("mitm-agent adopt", { stdout: `Adopted by Acme (https://console.example) as vm_fw.\nThis firewall's key: ${FP}\n` });
  sys.on("docker volume inspect", { stdout: "/var/lib/docker/volumes/controlclaw-firewall_firewall/_data\n" });
  return sys;
}

test("the console is an origin; anything else is refused", () => {
  assert.equal(consoleOrigin("https://console.example/settings"), "https://console.example");
  // Plain HTTP only to this machine.
  assert.equal(consoleOrigin("http://10.0.0.5:3000"), null);
  assert.equal(consoleOrigin("http://localhost:3000"), "http://localhost:3000");
  assert.equal(consoleOrigin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
  assert.equal(consoleOrigin("http://[::1]:3000"), "http://[::1]:3000");
  assert.equal(consoleOrigin("console.example"), null);
  assert.equal(consoleOrigin("ftp://x"), null);
});

test("adopt runs in the firewall as its user, the code on stdin, then the firewall restarts", async () => {
  const sys = machine();
  const out = io();
  const joined = await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P");
  assert.deepEqual(joined, { fingerprint: FP, before: false });
  assert.match(out.lines.join("\n"), /Restarting the firewall with the console's settings: its agents lose the internet for a few seconds\./, "said before it restarts");
  const adopt = sys.calls.find((c) => c.argv.join(" ").includes("mitm-agent adopt"))!;
  assert.deepEqual(adopt.argv.slice(-10, -3), ["exec", "-T", "-u", "controlclaw", "firewall", "sh", "-c"]);
  // The host's name, when it can be read, goes in for the console (F7).
  sys.on("hostname", { stdout: "ul-dock\n" });
  assert.deepEqual(adoptArgv("docker", "https://console.example", RECORD, "ul-dock").slice(-12, -3), ["exec", "-T", "-e", "CC_HOST_NAME=ul-dock", "-u", "controlclaw", "firewall", "sh", "-c"]);
  assert.ok(!adoptArgv("docker", "https://console.example", RECORD, "a b;c").some((a) => a.startsWith("CC_HOST_NAME")), "not a plain name: left out");
  // With the firewall agent's own settings: its ids are the ones its stores are sealed for.
  assert.match(adopt.argv.at(-3)!, /\. \/usr\/local\/lib\/controlclaw\/mitm-agent.env; set \+a; exec mitm-agent adopt --console "\$1" --install docker/);
  assert.deepEqual(adopt.argv.slice(-2), ["sh", "https://console.example"]);
  assert.equal(adopt.opts.input, "4F7K-92QD-XM3P\n", "on stdin, never in argv");
  assert.ok(!adopt.argv.some((a) => a.includes("4F7K")));
  assert.ok(sys.calls.some((c) => c.argv.join(" ").endsWith("restart firewall")));
  // Root: the update unit, watching the volume's state folder.
  const path = sys.files.get("/etc/systemd/system/controlclaw-update-firewall-docker.path")!;
  assert.match(path, /PathChanged=\/var\/lib\/docker\/volumes\/controlclaw-firewall_firewall\/_data\/state\/update-request.json/);
  assert.ok(sys.files.has("/var/lib/docker/volumes/controlclaw-firewall_firewall/_data/state/updater.json"));
});

test("a run again after the firewall joined goes on without joining again", async () => {
  const sys = machine();
  sys.on("cat /opt/controlclaw/keys/adopted.json", { stdout: JSON.stringify({ console_url: "https://console.example", vm_id: "vm_fw" }) });
  sys.on("cat /opt/controlclaw/keys/vm_public_key.pem", { stdout: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA7hKSCmVKVi6b+2K2NO9QQTNESbxXgv4bBZcoyKjaKec=\n-----END PUBLIC KEY-----\n" });
  const out = io();
  const joined = await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P");
  assert.match(joined?.fingerprint ?? "", /^[0-9a-f]{4}( [0-9a-f]{4}){7}$/);
  assert.equal(joined?.before, true);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("mitm-agent adopt")));
  // Its start time cannot be read here: restarted, as before, and said first.
  assert.ok(sys.calls.some((c) => c.argv.join(" ").endsWith("restart firewall")));
  assert.equal(joinedLine(joined!), `This firewall's key: ${joined!.fingerprint}. It joined this console on an earlier run.`, "no This is my machine again");
});

test("a firewall that joined and started since is not restarted again (F6)", async () => {
  const sys = machine();
  sys.on("cat /opt/controlclaw/keys/adopted.json", { stdout: JSON.stringify({ console_url: "https://console.example", vm_id: "vm_fw" }) });
  sys.on("stat -c %Y /opt/controlclaw/keys/adopted.json", { stdout: "1000\n" });
  sys.on("ps -q firewall", { stdout: "0123456789abcdef\n" });
  sys.on("sh -c date -d", { stdout: "2000\n" });
  const out = io();
  const joined = await adoptFirewall(sys, out, "https://console.example", "");
  assert.equal(joined?.before, true);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").endsWith("restart firewall")));
  assert.match(out.lines.join("\n"), /runs with the console's settings already: not restarted/);
  // Started before it joined: restarted, and said first.
  sys.on("sh -c date -d", { stdout: "500\n" });
  const again = io();
  await adoptFirewall(sys, again, "https://console.example", "");
  assert.ok(sys.calls.some((c) => c.argv.join(" ").endsWith("restart firewall")));
  assert.match(again.lines.join("\n"), /Restarting the firewall/);
});

test("joinedAlready: a firewall that joined this console needs no code again; another console still does", async () => {
  const sys = machine();
  sys.on("cat /opt/controlclaw/keys/adopted.json", { stdout: JSON.stringify({ console_url: "https://console.example", vm_id: "vm_fw" }) });
  assert.equal(await joinedAlready(sys, "https://console.example"), true);
  assert.equal(await joinedAlready(sys, "https://other.example"), false);
});

test("a refused code says why, and nothing restarts", async () => {
  const sys = machine();
  sys.on("mitm-agent adopt", { code: 1, stderr: "mitm-agent adopt: the console refused (401): No waiting code matches." });
  const out = io();
  assert.equal(await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P"), null);
  assert.match(out.lines.join("\n"), /refused \(401\)/);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("restart")));
});

test("install --host: adopt with the firewall's own environment, as controlclaw", () => {
  const argv = adoptArgv("host", "https://c.example", { image: "1.2.3" });
  assert.equal(argv[0], "sh");
  assert.match(argv[2]!, /\. \/opt\/controlclaw\/standalone\/mitm-agent.env/);
  assert.match(argv[2]!, /runuser -u controlclaw -- "\$0" adopt --console "\$1" --install host/);
  assert.deepEqual(argv.slice(3), ["/opt/controlclaw/rust/1.2.3/mitm-agent", "https://c.example"]);
  assert.deepEqual(restartArgv("host", {}), ["systemctl", "restart", "controlclaw-mitmproxy", "controlclaw-mitm-agent"]);
});

test("--console: the code is never taken from the command line, and goes with install, connect or up --all", async () => {
  const sys = machine();
  let out = io();
  assert.equal(await run(["install", "--console", "https://c.example", "--code", "4F7K-92QD-XM3P"], out, sys), 2);
  assert.match(out.lines.join("\n"), /Not on the command line/);
  out = io();
  assert.equal(await run(["doctor", "--console", "https://c.example"], out, sys), 2);
  out = io();
  assert.equal(await run(["up", "--here", "--console", "https://c.example"], out, sys), 2);
  out = io();
  assert.equal(await run(["connect", "--console", "https://c.example"], out, sys), 2);
  assert.match(out.lines.join("\n"), /needs --firewall/);
  out = io();
  assert.equal(await run(["install", "--console", "nope"], out, sys), 2);
});

test("an adopted agent's config names the console, and it restarts", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/agent.json", JSON.stringify({ mode: "unmanaged", agent_id: "agent_1", state_dir: "/home/claw/.local/state/controlclaw", firewall: {} }));
  sys.files.set("/home/claw/.local/state/controlclaw", "");
  sys.modes.set("/home/claw/.local/state/controlclaw", { mode: 0o700, uid: 1000, gid: 1001 });
  const out = io();
  assert.equal(await adoptAgent(sys, out, "https://console.example"), true);
  const file = JSON.parse(sys.files.get("/etc/controlclaw/agent.json")!) as { console: { url: string }; agent_id: string; update_dir: string };
  assert.deepEqual(file.console, { url: "https://console.example" });
  assert.equal(file.agent_id, "agent_1");
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === "systemctl restart controlclaw-agent.service"));
  // Requests go to a folder root owns that only the vm-agent's group writes in, never its own state folder.
  assert.equal(file.update_dir, AGENT_UPDATE_DIR);
  assert.ok(sys.calls.some((c) => c.argv.join(" ") === `install -d -o root -g 1001 -m 0770 ${AGENT_UPDATE_DIR}`));
  assert.match(sys.files.get("/etc/systemd/system/controlclaw-update-agent.path")!, new RegExp(`PathChanged=${AGENT_UPDATE_DIR}/update-request.json`));
  // The release connect installed, in a file root owns; one given by hand is not known.
  assert.ok(sys.files.has(AGENT_VERSION_MARK));
  await adoptAgent(sys, io(), "https://console.example", { vmAgentByHand: true });
  assert.ok(!sys.files.has(AGENT_VERSION_MARK));
});

test("pairing says the agent's mode, under the proof", async () => {
  let sent: { request: string } | null = null;
  const post = async (_url: string, body: unknown) => {
    sent = body as { request: string };
    return { status: 401, json: { error: "no" } };
  };
  await assert.rejects(pair("http://10.77.0.1:8801", "4F7K-92QD-XM3P", { publicKey: "PEM", source: "10.0.0.5", mode: "remote" }, post));
  assert.equal((JSON.parse(sent!.request) as { mode: string }).mode, "remote");
});

test("the update unit runs one update from the request and answers", async () => {
  const units = updaterUnits("agent", "/s", "/usr/bin/node");
  // `%` would be expanded by systemd on the unit's line: a URL with one is not used.
  assert.doesNotMatch(updaterUnits("agent", "/s", "/usr/bin/node", "https://mirror.example/%h/{version}").service, /CONTROLCLAW_RELEASE_URL/);
  assert.match(updaterUnits("agent", "/s", "/usr/bin/node", "https://mirror.example/{version}").service, /CONTROLCLAW_RELEASE_URL=https:\/\/mirror\.example\/\{version\}/);
  assert.match(units.service, /ExecStart=\/usr\/bin\/node \/usr\/local\/lib\/controlclaw\/controlclaw.mjs update --from-request \/s --kind agent/);
  assert.equal(requestedVersion("1.2.3"), "1.2.3");
  assert.equal(requestedVersion("1; rm -rf /"), null);

  const sys = new FakeSys();
  let out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "nope"), 2);
  // No request: nothing to do.
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 0);
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1; rm" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 1);
  const answer = JSON.parse(sys.files.get("/s/update-result.json")!) as { ok: boolean; message: string };
  assert.equal(answer.ok, false);
  assert.ok(!sys.files.has("/s/update-request.json"), "a request is answered once");
  // The installed release not known (a vm-agent given by hand): refused, so no console can go back.
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.2.3" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 1);
  assert.match(out.lines.join("\n"), /release is not known/);
  // Known: never back, and a dev build has no release to update from (said in the answer).
  sys.files.set(AGENT_VERSION_MARK, "1.2.0\n");
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.1.9" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 1);
  assert.match(out.lines.join("\n"), /never goes back/);
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.2.3" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 1);
  // The reason reaches the console, on one line; the journal has the rest.
  assert.match(JSON.parse(sys.files.get("/s/update-result.json")!).message as string, /^The update to 1\.2\.3 failed: .*no release.*\(journalctl -u controlclaw-update-agent has the details\)\.$/);
  assert.equal(JSON.parse(sys.files.get("/s/update-result.json")!).outcome, "failed");
  // The release installed already: done, nothing installed, and said so.
  sys.files.set(AGENT_VERSION_MARK, "1.2.3\n");
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.2.3" }));
  assert.equal(await updateFromRequest(sys, io(), "/s", "agent"), 0);
  assert.deepEqual(
    (({ ok, outcome, message }) => ({ ok, outcome, message }))(JSON.parse(sys.files.get("/s/update-result.json")!)),
    { ok: true, outcome: "current", message: "Already on 1.2.3." },
  );
  sys.files.set(AGENT_VERSION_MARK, "1.2.0\n");
  assert.match(out.lines.join("\n"), /no release/, "the details in the unit's journal");
  // `null` (or a list, a number) names no version: answered, not thrown.
  for (const raw of ["null", "[1]", "7"]) {
    sys.files.set("/s/update-request.json", raw);
    assert.equal(await updateFromRequest(sys, io(), "/s", "agent"), 1);
    assert.ok(!sys.files.has("/s/update-request.json"));
  }
  // A folder under the request's name is never removed with it.
  sys.files.set("/s/update-request.json/", "");
  sys.files.set("/s/update-request.json/keep", "x");
  await updateFromRequest(sys, io(), "/s", "agent");
  assert.ok(sys.files.has("/s/update-request.json/keep"));
  // `latest` (or none) is refused: this CLI's own release may be older than the console's.
  assert.equal(requestedVersion("latest"), null);
  assert.equal(requestedVersion(undefined), null);
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "latest" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 1);
  assert.match(JSON.parse(sys.files.get("/s/update-result.json")!).message as string, /names no release version.*latest is not taken/);
});

const ID = `sha256:${"a".repeat(64)}`;
const signedIds = (async () => Buffer.from(`linux/amd64 ${ID}\nlinux/arm64 ${ID}\nindex sha256:${"b".repeat(64)}\n`)) as unknown as typeof releaseAsset;

test("a firewall update in a container takes only the image the release signs, and keeps it in its record", async () => {
  const sys = machine();
  sys.files.set("/etc/controlclaw/firewall/compose.yaml", '  firewall:\n    image: "ghcr.io/madarco/controlclaw-firewall:1.0.0"\n');
  sys.on("docker image inspect --format {{.Id}}", { stdout: `${ID}\n` });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.2.0" }));
  let out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-docker", signedIds), 0, out.lines.join("\n"));
  assert.match(sys.files.get("/etc/controlclaw/firewall/compose.yaml")!, /image: "ghcr.io\/madarco\/controlclaw-firewall:1.2.0"/);
  assert.equal((JSON.parse(sys.files.get("/etc/controlclaw/firewall.json")!) as { image: string }).image, "ghcr.io/madarco/controlclaw-firewall:1.2.0");

  // The same version again: done, nothing run. An older one: refused.
  sys.calls = [];
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.2.0" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-docker", signedIds), 0);
  assert.match(JSON.parse(sys.files.get("/s/update-result.json")!).message as string, /Already on 1.2.0/);
  assert.ok(!sys.calls.some((c) => c.argv.includes("pull") || c.argv.includes("up")));
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.1.9" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-docker", signedIds), 1);
  assert.match(out.lines.join("\n"), /older than the 1.2.0 installed/);

  // An image whose id the release does not sign is not run.
  sys.on("docker image inspect --format {{.Id}}", { stdout: `sha256:${"c".repeat(64)}\n` });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.3.0" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-docker", signedIds), 1);
  assert.match(out.lines.join("\n"), /which the release does not sign/);
  assert.match(sys.files.get("/etc/controlclaw/firewall/compose.yaml")!, /:1.2.0"/, "unchanged");
  // No signed release (a dev build): refused.
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.3.0" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-docker", (async () => null) as unknown as typeof releaseAsset), 1);
  assert.match(out.lines.join("\n"), /no signed release/);
});

test("the image ids: this architecture's, or the release's index", () => {
  const ids = `linux/amd64 ${ID}\nindex sha256:${"b".repeat(64)}\n`;
  assert.ok(imageIdSigned(ids, ID, "x64"));
  assert.ok(!imageIdSigned(ids, ID, "arm64"));
  assert.ok(imageIdSigned(ids, `sha256:${"b".repeat(64)}`, "arm64"));
  assert.ok(!imageIdSigned(ids, "", "x64"));
});

test("the update unit reads the request and writes its answer without following a link, and never echoes what it did not check", async () => {
  const sys = new FakeSys();
  // A link put where the request is: not read.
  sys.links.set("/s/update-request.json", "/etc/shadow");
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "1.2.0" }));
  let out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 0);
  assert.ok(!sys.files.has("/s/update-result.json"));
  sys.links.clear();
  // A link put where the answer goes: replaced by the file, its target untouched.
  sys.links.set("/s/update-result.json", "/etc/passwd");
  sys.files.set("/etc/passwd", "root:x:0:0");
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "x\nroot::0:0" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "agent"), 1);
  assert.equal(sys.files.get("/etc/passwd"), "root:x:0:0");
  assert.ok(!sys.links.has("/s/update-result.json"));
  const answer = JSON.parse(sys.files.get("/s/update-result.json")!) as { version: string };
  assert.equal(answer.version, "invalid", "the version it was sent is not echoed");
  // An update unit given a release URL carries it; one that is not a plain URL is dropped.
  assert.match(updaterUnits("agent", "/s", "/n", "http://10.0.0.9:8000/{version}").service, /^Environment=CONTROLCLAW_RELEASE_URL=http:\/\/10.0.0.9:8000\/\{version\}$/m);
  assert.ok(!updaterUnits("agent", "/s", "/n", "http://x/\nExecStartPre=/bin/sh").service.includes("Environment="));
});

test("an install --host update runs install.sh with the last install's options", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/firewall.json", JSON.stringify({ version: 1, kind: "host", at: "x", image: "1.0.0", steps: [] }));
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.9.0" }));
  const out = io();
  // Older than the one installed: refused before anything is downloaded.
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.match(out.lines.join("\n"), /older than the 1.0.0 installed/);
  // The call it makes, read from the source (a dev build cannot download a release).
  const src = readFileSync(new URL("./adopt.ts", import.meta.url), "utf8");
  assert.match(src, /"install.sh"\), "--version", version, "--reuse-options", \.\.\.installBaseUrlArgs\(version\)\]/);
});

test("a damaged adopted.json on the firewall is said, not thrown", async () => {
  const sys = machine();
  sys.on("cat /opt/controlclaw/keys/adopted.json", { stdout: "{not json" });
  const out = io();
  assert.equal(await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P"), null);
  assert.match(out.lines.join("\n"), /adopted.json is not JSON/);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("mitm-agent adopt")));
});

test("adopting says the firewall restarted, not that a person must restart it", async () => {
  const sys = machine();
  sys.on("mitm-agent adopt", { stdout: `Adopted by Acme as vm_fw.\nThis firewall's key: ${FP}\nCheck that the console shows the same key, then press This is my machine.\nRestart the firewall to run with the console (/opt/controlclaw/keys/adopted.env).\n` });
  const out = io();
  assert.equal((await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P"))?.fingerprint, FP);
  const text = out.lines.join("\n");
  assert.doesNotMatch(text, /Restart the firewall to run|This firewall's key/, "the caller says the key, once");
  assert.match(text, /Restarted the firewall with the console's settings/);
});

test("a refusal's reason reaches the console on one line, cut short", () => {
  assert.equal(oneLine("a\nb\u001b[31m c", 100), "a b [31m c");
  assert.equal(oneLine("x".repeat(400), 300).length, 300);
});

test("the firewall's own machine: disconnect says what removes the firewall", async () => {
  const sys = machine();
  const out = io();
  assert.equal(await disconnect(sys, out), 0);
  assert.match(out.lines.join("\n"), /this machine runs the firewall, not an agent[\s\S]*Remove this firewall[\s\S]*uninstall --purge/);
});

test("removing the update unit also removes updater.json, which alone tells the firewall there is one", async () => {
  // A container firewall: the file is in its volume, also when uninstall keeps the volume.
  const sys = machine();
  const state = "/var/lib/docker/volumes/controlclaw-firewall_firewall/_data/state";
  sys.files.set(`${state}/updater.json`, "{}");
  sys.files.set("/etc/systemd/system/controlclaw-update-firewall-docker.path", "x");
  sys.files.set("/etc/systemd/system/controlclaw-update-firewall-docker.service", "x");
  await removeUpdater(sys, "firewall-docker");
  assert.ok(!sys.files.has(`${state}/updater.json`));
  assert.ok(!sys.files.has("/etc/systemd/system/controlclaw-update-firewall-docker.path"));
  // install.sh's firewall: its state folder; the file goes even when the unit was removed already.
  const host = new FakeSys();
  host.files.set("/opt/controlclaw/state/updater.json", "{}");
  await removeUpdater(host, "firewall-host");
  assert.ok(!host.files.has("/opt/controlclaw/state/updater.json"));
});

test("an install.sh firewall's update reads the release it runs now, not the one recorded at install --console", async () => {
  const sys = new FakeSys();
  // Recorded as 0.15.0; its owner ran install.sh again to 0.16.0 since.
  sys.files.set("/etc/controlclaw/firewall.json", JSON.stringify({ version: 1, kind: "host", at: "x", image: "0.15.0", script: true, steps: [] }));
  sys.files.set("/opt/controlclaw/standalone/.installed", "");
  sys.files.set("/etc/systemd/system/controlclaw-mitm-agent.service", "x");
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "0.16.0\n" });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.15.1" }));
  let out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.match(out.lines.join("\n"), /older than the 0\.16\.0 installed/);
  // Which release is not clear: refused, never taken as unknown.
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "0.16.0\n0.17.0\n" });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.18.0" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.match(out.lines.join("\n"), /is not clear/);
  assert.ok(!sys.calls.some((c) => c.argv.some((a) => a.endsWith("install.sh"))));
});

test("after an update, the unit's own CLI is the new release's, checked like every asset; never another way", async () => {
  const sys = new FakeSys();
  const asked: string[] = [];
  const file = (async (asset: string) => {
    asked.push(asset);
    return "/tmp/r1/controlclaw-0.15.2.tgz";
  }) as unknown as typeof releaseFile;
  // Not the unit's copy (run by hand), not forward, or a dev build: nothing.
  assert.equal(await refreshUpdaterCli(sys, io(), "0.15.2", { self: "/usr/bin/controlclaw", file, current: "0.15.1" }), false);
  assert.equal(await refreshUpdaterCli(sys, io(), "0.15.1", { self: UPDATER_CLI, file, current: "0.15.1" }), false);
  assert.equal(await refreshUpdaterCli(sys, io(), "0.15.2", { self: UPDATER_CLI, file, current: "0.0.0-dev" }), false);
  assert.deepEqual(asked, []);
  // Written next to the old copy, synced, run once, then renamed over it.
  const opts = { self: UPDATER_CLI, file, current: "0.15.1", node: "/usr/bin/node" };
  sys.on("/usr/bin/node /usr/local/lib/controlclaw/controlclaw.new.mjs --version", { stdout: "0.15.2\n" });
  const out = io();
  assert.equal(await refreshUpdaterCli(sys, out, "0.15.2", opts), true);
  assert.deepEqual(asked, ["controlclaw-0.15.2.tgz"]);
  const next = "/usr/local/lib/controlclaw/controlclaw.new.mjs";
  assert.deepEqual(sys.ran().slice(-6), [
    "tar xzf /tmp/r1/controlclaw-0.15.2.tgz -C /tmp/r1 package/dist/index.js",
    `install -m 0755 /tmp/r1/package/dist/index.js ${next}`,
    `sync -- ${next}`,
    `/usr/bin/node ${next} --version`,
    `mv -f -- ${next} ${UPDATER_CLI}`,
    "sync -- /usr/local/lib/controlclaw",
  ]);
});

test("once the new copy is in place, a folder that cannot be synced is said, not a failure", async () => {
  const sys = new FakeSys();
  const file = (async () => "/tmp/r1/controlclaw-0.15.2.tgz") as unknown as typeof releaseFile;
  sys.on("--version", { stdout: "0.15.2\n" });
  sys.on("sync -- /usr/local/lib/controlclaw", { code: 1, stderr: "EIO" });
  sys.on("sync -- /usr/local/lib/controlclaw/controlclaw.new.mjs", { code: 0 });
  const out = io();
  assert.equal(await refreshUpdaterCli(sys, out, "0.15.2", { self: UPDATER_CLI, file, current: "0.15.1", node: "/usr/bin/node" }), true);
  assert.match(out.lines.join("\n"), /new copy is in place, but its folder could not be synced \(EIO\)/);
  assert.doesNotMatch(out.lines.join("\n"), /keeps controlclaw/);
});

test("a refresh that fails anywhere leaves the unit's old copy as it was", async () => {
  const file = (async () => "/tmp/r1/controlclaw-0.15.2.tgz") as unknown as typeof releaseFile;
  const opts = { self: UPDATER_CLI, file, current: "0.15.1", node: "/usr/bin/node" };
  const next = "/usr/local/lib/controlclaw/controlclaw.new.mjs";
  for (const [step, answer, said] of [
    ["install -m 0755", { code: 1, stderr: "No space left on device" }, /could not write it: No space left on device/],
    ["sync -- /usr/local/lib/controlclaw/controlclaw.new.mjs", { code: 1, stderr: "I/O error" }, /could not sync it/],
    ["--version", { stdout: "" }, /says it is nothing, not 0\.15\.2/],
    ["--version", { stdout: "0.15.1\n" }, /says it is 0\.15\.1, not 0\.15\.2/],
    ["--version", { code: 1, stderr: "SyntaxError" }, /does not run: SyntaxError/],
  ] as const) {
    const sys = new FakeSys();
    sys.files.set(UPDATER_CLI, "the old copy");
    sys.files.set(next, "half written");
    sys.on("--version", { stdout: "0.15.2\n" });
    sys.on(step, answer);
    const bad = io();
    assert.equal(await refreshUpdaterCli(sys, bad, "0.15.2", opts), false, step);
    assert.match(bad.lines.join("\n"), /keeps controlclaw 0\.15\.1/);
    assert.match(bad.lines.join("\n"), said);
    assert.ok(!sys.ran().some((l) => l.startsWith("mv ")), "never moved over the old copy");
    assert.equal(sys.files.get(UPDATER_CLI), "the old copy");
    assert.ok(!sys.files.has(next), "the new one is removed");
  }
});

test("install.sh stopped halfway (two release folders): the running release is its link's, and a retry goes through", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/firewall.json", JSON.stringify({ version: 1, kind: "host", at: "x", image: "0.15.1", script: true, steps: [] }));
  sys.files.set("/opt/controlclaw/standalone/.installed", "");
  sys.files.set("/etc/systemd/system/controlclaw-mitm-agent.service", "x");
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "0.15.1\n0.15.2\n" });
  // install.sh moves the link only near its end: still the release it ran before.
  sys.on("readlink -- /usr/local/bin/mitm-agent", { stdout: "/opt/controlclaw/rust/0.15.1/mitm-agent\n" });
  assert.deepEqual(await scriptFirewall(sys), { release: "0.15.1", folders: 2 });
  // Lower than the running one: refused.
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.15.0" }));
  let out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.match(out.lines.join("\n"), /older than the 0\.15\.1 installed/);
  // The retry of 0.15.2 goes on to install.sh (a dev build stops at the download, said so).
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.15.2" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.match(out.lines.join("\n"), /no release to update from/);
  // Stopped after the link moved: on 0.15.2 by the link, but two folders: installed again, not "Already on".
  sys.on("readlink -- /usr/local/bin/mitm-agent", { stdout: "/opt/controlclaw/rust/0.15.2/mitm-agent\n" });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.15.2" }));
  out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.doesNotMatch(out.lines.join("\n"), /Already on/);
  assert.match(out.lines.join("\n"), /no release to update from/);
  // install and install --console do not take a firewall halfway through a run: the Update finishes it.
  sys.files.set("/c", "");
  const adopt = io();
  assert.equal(await adoptFirewall(sys, adopt, "https://c.example", "4F7K-92QD-XM3P"), null);
  assert.match(adopt.lines.join("\n"), /last run here did not finish/);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("adopt --console")));
  // One folder and the link on it: done already.
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "0.15.2\n" });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.15.2" }));
  assert.equal(await updateFromRequest(sys, io(), "/s", "firewall-host"), 0);
  assert.equal(JSON.parse(sys.files.get("/s/update-result.json")!).outcome, "current");
});

test("a host firewall that runs no release (install.sh --from) is refused, as an agent's unknown release is", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/firewall.json", JSON.stringify({ version: 1, kind: "host", at: "x", image: "x", script: true, steps: [] }));
  sys.files.set("/opt/controlclaw/standalone/.installed", "");
  sys.files.set("/etc/systemd/system/controlclaw-mitm-agent.service", "x");
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "local-0123456789ab\n" });
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "9.9.9" }));
  const out = io();
  assert.equal(await updateFromRequest(sys, out, "/s", "firewall-host"), 1);
  assert.match(out.lines.join("\n"), /runs local-0123456789ab, not a release: update it by hand with install\.sh/);
  assert.ok(!sys.calls.some((c) => c.argv.some((a) => a.endsWith("install.sh"))));
});

test("an update answered by the unit's own copy refreshes it, also when already on that release", async () => {
  const sys = new FakeSys();
  sys.files.set(AGENT_VERSION_MARK, "0.15.2\n");
  sys.files.set("/s/update-request.json", JSON.stringify({ version: "0.15.2" }));
  const asked: string[] = [];
  const file = (async (asset: string) => (asked.push(asset), "/tmp/r2/x.tgz")) as unknown as typeof releaseFile;
  assert.equal(await updateFromRequest(sys, io(), "/s", "agent", undefined, { self: UPDATER_CLI, file, current: "0.15.1" }), 0);
  assert.equal(JSON.parse(sys.files.get("/s/update-result.json")!).outcome, "current", "answered first");
  assert.deepEqual(asked, ["controlclaw-0.15.2.tgz"]);
});

test("install --console on an install.sh firewall: the adopt command runs that release's binary, and WireGuard is not touched", async () => {
  const sys = new FakeSys();
  sys.files.set("/opt/controlclaw/standalone/.installed", "");
  sys.files.set("/etc/systemd/system/controlclaw-mitm-agent.service", "x");
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "0.15.0\n" });
  sys.on("adopt --console", { stdout: `Adopted by Acme as vm_fw.\nThis firewall's key: ${FP}\n` });
  sys.write("/c", "4F7K-92QD-XM3P\n", { mode: 0o600 });
  const out = io();
  assert.equal(await run(["install", "--console", "https://c.example", "--code-file", "/c"], out, sys), 0, out.lines.join("\n"));
  const adopt = sys.calls.find((c) => c.argv.join(" ").includes("adopt --console"))!;
  assert.equal(adopt.argv[3], "/opt/controlclaw/rust/0.15.0/mitm-agent");
  assert.ok(sys.ran().includes("systemctl restart controlclaw-mitmproxy controlclaw-mitm-agent"));
  assert.ok(!sys.ran().some((l) => /wg-quick|cc-wg0|install\.sh/.test(l)));
  assert.equal(out.lines.filter((l) => l.includes(FP)).length, 1, "the key, once");
  // Its owner ran install.sh again to 0.16.0 (the 0.15.0 folder is gone): read from the machine.
  sys.on("ls -1 /opt/controlclaw/rust", { stdout: "0.16.0\n" });
  sys.calls = [];
  assert.equal((await adoptFirewall(sys, io(), "https://other.example", "4F7K-92QD-XM3P"))?.fingerprint, FP);
  assert.equal(sys.calls.find((c) => c.argv.join(" ").includes("adopt --console"))!.argv[3], "/opt/controlclaw/rust/0.16.0/mitm-agent");
});

test("an install.sh firewall removed with its own install.sh is forgotten, with the update unit", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/firewall.json", JSON.stringify({ version: 1, kind: "host", at: "x", image: "0.15.0", script: true, steps: [] }));
  sys.files.set("/etc/systemd/system/controlclaw-update-firewall-host.path", "x");
  sys.files.set("/etc/systemd/system/controlclaw-update-firewall-host.service", "x");
  // install.sh --uninstall took the marker's unit away. A read changes nothing...
  assert.equal(await firewallHere(sys), null);
  assert.ok(sys.files.has("/etc/controlclaw/firewall.json"));
  // ...install and uninstall forget it, and say so.
  const said: string[] = [];
  assert.equal(await firewallHere(sys, { forget: true, say: (l) => said.push(l) }), null);
  assert.match(said.join(""), /is gone: forgot it/);
  assert.ok(!sys.files.has("/etc/controlclaw/firewall.json"));
  assert.ok(!sys.files.has("/etc/systemd/system/controlclaw-update-firewall-host.path"));
  // So install starts over instead of saying it is installed already.
  const out = io();
  await run(["install", "--host"], out, sys);
  assert.doesNotMatch(out.lines.join("\n"), /installed already/);
});

test("connect --console on a machine connected already: the console's part and the update unit again, no pairing, the vm-agent's release kept", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/controlclaw/connect.json", JSON.stringify({ version: 1, mode: "remote", at: "x", user: null, firewall: { url: "http://fw:8801" }, ca: "/etc/controlclaw/ca.crt", steps: [] }));
  sys.files.set("/etc/controlclaw/agent.json", JSON.stringify({ mode: "unmanaged", agent_id: "agent_1", state_dir: "/var/lib/cc", firewall: {} }));
  sys.files.set("/var/lib/cc", "");
  sys.modes.set("/var/lib/cc", { mode: 0o700, uid: 1000, gid: 1001 });
  sys.files.set(AGENT_VERSION_MARK, "0.15.0\n");
  const out = io();
  assert.equal(await run(["connect", "--console", "https://console.example"], out, sys), 0, out.lines.join("\n"));
  assert.match(out.lines.join("\n"), /Connected already: setting up the console's part again, with no pairing/);
  assert.ok(sys.files.has("/etc/systemd/system/controlclaw-update-agent.path"));
  assert.equal(sys.files.get(AGENT_VERSION_MARK), "0.15.0\n", "what the vm-agent runs stays as recorded");
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("/pair")));
  // A vm-agent whose release was never recorded: learned from the release (`learnVmAgentRelease`);
  // a dev build has none to compare with, so it is not guessed, said, and the run fails.
  sys.files.delete(AGENT_VERSION_MARK);
  const none = io();
  assert.equal(await run(["connect", "--console", "https://console.example"], none, sys), 1);
  assert.ok(!sys.files.has(AGENT_VERSION_MARK));
  assert.match(none.lines.join("\n"), /not a release, so the vm-agent's release cannot be checked/);
  // Pairing flags here would be dropped: refused instead.
  const stray = io();
  assert.equal(await run(["connect", "--console", "https://console.example", "--mode", "remote", "--code-file", "/x"], stray, sys), 2);
  assert.match(stray.lines.join("\n"), /takes no --code-file, --mode/);
  // Not connected: --firewall is still needed.
  const bare = new FakeSys();
  assert.equal(await run(["connect", "--console", "https://console.example"], io(), bare), 2);
});

test("a vm-agent connected without --console gets its release recorded from the signed sums, across series, and is never replaced (F1)", async () => {
  const sys = new FakeSys();
  sys.files.set(VM_AGENT_BIN, "ELF");
  sys.on(`sha256sum -- ${VM_AGENT_BIN}`, { stdout: `${"b".repeat(64)}  ${VM_AGENT_BIN}\n` });
  // Published: 0.15.0 to 0.15.3, then 0.16.0 and 0.16.1. This vm-agent is 0.15.1's.
  const published = new Set(["0.15.0", "0.15.1", "0.15.2", "0.15.3", "0.16.0", "0.16.1"]);
  const asked: string[] = [];
  const sums = async (o: { version?: string } = {}) => {
    asked.push(o.version!);
    if (!published.has(o.version!)) throw new Error(`Could not download https://x/v${o.version}/SHA256SUMS (HTTP 404).`);
    return new Map([["vm-agent-x86_64-linux-musl", o.version === "0.15.1" ? "b".repeat(64) : "a".repeat(64)]]);
  };
  const out = io();
  assert.equal(await learnVmAgentRelease(sys, out, sums, "0.15.2", "x64"), true);
  assert.deepEqual(asked, ["0.15.2", "0.15.1"], "this release first, then back in the series");
  assert.equal(sys.files.get(AGENT_VERSION_MARK), "0.15.1\n", "the release it really runs");
  assert.ok(!sys.ran().some((l) => l.startsWith("install ")), "nothing installed or replaced");
  assert.match(out.lines.join("\n"), /is the one of controlclaw 0.15.1: recorded/);
  // A CLI of the next minor series still finds it: down its own series, then up the 0.15 series.
  sys.files.delete(AGENT_VERSION_MARK);
  asked.length = 0;
  assert.equal(await learnVmAgentRelease(sys, io(), sums, "0.16.1", "x64"), true);
  assert.deepEqual(asked, ["0.16.1", "0.16.0", "0.15.0", "0.15.1"]);
  assert.equal(sys.files.get(AGENT_VERSION_MARK), "0.15.1\n");
  // And one of the next major, with no 1.x minor below it.
  sys.files.delete(AGENT_VERSION_MARK);
  published.add("1.0.0");
  asked.length = 0;
  assert.equal(await learnVmAgentRelease(sys, io(), sums, "1.0.0", "x64"), true);
  assert.deepEqual(asked, ["1.0.0", "0.15.0", "0.15.1"]);
  // None of them (given by hand): not recorded, said as no release in the range.
  sys.files.delete(AGENT_VERSION_MARK);
  const none = io();
  assert.equal(await learnVmAgentRelease(sys, none, async (o = {}) => { if (!published.has(o.version!)) throw new Error("Could not download x (HTTP 404)."); return new Map([["vm-agent-x86_64-linux-musl", "c".repeat(64)]]); }, "0.16.1", "x64"), false);
  assert.ok(!sys.files.has(AGENT_VERSION_MARK));
  assert.match(none.lines.join("\n"), /No release from 0.15.0 to 0.16.1 has this vm-agent \(6 checked\): it was given by hand or built from source/);
  // Nothing could be read (no network): said as such, not as "given by hand".
  const offline = io();
  assert.equal(await learnVmAgentRelease(sys, offline, async () => { throw new Error("Could not download x (fetch failed)."); }, "0.15.2", "x64"), false);
  assert.match(offline.lines.join("\n"), /could not be checked: no release from 0.15.0 to 0.15.2 could be read \(0.15.2: Could not download x \(fetch failed\)\)/);
  // No way out: the lookup stops after a few unreadable releases instead of waiting on each.
  let tries = 0;
  const stuck = io();
  assert.equal(await learnVmAgentRelease(sys, stuck, async () => { tries++; throw new Error("Could not download x (fetch failed)."); }, "0.16.1", "x64"), false);
  assert.equal(tries, 3);
  // A skipped patch number does not hide the ones after it.
  sys.on(`sha256sum -- ${VM_AGENT_BIN}`, { stdout: `${"d".repeat(64)}  ${VM_AGENT_BIN}\n` });
  const gappy = new Set(["0.15.0", "0.15.1", "0.15.3", "0.16.0"]);
  assert.equal(await learnVmAgentRelease(sys, io(), async (o = {}) => { if (!gappy.has(o.version!)) throw new Error("Could not download x (HTTP 404)."); return new Map([["vm-agent-x86_64-linux-musl", o.version === "0.15.3" ? "d".repeat(64) : "a".repeat(64)]]); }, "0.16.0", "x64"), true);
  assert.equal(sys.files.get(AGENT_VERSION_MARK), "0.15.3\n");
  sys.files.delete(AGENT_VERSION_MARK);
  sys.on(`sha256sum -- ${VM_AGENT_BIN}`, { stdout: `${"b".repeat(64)}  ${VM_AGENT_BIN}\n` });
  // A release that cannot be read is skipped; one that can still answers.
  const some = io();
  assert.equal(await learnVmAgentRelease(sys, some, async (o = {}) => { if (o.version === "0.15.2") throw new Error("Could not download x (fetch failed)."); return sums(o); }, "0.15.2", "x64"), true);
  assert.equal(sys.files.get(AGENT_VERSION_MARK), "0.15.1\n");
  // No vm-agent where connect puts it: nothing to record.
  sys.files.delete(AGENT_VERSION_MARK);
  sys.files.delete(VM_AGENT_BIN);
  const missing = io();
  assert.equal(await learnVmAgentRelease(sys, missing, sums, "0.15.2", "x64"), false);
  assert.match(missing.lines.join("\n"), /No vm-agent at \/usr\/local\/bin\/controlclaw-vm-agent/);
});

test("the update unit's copy never goes back: a newer one there stays (F8)", async () => {
  const sys = new FakeSys();
  sys.files.set("/usr/lib/node_modules/controlclaw/dist/index.js", "0.15.1");
  sys.files.set(UPDATER_CLI, "0.15.2");
  sys.on(`/usr/bin/node ${UPDATER_CLI} --version`, { stdout: "0.15.2\n" });
  const out = io();
  assert.equal(await installUpdater(sys, out, "agent", "/s", { self: "/usr/lib/node_modules/controlclaw/dist/index.js", current: "0.15.1", node: "/usr/bin/node" }), true);
  assert.ok(!sys.ran().some((l) => l.startsWith("install -D")), "the newer copy is not replaced");
  assert.match(out.lines.join("\n"), /keeps its controlclaw 0.15.2: newer than this one \(0.15.1\)/);
  assert.equal(await newerUnitCli(sys, "/usr/bin/node", "0.15.2"), null, "the same release: replaced as before");
  assert.equal(await newerUnitCli(sys, "/usr/bin/node", "0.15.3"), null);
  // A dev or pre-release build never puts itself over a release copy (review finding 4).
  sys.on(`/usr/bin/node ${UPDATER_CLI} --version`, { stdout: "0.15.1\n" });
  assert.equal(await newerUnitCli(sys, "/usr/bin/node", "0.0.0-dev"), "0.15.1");
  assert.equal(await newerUnitCli(sys, "/usr/bin/node", "0.16.0-rc.1"), "0.15.1");
  const dev = io();
  sys.calls = [];
  await installUpdater(sys, dev, "agent", "/s", { self: "/usr/lib/node_modules/controlclaw/dist/index.js", current: "0.0.0-dev", node: "/usr/bin/node" });
  assert.ok(!sys.ran().some((l) => l.startsWith("install -D")));
  assert.match(dev.lines.join("\n"), /keeps its controlclaw 0.15.1: this build \(0.0.0-dev\) is not a release/);
  // A copy that says it is a pre-release, or does not run: replaced, even by a dev build.
  sys.on(`/usr/bin/node ${UPDATER_CLI} --version`, { stdout: "0.16.0-rc.1\n" });
  assert.equal(await newerUnitCli(sys, "/usr/bin/node", "0.0.0-dev"), null);
  sys.on(`/usr/bin/node ${UPDATER_CLI} --version`, { code: 1, stderr: "SyntaxError" });
  assert.equal(await newerUnitCli(sys, "/usr/bin/node", "0.0.0-dev"), null);
  // An older copy, or one that does not run: replaced.
  sys.on(`/usr/bin/node ${UPDATER_CLI} --version`, { stdout: "0.15.0\n" });
  await installUpdater(sys, io(), "agent", "/s", { self: "/usr/lib/node_modules/controlclaw/dist/index.js", current: "0.15.1", node: "/usr/bin/node" });
  assert.ok(sys.ran().some((l) => l.startsWith(`install -D -m 0755 /usr/lib/node_modules/controlclaw/dist/index.js ${UPDATER_CLI}`)));
});

test("an OpenClaw next to a firewall that joined a console reports to it, also without --console, on a machine not connected yet (F1)", async () => {
  const sys = machine();
  sys.on("cat /opt/controlclaw/keys/adopted.json", { stdout: JSON.stringify({ console_url: "https://console.example/", vm_id: "vm_fw" }) });
  // Normalized: the address as the firewall stored it, with a trailing slash, is the same console.
  assert.equal(await joinedAlready(sys, "https://console.example"), true);
  // Connected already: plain connect goes on as before (here: it finds no OpenClaw to resume), and
  // does not set up the console's part on its own.
  sys.files.set("/etc/controlclaw/connect.json", JSON.stringify({ version: 1, mode: "docker", at: "x", user: null, firewall: { url: "http://127.0.0.1:8801" }, ca: "/etc/controlclaw/ca.crt", steps: [] }));
  const connected = io();
  await run(["connect"], connected, sys);
  assert.doesNotMatch(connected.lines.join("\n"), /joined the console at|Connected already: setting up the console's part/);
  // Not connected: the console is used, and said.
  sys.files.delete("/etc/controlclaw/connect.json");
  const fresh = io();
  await run(["connect"], fresh, sys);
  assert.match(fresh.lines.join("\n"), /The firewall on this machine joined the console at https:\/\/console.example: this agent reports to it too/);
  // Without root: as 0.15.1 did, with a line saying what to run (review finding 9).
  // (A user's own firewall, installed without sudo: its record in the user's config folder.)
  (sys as unknown as { euid: number }).euid = 1000;
  sys.env.HOME = "/home/u";
  sys.files.set("/home/u/.config/controlclaw/firewall.json", JSON.stringify(RECORD));
  const user = io();
  await run(["connect"], user, sys);
  assert.match(user.lines.join("\n"), /Without sudo this agent does not report to it[\s\S]*run this again with sudo/);
  assert.doesNotMatch(user.lines.join("\n"), /this agent reports to it too/);
  // A firewall that joined no console: nothing changes for connect.
  const alone = new FakeSys();
  alone.files.set("/etc/controlclaw/firewall.json", JSON.stringify(RECORD));
  assert.equal(await joinedAlready(alone, "https://console.example"), false);
});

test("removing the agent's update unit also removes its last answer, so a new pairing here does not show it as its own", async () => {
  const sys = new FakeSys();
  sys.files.set("/etc/systemd/system/controlclaw-update-agent.path", "x");
  sys.files.set("/etc/systemd/system/controlclaw-update-agent.service", "x");
  sys.files.set(`${AGENT_UPDATE_DIR}/updater.json`, "{}");
  sys.files.set(`${AGENT_UPDATE_DIR}/update-result.json`, '{"version":"0.15.1","ok":true}');
  await removeUpdater(sys, "agent");
  assert.ok(!sys.files.has(`${AGENT_UPDATE_DIR}/update-result.json`));
  assert.ok(!sys.files.has(`${AGENT_UPDATE_DIR}/updater.json`));
});

test("an install.sh firewall is left running only when both its units are active and started after it joined (review finding 5)", async () => {
  const host = { kind: "host" as const };
  const sys = new FakeSys();
  sys.on("stat -c %Y /opt/controlclaw/keys/adopted.json", { stdout: "1000\n" });
  sys.on("systemctl show -p ActiveEnterTimestamp --value controlclaw-mitm-agent", { stdout: "Thu 2026-12-03 18:00:00 UTC\n" });
  sys.on("systemctl show -p ActiveEnterTimestamp --value controlclaw-mitmproxy", { stdout: "Thu 2026-12-03 17:00:00 UTC\n" });
  sys.on("date -d Thu 2026-12-03 18:00:00 UTC +%s", { stdout: "3000\n" });
  sys.on("date -d Thu 2026-12-03 17:00:00 UTC +%s", { stdout: "2000\n" });
  sys.on("systemctl is-active --quiet", { code: 0 });
  assert.equal(await startedSinceJoin(sys, host), true);
  // The older start counts: the proxy started before the join.
  sys.on("date -d Thu 2026-12-03 17:00:00 UTC +%s", { stdout: "500\n" });
  assert.equal(await startedSinceJoin(sys, host), false);
  sys.on("date -d Thu 2026-12-03 17:00:00 UTC +%s", { stdout: "2000\n" });
  // A stopped or failed unit keeps its last time: not running, so it is (re)started.
  sys.on("systemctl is-active --quiet", { code: 3 });
  assert.equal(await startedSinceJoin(sys, host), false);
  sys.on("systemctl is-active --quiet", { code: 0 });
  // One unit down is enough: each is asked on its own (with two, is-active exits 0 when one is up).
  sys.on("systemctl is-active --quiet controlclaw-mitmproxy", { code: 3 });
  assert.equal(await startedSinceJoin(sys, host), false);
  sys.on("systemctl is-active --quiet controlclaw-mitmproxy", { code: 0 });
  assert.equal(await startedSinceJoin(sys, host), true);
  // Never started since a reboot: no time, never "today's midnight".
  sys.on("systemctl show -p ActiveEnterTimestamp --value controlclaw-mitmproxy", { stdout: "\n" });
  assert.equal(await startedSinceJoin(sys, host), false);
  assert.ok(!sys.ran().some((l) => l === "date -d  +%s"));
});

test("an update unit that did not start leaves no updater.json, also not one from an earlier run; one that did gets it (review 899)", async () => {
  const sys = new FakeSys();
  sys.files.set("/s/updater.json", '{"kind":"agent"}');
  sys.on("systemctl enable --now", { code: 1, stderr: "Failed to enable unit" });
  const out = io();
  assert.equal(await installUpdater(sys, out, "agent", "/s", { self: "/usr/lib/node_modules/controlclaw/dist/index.js", current: "0.15.2", node: "/usr/bin/node" }), false);
  assert.match(out.lines.join("\n"), /The update unit did not start: Failed to enable unit/);
  assert.ok(!sys.files.has("/s/updater.json"));
  sys.on("systemctl enable --now", { code: 0 });
  assert.equal(await installUpdater(sys, io(), "agent", "/s", { self: "/usr/lib/node_modules/controlclaw/dist/index.js", current: "0.15.2", node: "/usr/bin/node" }), true);
  assert.ok(sys.files.has("/s/updater.json"));
});
