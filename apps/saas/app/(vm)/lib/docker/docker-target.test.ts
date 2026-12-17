/**
 * Unit tests for reaching a Docker host (docs/plans/docker-provider.md §5): the SSH files, host
 * keys, versions, free subnets and the error words.
 * Run: node scripts/run-tests.mjs unit "app/(vm)/lib/docker"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pagesProblemOf } from "./docker-hosts.types";
import {
  HOST_KEY_ALIAS,
  describeFailure,
  fingerprint,
  fingerprintCommand,
  freeSubnetPairs,
  knownHostsLine,
  overlaps,
  parseHostKey,
  pickHostKey,
  setupLines,
  sshConfig,
  sshDockerHost,
  sshWrapper,
  versionAtLeast,
} from "./docker-target";
import { addSshHostSchema, trustHostKeySchema } from "./docker-hosts.schema";

// Made with ssh-keygen; the fingerprint is what `ssh-keygen -lf` printed for it.
const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB1ItOsxxGafNo99NQ8TkTnMOsSgNSEg+JwJ4fwLfig5";
const ED_FP = "SHA256:7nHgwGfQP679jfiKnE6msE/ke8PhfFc8YNyR9yza2Hk";

test("the fingerprint is the one ssh-keygen prints", () => {
  assert.equal(fingerprint(ED), ED_FP);
  assert.equal(fingerprint(`${ED} a comment`), ED_FP);
  assert.throws(() => fingerprint("not a key"));
});

test("a host key whose blob names another type is not taken", () => {
  assert.deepEqual(parseHostKey(ED), { type: "ssh-ed25519", key: ED.split(" ")[1] });
  const lying = `ssh-rsa ${ED.split(" ")[1]}`;
  assert.equal(parseHostKey(lying), null);
  assert.equal(parseHostKey("ssh-ed25519 !!!notbase64"), null);
});

test("keyscan output: ed25519 is picked, comments and other lines are skipped", () => {
  const out = ["# example.com:22 SSH-2.0-OpenSSH_9.6", "example.com garbage", `example.com ${ED}`, ""].join("\n");
  assert.equal(pickHostKey(out)?.type, "ssh-ed25519");
  assert.equal(pickHostKey("# nothing\n"), null);
});

test("known_hosts pins the key under the alias, whatever the address", () => {
  assert.equal(knownHostsLine(` ${ED} \n`), `${HOST_KEY_ALIAS} ${ED}\n`);
  const config = sshConfig("/tmp/cc-docker-x");
  for (const line of [
    `HostKeyAlias ${HOST_KEY_ALIAS}`,
    "StrictHostKeyChecking yes",
    "BatchMode yes",
    "IdentitiesOnly yes",
    "GlobalKnownHostsFile /dev/null",
    "UserKnownHostsFile /tmp/cc-docker-x/known_hosts",
    "ControlPath /tmp/cc-docker-x/cm-%C",
    "ConnectTimeout 10",
    "ForwardAgent no",
  ]) {
    assert.ok(config.includes(`  ${line}\n`), line);
  }
});

test("the ssh wrapper quotes its paths", () => {
  assert.equal(sshWrapper("/tmp/a b", "/usr/bin/ssh"), `#!/bin/sh\nexec '/usr/bin/ssh' -F '/tmp/a b/config' "$@"\n`);
});

test("DOCKER_HOST for a server", () => {
  assert.equal(sshDockerHost({ address: "agents.example.com", port: 22, user: "controlclaw" }), "ssh://controlclaw@agents.example.com:22");
  assert.equal(sshDockerHost({ address: "2001:db8::1", port: 2222, user: "cc" }), "ssh://cc@[2001:db8::1]:2222");
});

test("the setup lines: the user unlocked in the docker group, the key forced to dial-stdio", () => {
  const [useradd, key] = setupLines({ user: "controlclaw", publicKey: `${ED} controlclaw-console-abc` });
  assert.equal(useradd, "sudo useradd -m -G docker -p '*' controlclaw");
  assert.ok(key.startsWith(`echo 'restrict,command="docker system dial-stdio" ${ED} controlclaw-console-abc' | sudo -H -u controlclaw sh -c '`));
  assert.ok(key.includes(">> ~/.ssh/authorized_keys"));
});

test("the fingerprint command names the key's file", () => {
  assert.equal(fingerprintCommand("ssh-ed25519"), "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub");
  assert.equal(fingerprintCommand("ecdsa-sha2-nistp256"), "ssh-keygen -lf /etc/ssh/ssh_host_ecdsa_key.pub");
  assert.equal(fingerprintCommand("ssh-rsa"), "ssh-keygen -lf /etc/ssh/ssh_host_rsa_key.pub");
});

test("versions", () => {
  assert.ok(versionAtLeast("29.1.3", "28.0.0"));
  assert.ok(versionAtLeast("28.0.0", "28.0.0"));
  assert.ok(!versionAtLeast("27.5.1", "28.0.0"));
  assert.ok(versionAtLeast("2.40.3+ds1-0ubuntu1~24.04.1", "2.24.4"));
  assert.ok(versionAtLeast("v2.24.4", "2.24.4"));
  assert.ok(!versionAtLeast("2.24.3", "2.24.4"));
  assert.ok(!versionAtLeast("", "2.24.4"));
});

test("subnets: overlap, and free pairs around what the host uses", () => {
  assert.ok(overlaps("172.31.0.0/16", "172.31.20.0/24"));
  assert.ok(!overlaps("172.17.0.0/16", "172.31.20.0/24"));
  assert.ok(!overlaps("fd00::/64", "172.31.20.0/24"));
  const all = freeSubnetPairs([]);
  assert.equal(all.length, 120);
  assert.deepEqual(all[0], ["172.31.16.0/24", "172.31.17.0/24"]);
  const used = freeSubnetPairs(["172.31.16.0/24", "172.31.18.0/23", "172.17.0.0/16"]);
  assert.deepEqual(used[0], ["172.31.17.0/24", "172.31.20.0/24"]);
  assert.equal(freeSubnetPairs(["172.31.0.0/16"]).length, 0);
});

test("failures become sentences, and unknown ones are left to the caller", () => {
  const ssh = { kind: "ssh" as const, address: "agents.example.com" };
  assert.match(describeFailure("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@", ssh)!, /changed since it was trusted/);
  assert.match(describeFailure("Host key verification failed.", ssh)!, /changed since it was trusted/);
  assert.match(describeFailure("controlclaw@agents.example.com: Permission denied (publickey).", ssh)!, /refused the console's SSH key/);
  assert.match(describeFailure("ssh: connect to host agents.example.com port 22: Connection refused", ssh)!, /refused the connection/);
  assert.match(describeFailure("permission denied while trying to connect to the Docker daemon socket", { kind: "local" })!, /docker group/);
  assert.match(describeFailure("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", { kind: "local" })!, /not running on this machine/);
  assert.match(describeFailure("failed to connect to the docker API at unix:///x.sock; check if the path is correct and if the daemon is running: dial unix /x.sock: connect: no such file or directory", { kind: "local" })!, /no Docker on this machine/);
  assert.equal(describeFailure("something else entirely", ssh), null);
});

test("the add form refuses root, a port in the address and a URL", () => {
  assert.equal(addSshHostSchema.parse({ name: "a", address: "agents.example.com" }).user, "controlclaw");
  assert.equal(addSshHostSchema.parse({ name: "a", address: "10.0.0.5", port: "2222" }).port, 2222);
  assert.equal(addSshHostSchema.safeParse({ name: "a", address: "agents.example.com", user: "root" }).success, false);
  assert.equal(addSshHostSchema.safeParse({ name: "a", address: "agents.example.com:22" }).success, false);
  assert.equal(addSshHostSchema.safeParse({ name: "a", address: "ssh://agents.example.com" }).success, false);
  assert.equal(addSshHostSchema.safeParse({ name: "a", address: "-oProxyCommand=x" }).success, false);
  assert.equal(addSshHostSchema.safeParse({ name: "a", address: "agents.example.com", user: "-x" }).success, false);
  assert.equal(trustHostKeySchema.safeParse({ id: "h", fingerprint: ED_FP }).success, true);
  assert.equal(trustHostKeySchema.safeParse({ id: "h", fingerprint: "MD5:aa" }).success, false);
});

test("how the page shows a server: brackets for IPv6, no port 22", async () => {
  const { sshWhere } = await import("./docker-target");
  assert.equal(sshWhere({ address: "agents.example.com", port: 22, user: "cc" }), "ssh://cc@agents.example.com");
  assert.equal(sshWhere({ address: "2001:db8::1", port: 2222, user: "cc" }), "ssh://cc@[2001:db8::1]:2222");
  assert.equal(addSshHostSchema.parse({ name: "a", address: "Agents.Example.COM" }).address, "agents.example.com");
});

test("subnets the server gives are read strictly", () => {
  assert.ok(!overlaps("172.31.20.0/33", "172.31.20.0/24"));
  assert.ok(!overlaps("172.31.20.0/x", "172.31.20.0/24"));
  assert.ok(!overlaps("300.31.20.0/24", "172.31.20.0/24"));
  assert.ok(overlaps("172.31.20.7", "172.31.20.0/24"));
  assert.ok(overlaps("0.0.0.0/0", "172.31.20.0/24"));
});

test("the add form: digits for the port, one line for the name, no link-local address", () => {
  const ok = { name: "a", address: "agents.example.com" };
  for (const port of [true, "2e2", "0x16", [22], 0, 70000, "22a"]) {
    assert.equal(addSshHostSchema.safeParse({ ...ok, port }).success, false, String(port));
  }
  assert.equal(addSshHostSchema.parse({ ...ok, port: "2222" }).port, 2222);
  assert.equal(addSshHostSchema.parse({ ...ok, port: 22 }).port, 22);
  assert.equal(addSshHostSchema.safeParse({ ...ok, name: "a\nb" }).success, false);
  for (const address of ["169.254.169.254", "0.0.0.0", "224.0.0.1", "fe80::1", "::"]) {
    assert.equal(addSshHostSchema.safeParse({ ...ok, address }).success, false, address);
  }
  assert.equal(addSshHostSchema.safeParse({ ...ok, address: "127.0.0.1" }).success, true);
  // Other spellings of the metadata address, which ssh would resolve with inet_aton.
  for (const address of ["2852039166", "0xa9fea9fe", "169.254.43518", "::ffff:a9fe:a9fe", "::ffff:169.254.169.254", "::169.254.169.254"]) {
    assert.equal(addSshHostSchema.safeParse({ ...ok, address }).success, false, address);
  }
  // Hostnames that start like an IPv6 prefix are hostnames.
  for (const address of ["feature-box.example.com", "ffm.lan", "fe80-host.internal", "ff01.example.org", "2001:db8::1"]) {
    assert.equal(addSshHostSchema.safeParse({ ...ok, address }).success, true, address);
  }
});

// pagesProblemOf: the front proxy's port, as the card, the welcome page and the agent page read it.
test("a Docker host's pages problem is read from its check", () => {
  assert.equal(pagesProblemOf(null), null);
  assert.equal(pagesProblemOf({}), null, "never tried");
  assert.equal(pagesProblemOf({ pages: { ok: true, problem: null, at: "x" } }), null);
  assert.equal(pagesProblemOf({ pages: { ok: false, problem: "Port 443 is taken.", at: "x" } }), "Port 443 is taken.");
});
