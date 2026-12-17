/**
 * Every command the console shows for machines you run is pasted into a root shell: each one must
 * parse as a whole (`bash -n`), with and without the firewall's address, and no placeholder may
 * carry a quote or a shell character (REVIEW-890 #2). Matched with PR 888 at 86146b926.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/adopted-commands"
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { agentHereCommand, agentHereView, agentUpdateFixCommand, CLI_INSTALL_COMMAND, connectCommandFor, FIREWALL_ADDRESS_PLACEHOLDER, installCommandFor } from "./adopted";

const CONSOLES = ["https://controlclaw.com", "http://localhost:3000", "https://console.example.internal:8443"];
const FIREWALLS = [null, "http://203.0.113.24:8801", "http://fw.example.com:8801", "http://[2a01:4f8::1]:8801"];

function every(): string[] {
  const out = [CLI_INSTALL_COMMAND];
  for (const url of CONSOLES) {
    out.push(installCommandFor(url), agentHereCommand(url), agentUpdateFixCommand(url));
    for (const install of ["docker", "host", null] as const) out.push(...agentHereView(install, url).commands);
    for (const fw of FIREWALLS) out.push(connectCommandFor(fw, url));
  }
  return out;
}

test("every command parses in bash, as one complete command", () => {
  for (const command of every()) {
    const r = spawnSync("bash", ["-n", "-c", command], { encoding: "utf8" });
    assert.equal(r.status, 0, `${command}\n${r.stderr}`);
    // One command: no redirection, pipe, list, substitution or comment hiding in it.
    assert.doesNotMatch(command, /[<>|;&`$#'"\\(){}]/, command);
  }
});

test("the placeholder is plain letters and dashes", () => {
  assert.match(FIREWALL_ADDRESS_PLACEHOLDER, /^[A-Z-]+$/);
  assert.match(connectCommandFor(null, CONSOLES[0]!), /--firewall http:\/\/FIREWALL-ADDRESS:8801 /);
});

test("sudo where CLI 0.15.1 needs root, and no loopback pairing (PR 888)", () => {
  for (const command of every()) assert.match(command, /^sudo /, command);
  for (const command of every()) assert.doesNotMatch(command, /127\.0\.0\.1|localhost:8801/, command);
  assert.match(connectCommandFor(null, CONSOLES[0]!), /--mode remote/);
});

test("the firewall's machine: no code; not supported beside an install.sh firewall", () => {
  assert.deepEqual(agentHereView("host", CONSOLES[0]!).commands, []);
  assert.equal(agentHereView("host", CONSOLES[0]!).supported, false);
  assert.match(agentHereView("host", CONSOLES[0]!).line, /cannot pair/);
  assert.equal(agentHereView("docker", CONSOLES[0]!).supported, true);
  assert.match(agentHereView("docker", CONSOLES[0]!).line, /with no code/);
  // Not known how the firewall is installed: no commands, since they could start a second firewall.
  assert.equal(agentHereView(null, CONSOLES[0]!).supported, false);
  assert.deepEqual(agentHereView(undefined, CONSOLES[0]!).commands, []);
});

test("every agent command carries --console, so the agent gets its update unit (F1)", () => {
  for (const url of CONSOLES) {
    assert.deepEqual(agentHereView("docker", url).commands, [`sudo controlclaw up --all --console ${url}`]);
    assert.equal(agentUpdateFixCommand(url), `sudo controlclaw connect --console ${url}`);
    for (const fw of FIREWALLS) assert.match(connectCommandFor(fw, url), new RegExp(` --console ${url.replace(/[.]/g, "\\.")} `));
  }
  // No console address known: no command, rather than one without --console.
  assert.deepEqual(agentHereView("docker", "").commands, []);
  assert.equal(agentHereView("docker", "").supported, true, "still the Docker line");
});
