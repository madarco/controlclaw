import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { orgBackupSettings } from "@/lib/db/schema/backups";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { readyPoolPair as pair, readyPoolBox as box, readyPoolConfig as config, readyPoolSettings as settings, readyPoolEvent as event } from "@/lib/db/schema/ready-pool";
import { initializeReadyPool } from "./ready-pool-store";
import { advancePoolClaim } from "./ready-pool.server";
import { POOL_CLAIM_TIMEOUT_MS, poolLabels } from "./ready-pool";
const environment = `dev-fallback-${cuid()}`;
Object.assign(process.env, { READY_POOL_ENVIRONMENT: environment, READY_POOL_TEST_IMAGE: "9876",
  DEV_SECURED_ANSIBLE_REPO: "https://pool-test.invalid/repo", DEV_SECURED_ANSIBLE_BRANCH: "test",
  CONTROLCLAW_HCLOUD_TOKEN: "stub", ENABLE_DISK_ENCRYPTION: "true", ENABLE_MITM_PROVISIONING: "true" });
const commit = "a".repeat(40), originalFetch = globalThis.fetch;
const orgs: string[] = [];
let scenario = "", pairId = "", coldFailure = false, nextServer = 987700, creates = 0;
const servers = new Map<number, any>();
globalThis.fetch = (async (input, init) => {
  const url = new URL(String(input)), method = init?.method ?? "GET", path = url.pathname;
  if (path.endsWith("/info/refs")) return new Response(`${commit}\trefs/heads/test\n`);
  if (path === "/v1/images/9876") return Response.json({ image: { id: 9876, status: "available", labels: {
    "cc-env": environment, "cc-pool-test-image": "true", "cc-ansible-commit": scenario === "image" ? "b".repeat(40) : commit,
  } } });
  if (path === "/v1/images") return Response.json({ images: [{ id: 9876 }] });
  if (path === "/v1/networks" && method === "POST") return Response.json({ network: { id: 987699 } });
  if (path === "/v1/servers" && method === "POST") {
    creates++;
    if (coldFailure) throw new Error("cold create unavailable");
    const body = JSON.parse(String(init?.body));
    const server = { id: ++nextServer, labels: body.labels, status: "running",
      public_net: { ipv4: { ip: "192.0.2.2" } }, private_net: [{ network: 987699, ip: creates % 2 ? "10.0.0.2" : "10.0.0.3" }] };
    servers.set(server.id, server); return Response.json({ server });
  }
  if (["/v1/servers", "/v1/networks", "/v1/firewalls"].includes(path) && method === "GET") {
    assert.ok(url.searchParams.get("label_selector")?.includes(`cc-env==${environment}`));
    return Response.json({ [path.split("/").at(-1)!]: [] });
  }
  if (path === "/v1/networks/987699" && method === "DELETE") return new Response(null, { status: 204 });
  const match = path.match(/^\/v1\/servers\/(\d+)$/);
  if (match) {
    const id = Number(match[1]);
    if (servers.has(id)) return Response.json({ server: servers.get(id) });
    if (scenario === "provider") return Response.json({ error: { code: "forbidden", message: "denied" } }, { status: 403 });
    if (scenario === "timeout") return Response.json({ server: { id, labels: poolLabels(environment, pairId) } });
    return Response.json({ error: { code: "not_found", message: "gone" } }, { status: 404 });
  }
  throw new Error(`Unexpected request: ${method} ${path}`);
}) as typeof fetch;
async function main() {
  try {
    assert.equal(POOL_CLAIM_TIMEOUT_MS, 180_000);
    await initializeReadyPool();
    const cfg = await db.query.readyPoolConfig.findFirst({ where: and(eq(config.environment, environment), eq(config.size, "small"), eq(config.location, "nbg1")) });
    for (scenario of ["gone", "provider", "image", "timeout"]) {
      const organizationId = await createThrowawayOrg("pool-fallback"); orgs.push(organizationId);
      await db.insert(orgBackupSettings).values({ organizationId, recoveryPublicKey: "test-recovery-public" });
      const agent = cuid(), firewall = cuid(), name = `test-${cuid()}`;
      pairId = cuid();
      await db.insert(pair).values({ id: pairId, environment, configId: cfg!.id, size: "small", location: "nbg1", state: "claimed",
        organizationId, agentVmId: agent, firewallVmId: firewall, handoffEnabled: true, networkId: 987698,
        generation: 1, imageId: 9876, ansibleCommit: commit, ansibleRepo: process.env.DEV_SECURED_ANSIBLE_REPO!, ansibleBranch: "test",
        claimedAt: new Date(Date.now() - (scenario === "timeout" ? POOL_CLAIM_TIMEOUT_MS + 1 : 0)),
        claimInput: { name }, expiresAt: new Date(Date.now() + 3600_000) });
      for (const [id, role, serverId] of [[agent, "openclaw", 987600], [firewall, "mitm", 987601]] as const) {
        await db.insert(vm).values({ id, organizationId, name: role === "openclaw" ? name : `p-${id}`, role, provider: "hetzner",
          status: "initializing", secured: true, ramGb: 4, zone: "eu", internalZone: "nbg1", serverType: "cx23", hetznerServerId: serverId,
          transportName: `p-${id}`, diskTangThumbprint: "retired-key", diskUnlockIdentity: "retired-unlock", diskUnlockFingerprint: "retired-fingerprint", diskState: "unlocked" });
        await db.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: { displayName: "keep this config" } });
        await db.insert(box).values({ id, pairId, environment, role, serverId, tokenExpiresAt: new Date(Date.now() + 3600_000) });
      }
      const dependent = cuid();
      await db.insert(agentUpdateChange).values({ id: dependent, organizationId, vmId: agent, summary: "preserve this reference" });
      const originalConfig = await db.query.vmConfig.findFirst({ where: eq(vmConfig.vmId, agent) });
      if (scenario === "gone") {
        coldFailure = true;
        await assert.rejects(() => advancePoolClaim(pairId));
        assert.ok(await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, dependent) }), "failed cold creates keep foreign keys");
        assert.equal((await db.query.vmConfig.findFirst({ where: eq(vmConfig.vmId, agent) }))!.id, originalConfig!.id);
        coldFailure = false;
      }
      assert.equal(await advancePoolClaim(pairId), true);
      const unit = await db.query.readyPoolPair.findFirst({ where: eq(pair.id, pairId) });
      assert.equal(unit!.state, "active");
      assert.equal(unit!.error, ({ gone: "pool_server_missing", provider: "provider_forbidden", image: "pool_image_changed", timeout: "pool_claim_timeout" } as Record<string, string>)[scenario]);
      const kept = await db.query.vm.findFirst({ where: eq(vm.id, agent) });
      assert.equal(kept!.id, agent); assert.equal(kept!.status, "initializing");
      assert.equal(kept!.transportName, null); assert.equal(kept!.diskTangThumbprint, null);
      assert.equal(kept!.diskUnlockIdentity, null); assert.equal(kept!.diskUnlockFingerprint, null);
      assert.ok(kept!.hetznerServerId! > 987700);
      assert.ok(await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, dependent) }));
      assert.deepEqual(await db.query.vmConfig.findFirst({ where: eq(vmConfig.vmId, agent) }), originalConfig);
      console.log(`pool fallback: ${scenario}, same VM/config/dependent rows preserved`);
      await db.delete(pair).where(eq(pair.id, pairId));
    }
  } finally {
    globalThis.fetch = originalFetch;
    await db.delete(event).where(eq(event.environment, environment));
    await db.delete(pair).where(eq(pair.environment, environment));
    await db.delete(config).where(eq(config.environment, environment));
    await db.delete(settings).where(eq(settings.environment, environment));
    for (const id of orgs) await deleteThrowawayOrg(id);
    await pool.end();
  }
}
main().catch(e => { console.error(e); process.exit(1); });
