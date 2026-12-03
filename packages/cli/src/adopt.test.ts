import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { AGENT_UPDATE_DIR, AGENT_VERSION_MARK, adoptAgent, adoptArgv, adoptFirewall, consoleOrigin, imageIdSigned, joinedAlready, requestedVersion, restartArgv, updateFromRequest, updaterUnits } from "./adopt.js";
import type { releaseAsset } from "./release.js";
import { run } from "./cli.js";
import { pair } from "./pair.js";
import type { Io } from "./commands.js";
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
  const fp = await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P");
  assert.equal(fp, FP);
  const adopt = sys.calls.find((c) => c.argv.join(" ").includes("mitm-agent adopt"))!;
  assert.deepEqual(adopt.argv.slice(-10, -3), ["exec", "-T", "-u", "controlclaw", "firewall", "sh", "-c"]);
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
  const fp = await adoptFirewall(sys, out, "https://console.example", "4F7K-92QD-XM3P");
  assert.match(fp ?? "", /^[0-9a-f]{4}( [0-9a-f]{4}){7}$/);
  assert.ok(!sys.calls.some((c) => c.argv.join(" ").includes("mitm-agent adopt")));
  assert.ok(sys.calls.some((c) => c.argv.join(" ").endsWith("restart firewall")));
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
  assert.match(JSON.parse(sys.files.get("/s/update-result.json")!).message as string, /failed\. Its log on the machine says why/);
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
