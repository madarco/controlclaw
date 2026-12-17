/**
 * DB-backed integration test for the mitm control-plane endpoints (Part 4).
 * Run: npx tsx "app/(mitm)/lib/store.e2e.test.ts"  (needs the local Postgres on :5434)
 *
 * Exercises the REAL route handlers + real DB + real box-JWT auth:
 *   - opaque store POST/GET with strict version-increment (rollback protection)
 *   - egress-rules pull shaped for the proxy
 *   - unauthenticated requests are rejected
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { egressRule, mitmStore } from "@/lib/db/schema/mitm";
import { eq } from "drizzle-orm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET as storeGET, POST as storePOST } from "@/app/(vm)/api/vm-agent/store/route";
import { GET as rulesGET } from "@/app/(vm)/api/vm-agent/egress-rules/route";
import { GET as identitiesGET } from "@/app/(vm)/api/vm-agent/identities/route";

let ORG = "";
let fails = 0;
const ok = (m: string) => console.log(`  ✅ ${m}`);
const bad = (m: string, e?: unknown) => {
  fails++;
  console.log(`  ❌ ${m}${e ? ` — ${(e as Error).message}` : ""}`);
};
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    ok(name);
  } catch (e) {
    bad(name, e);
  }
}

const keys = generateEd25519Keypair();
const vmId = cuid();
const ocKeys = generateEd25519Keypair();
const ocVmId = cuid();

function req(method: string, body?: unknown, token?: string): Request {
  return new Request("http://x/api/vm-agent/store", {
    method,
    headers: token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
}
const record = (version: number) => ({
  alg: "AES-256-GCM",
  version,
  salt: "c2FsdA==",
  payload_box: { nonce: "bm9uY2U=", ct: "Y2lwaGVy" },
  payload_user: { nonce: "bm9uY2U=", ct: "Y2lwaGVy" },
});

async function main() {
  ORG = await createThrowawayOrg("store");
  console.log(`== setup: temp vm row under ${ORG} ==`);
  await db.insert(vm).values({
    id: vmId,
    organizationId: ORG,
    name: "mitm-e2e-box",
    provider: "hetzner",
    status: "running",
    // Only a mitm box may access the store (it holds the box key); see store/route.ts.
    role: "mitm",
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    vmPublicKey: keys.publicKey,
  });
  await db.delete(mitmStore).where(eq(mitmStore.organizationId, ORG));
  const token = await signJwt({ vmId }, keys.privateKey);

  await check("POST v1 accepted", async () => {
    const res = await storePOST(req("POST", record(1), token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).version, 1);
  });

  await check("GET returns stored record", async () => {
    const res = await storeGET(req("GET", undefined, token));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).version, 1);
  });

  await check("POST v1 again rejected (rollback protection, 409)", async () => {
    const res = await storePOST(req("POST", record(1), token));
    assert.equal(res.status, 409);
  });

  await check("POST v3 (skip) rejected", async () => {
    const res = await storePOST(req("POST", record(3), token));
    assert.equal(res.status, 409);
  });

  await check("POST v2 accepted", async () => {
    const res = await storePOST(req("POST", record(2), token));
    assert.equal(res.status, 200);
  });

  await check("unauthenticated GET rejected (401)", async () => {
    const res = await storeGET(req("GET"));
    assert.equal(res.status, 401);
  });

  // A compromised OpenClaw box must not read or overwrite the encrypted store.
  await db.insert(vm).values({
    id: ocVmId, organizationId: ORG, name: "oc-e2e-box", provider: "hetzner",
    status: "running", role: "openclaw", ramGb: 4, zone: "eu", serverType: "cx23",
    privateIp: "10.0.0.7",
    vmPublicKey: ocKeys.publicKey,
  });
  const ocToken = await signJwt({ vmId: ocVmId }, ocKeys.privateKey);

  await check("non-mitm box cannot GET the store (403)", async () => {
    const res = await storeGET(req("GET", undefined, ocToken));
    assert.equal(res.status, 403);
  });

  await check("non-mitm box cannot POST the store (403)", async () => {
    const res = await storePOST(req("POST", record(3), ocToken));
    assert.equal(res.status, 403);
  });

  console.log("== egress-rules pull ==");
  const ruleId = cuid();
  await db.insert(egressRule).values({
    id: ruleId,
    organizationId: ORG,
    name: "block-evil-e2e",
    matchDomain: "blocked.test",
    effect: "block",
    priority: 10,
    enabled: true,
  });

  // A `tunnel` (uninspected) rule with a match_port — proxy-shaped pull must carry both through.
  const tunnelId = cuid();
  await db.insert(egressRule).values({
    id: tunnelId,
    organizationId: ORG,
    name: "tunnel-db-e2e",
    matchDomain: "10.9.9.9",
    matchPort: 5432,
    effect: "tunnel",
    priority: 5,
    enabled: true,
  });

  await check("egress-rules returns proxy-shaped JSON", async () => {
    const res = await rulesGET(
      new Request("http://x/api/vm-agent/egress-rules", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    const found = body.rules.find((r: { match_domain: string }) => r.match_domain === "blocked.test");
    assert.ok(found, "rule present");
    assert.equal(found.effect, "block");
    assert.equal(found.priority, 10);
    assert.equal(found.id, ruleId, "the id, which the firewall puts on the records the rule decided");
  });

  await check("egress-rules carries the tunnel effect + match_port", async () => {
    const res = await rulesGET(
      new Request("http://x/api/vm-agent/egress-rules", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    const body = await res.json();
    const tun = body.rules.find(
      (r: { match_domain: string; effect: string }) => r.effect === "tunnel",
    );
    assert.ok(tun, "tunnel rule present");
    assert.equal(tun.match_domain, "10.9.9.9");
    assert.equal(tun.match_port, 5432);
  });

  console.log("== identities pull (P8.1) ==");
  const identReq = (token?: string) =>
    new Request("http://x/api/vm-agent/identities", {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });

  await check("mitm box gets the org's ip→vm identity map", async () => {
    const res = await identitiesGET(identReq(token));
    assert.equal(res.status, 200);
    const body = await res.json();
    const ent = body.identities.find((i: { vm_id: string }) => i.vm_id === ocVmId);
    assert.ok(ent, "openclaw box present in identities");
    assert.equal(ent.private_ip, "10.0.0.7");
    // The mitm box itself is role=mitm → not an openclaw identity.
    assert.ok(!body.identities.some((i: { vm_id: string }) => i.vm_id === vmId), "mitm box excluded");
  });

  await check("the org's brain is in the map too, and says it is a brain (docs/plans/gbrain.md §6)", async () => {
    // Its traffic needs a vm_id for its model key and its rules; `role` is what keeps the firewall
    // from doing agent things (channels, recovery, the kill reconcile) to it.
    const brainId = cuid();
    await db.insert(vm).values({
      id: brainId,
      organizationId: ORG,
      name: `brain-${brainId.slice(0, 8)}`,
      provider: "hetzner",
      status: "running",
      role: "gbrain",
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      privateIp: "10.0.0.9",
    });
    try {
      const body = await (await identitiesGET(identReq(token))).json();
      const brainEnt = body.identities.find((i: { vm_id: string }) => i.vm_id === brainId);
      assert.ok(brainEnt, "the brain is missing from the identity map");
      assert.equal(brainEnt.role, "gbrain");
      assert.equal(brainEnt.private_ip, "10.0.0.9");
      assert.equal(body.identities.find((i: { vm_id: string }) => i.vm_id === ocVmId)?.role, "openclaw");
    } finally {
      await db.delete(vm).where(eq(vm.id, brainId));
    }
  });

  await check("non-mitm box cannot read identities (403)", async () => {
    const res = await identitiesGET(identReq(ocToken));
    assert.equal(res.status, 403);
  });

  await check("unauthenticated identities rejected (401)", async () => {
    const res = await identitiesGET(identReq());
    assert.equal(res.status, 401);
  });

  console.log("== teardown ==");
  await db.delete(egressRule).where(eq(egressRule.id, tunnelId));
  await db.delete(egressRule).where(eq(egressRule.id, ruleId));
  await db.delete(mitmStore).where(eq(mitmStore.organizationId, ORG));
  await db.delete(vm).where(eq(vm.id, ocVmId));
  await db.delete(vm).where(eq(vm.id, vmId));

  console.log(fails === 0 ? "\n🎉 STORE/RULES E2E PASSED" : `\n💥 ${fails} failed`);
  await deleteThrowawayOrg(ORG);
  process.exit(fails);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
