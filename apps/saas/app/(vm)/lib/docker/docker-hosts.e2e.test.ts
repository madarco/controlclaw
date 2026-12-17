/**
 * DB-backed tests for Docker hosts (docs/plans/docker-provider.md §5): adding them, what the page
 * sees (never the private key), the organization scope, trusting a key only with the fingerprint a
 * new scan shows, and a check of a host that cannot be reached.
 * Run: node scripts/run-tests.mjs db "app/(vm)/lib/docker"
 *
 * Needs `ssh-keygen` (to make the console's key). With `DOCKER_E2E_SSH=127.0.0.1:2222` and an sshd
 * there, the trust test also runs against it.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { inArray, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { dockerHost } from "@/lib/db/schema/docker-host";
import { decryptSecret } from "@/lib/secrets-crypto";
import {
  addLocalHost,
  addSshHost,
  checkDockerHost,
  listDockerHosts,
  removeDockerHost,
  scanDockerHostKey,
  trustDockerHostKey,
} from "./docker-hosts.server";
import { DockerHostError } from "./docker-target.server";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

const orgs: string[] = [];
async function freshOrg(): Promise<string> {
  const id = `docker-${cuid()}`;
  await db.insert(organization).values({ id, name: `Docker ${id.slice(-6)}`, slug: id, createdAt: new Date() });
  orgs.push(id);
  return id;
}

async function main() {
  console.log("Docker hosts");
  // The test needs a key to keep the console's SSH keys with; a throwaway one when the env has none.
  if (!process.env.SECRETS_ENCRYPTION_KEY) process.env.SECRETS_ENCRYPTION_KEY = randomBytes(32).toString("base64");

  await check("without SECRETS_ENCRYPTION_KEY a server is refused with a sentence, before any key is made", async () => {
    const org = await freshOrg();
    const saved = process.env.SECRETS_ENCRYPTION_KEY;
    delete process.env.SECRETS_ENCRYPTION_KEY;
    try {
      await assert.rejects(() => addSshHost(org, null as unknown as string, { name: "No key", address: "10.0.0.11" }), /no SECRETS_ENCRYPTION_KEY/);
    } finally {
      process.env.SECRETS_ENCRYPTION_KEY = saved;
    }
    assert.equal((await listDockerHosts(org)).length, 0);
  });

  await check("this machine: one per organization", async () => {
    const org = await freshOrg();
    const h = await addLocalHost(org, null as unknown as string);
    assert.equal(h.kind, "local");
    assert.equal(h.setup.length, 0);
    await assert.rejects(() => addLocalHost(org, null as unknown as string), DockerHostError);
  });

  await check("a server: the key is made, kept encrypted, and only the public half is shown", async () => {
    const org = await freshOrg();
    const h = await addSshHost(org, null as unknown as string, { name: "Agents", address: "agents.example.com" });
    assert.equal(h.user, "controlclaw");
    assert.equal(h.port, 22);
    assert.match(h.publicKey ?? "", /^ssh-ed25519 \S+ controlclaw-console-/);
    assert.equal(h.hostKey, null);
    assert.equal(h.setup.length, 2);
    assert.ok(h.setup[1].includes(h.publicKey!));
    assert.ok(!JSON.stringify(h).includes("PRIVATE KEY"));
    const [row] = await db.select().from(dockerHost).where(eq(dockerHost.id, h.id));
    assert.ok(!row.keyCiphertext!.includes("PRIVATE KEY"));
    const plain = decryptSecret({ ciphertext: row.keyCiphertext!, iv: row.keyIv!, authTag: row.keyAuthTag! });
    assert.match(plain, /BEGIN OPENSSH PRIVATE KEY/);
    await assert.rejects(() => addSshHost(org, null as unknown as string, { name: "Again", address: "agents.example.com" }), /on the list already/);
  });

  await check("another organization neither sees nor changes a host", async () => {
    const a = await freshOrg();
    const b = await freshOrg();
    const h = await addSshHost(a, null as unknown as string, { name: "A's", address: "10.0.0.9" });
    assert.equal((await listDockerHosts(b)).length, 0);
    await assert.rejects(() => removeDockerHost(b, h.id), DockerHostError);
    await assert.rejects(() => checkDockerHost(b, h.id), DockerHostError);
    await assert.rejects(() => trustDockerHostKey(b, null as unknown as string, h.id, "SHA256:AZOVqNaXRpvqRtxws1udsVfwhbyMZADATkFVzyNXVJc"), DockerHostError);
    assert.equal((await listDockerHosts(a)).length, 1);
  });

  await check("a server with no trusted key is not connected to", async () => {
    const org = await freshOrg();
    const h = await addSshHost(org, null as unknown as string, { name: "New", address: "10.0.0.10" });
    await assert.rejects(() => checkDockerHost(org, h.id), /Trust the server's SSH key first/);
  });

  await check("this machine with no Docker there: the check keeps a sentence", async () => {
    const org = await freshOrg();
    const h = await addLocalHost(org, null as unknown as string);
    const saved = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = "unix:///nonexistent/docker.sock";
    try {
      const checked = await checkDockerHost(org, h.id);
      assert.equal(checked.lastCheck?.ok, false);
      assert.ok(checked.lastCheck?.problem && checked.lastCheck.problem.length > 10, checked.lastCheck?.problem ?? "no problem");
      assert.ok(checked.lastCheckedAt);
    } finally {
      if (saved === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = saved;
    }
  });

  const sshd = process.env.DOCKER_E2E_SSH;
  if (sshd) {
    await check(`trusting a key at ${sshd}: only the fingerprint a new scan shows`, async () => {
      const [address, port] = sshd.split(":");
      const org = await freshOrg();
      const h = await addSshHost(org, null as unknown as string, { name: "Local sshd", address, port: Number(port) });
      const scan = await scanDockerHostKey(org, h.id);
      assert.equal(scan.trusted, "none");
      await assert.rejects(() => trustDockerHostKey(org, null as unknown as string, h.id, "SHA256:AZOVqNaXRpvqRtxws1udsVfwhbyMZADATkFVzyNXVJd"), /another key/);
      const trusted = await trustDockerHostKey(org, null as unknown as string, h.id, scan.fingerprint);
      assert.equal(trusted.hostKey?.fingerprint, scan.fingerprint);
      assert.equal((await scanDockerHostKey(org, h.id)).trusted, "same");
    });
  } else {
    console.log("  (skipped: trusting a key, no DOCKER_E2E_SSH)");
  }

  await db.delete(organization).where(inArray(organization.id, orgs));
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
