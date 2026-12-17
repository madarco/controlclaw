/**
 * The SSH connection's folder fails closed (the review of PR 889, finding 3): the `docker` CLI's
 * PATH holds only the wrapper and a link to docker, and a wrapper that cannot run is refused with
 * its own sentence. Needs `ssh` and `docker` on the machine; skipped without them.
 *
 * Run as is, then on Linux with /tmp mounted noexec:
 *   sudo unshare -m sh -c 'mount -t tmpfs -o noexec,mode=1777 tmpfs /tmp && \
 *     su <user> -c "cd apps/saas && CC_TEST_TMP_NOEXEC=1 node scripts/run-tests.mjs unit \"app/(vm)/lib/docker/ssh-wrapper\""'
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DockerHostError, sshTarget } from "./docker-target.server";
import { sweepSshFolders } from "./ssh-folders.server";

const has = (p: string) => {
  try {
    execFileSync("sh", ["-c", `command -v ${p}`]);
    return true;
  } catch {
    return false;
  }
};
const tools = has("ssh") && has("docker");
const HOST_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB1ItOsxxGafNo99NQ8TkTnMOsSgNSEg+JwJ4fwLfig5";
const target = () => sshTarget({ address: "127.0.0.1", port: 1, user: "nobody", privateKey: "not a key", hostKey: HOST_KEY });

test("the docker CLI finds only the wrapper's ssh and a link to docker", { skip: !tools || process.env.CC_TEST_TMP_NOEXEC === "1" }, async () => {
  const t = await target();
  try {
    // docker runs from the folder's PATH alone (`--version` needs no daemon).
    const v = await t.run(["--version"]);
    assert.equal(v.code, 0, v.stderr);
    // A call that needs the server goes through the wrapper, with the pinned key and nothing else:
    // nobody listens on port 1, so ssh fails, and says so.
    const r = await t.run(["info"], { timeoutMs: 20_000 });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /refused|connect|ssh/i);
  } finally {
    await t.close();
  }
});

test("a wrapper on a noexec mount is refused with its own sentence", { skip: !tools || process.env.CC_TEST_TMP_NOEXEC !== "1" }, async () => {
  const before = readdirSync("/tmp").filter((n) => n.startsWith("cc-docker-")).length;
  await assert.rejects(target(), (e: unknown) => e instanceof DockerHostError && /noexec/.test(e.message) && /CC_DOCKER_SSH_DIR/.test(e.message));
  // Nothing left behind, the key included.
  assert.equal(readdirSync("/tmp").filter((n) => n.startsWith("cc-docker-")).length, before);
  // And with the folder moved to a mount that runs programs, it works.
  const dir = mkdtempSync(join(homedir(), ".cc-ssh-test-"));
  process.env.CC_DOCKER_SSH_DIR = dir;
  try {
    const t = await target();
    assert.equal((await t.run(["--version"])).code, 0);
    await t.close();
  } finally {
    delete process.env.CC_DOCKER_SSH_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the start-up sweep removes this user's leftover folders only", () => {
  const parent = mkdtempSync(join(homedir(), ".cc-sweep-test-"));
  try {
    mkdirSync(join(parent, "cc-docker-old1"));
    writeFileSync(join(parent, "cc-docker-old1", "key"), "x");
    // A process that is gone (pid 2^22 + 1 is above Linux's default pid_max), and one that lives.
    mkdirSync(join(parent, "cc-docker-4194305-abc"));
    mkdirSync(join(parent, `cc-docker-${process.ppid}-def`));
    mkdirSync(join(parent, "other"));
    writeFileSync(join(parent, "cc-docker-file"), "not a folder");
    assert.equal(sweepSshFolders(parent), 2);
    assert.deepEqual(readdirSync(parent).sort(), ["cc-docker-file", `cc-docker-${process.ppid}-def`, "other"].sort());
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
