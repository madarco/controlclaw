/**
 * DB-backed integration test for the CA handoff (Part — CA handoff).
 * Run: npx tsx "app/(vm)/lib/ca-handoff.e2e.test.ts"  (needs Postgres on :5434)
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { eq } from "drizzle-orm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET as caGET, POST as caPOST } from "@/app/(vm)/api/vm-agent/ca/route";
import { GET as configGET } from "@/app/(vm)/api/vm-agent/config/route";

let ORG = "";
const FAKE_CA = "-----BEGIN CERTIFICATE-----\nMIIByyTEST\n-----END CERTIFICATE-----\n";

/** Detached Ed25519 signature over `msg` (base64), as the mitm-agent produces it on-box. */
function signDetached(msg: string, privateKeyPem: string): string {
  return crypto.sign(null, Buffer.from(msg, "utf8"), crypto.createPrivateKey(privateKeyPem)).toString("base64");
}
let fails = 0;
const ok = (m: string) => console.log(`  ✅ ${m}`);
const bad = (m: string, e?: unknown) => { fails++; console.log(`  ❌ ${m}${e ? ` — ${(e as Error).message}` : ""}`); };
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); ok(name); } catch (e) { bad(name, e); }
}

const mitmKeys = generateEd25519Keypair();
const ocKeys = generateEd25519Keypair();
const mitmId = cuid();
const ocId = cuid();

function bearer(path: string, method: string, token: string, body?: unknown): Request {
  return new Request(`http://x${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function main() {
  ORG = await createThrowawayOrg("ca");
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: "mitm-ca-e2e", provider: "hetzner", status: "running",
      role: "mitm", ramGb: 4, zone: "eu", serverType: "cx23", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey },
    { id: ocId, organizationId: ORG, name: "oc-ca-e2e", provider: "hetzner", status: "running",
      role: "openclaw", ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: ocKeys.publicKey },
  ]);
  await db.insert(vmConfig).values({ id: cuid(), vmId: ocId });

  const mitmTok = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const ocTok = await signJwt({ vmId: ocId }, ocKeys.privateKey);

  const caSig = signDetached(FAKE_CA, mitmKeys.privateKey);

  await check("non-mitm box cannot publish a CA (403)", async () => {
    const res = await caPOST(bearer("/api/vm-agent/ca", "POST", ocTok, { ca_cert: FAKE_CA, ca_sig: caSig }));
    assert.equal(res.status, 403);
  });

  await check("CA without a signature is rejected (400)", async () => {
    const res = await caPOST(bearer("/api/vm-agent/ca", "POST", mitmTok, { ca_cert: FAKE_CA }));
    assert.equal(res.status, 400);
  });

  await check("mitm box publishes its signed CA (200, stored)", async () => {
    const res = await caPOST(bearer("/api/vm-agent/ca", "POST", mitmTok, { ca_cert: FAKE_CA, ca_sig: caSig }));
    assert.equal(res.status, 200);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, mitmId), columns: { mitmCaCert: true, mitmCaSig: true } });
    assert.ok(row?.mitmCaCert?.includes("BEGIN CERTIFICATE"));
    assert.equal(row?.mitmCaSig, caSig);
  });

  await check("non-PEM body rejected (400)", async () => {
    const res = await caPOST(bearer("/api/vm-agent/ca", "POST", mitmTok, { ca_cert: "nope", ca_sig: caSig }));
    assert.equal(res.status, 400);
  });

  await check("OpenClaw box reads the org mitm CA + sig + pubkey + private IP", async () => {
    const res = await caGET(bearer("/api/vm-agent/ca", "GET", ocTok));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.caCert.includes("BEGIN CERTIFICATE"));
    assert.equal(body.caSig, caSig);
    assert.equal(body.pubKey, mitmKeys.publicKey);
    assert.equal(body.privateIp, "10.0.0.2");
  });

  await check("published CA signature verifies against the mitm public key", async () => {
    const res = await caGET(bearer("/api/vm-agent/ca", "GET", ocTok));
    const body = await res.json();
    const verified = crypto.verify(
      null,
      Buffer.from(body.caCert, "utf8"),
      crypto.createPublicKey(body.pubKey),
      Buffer.from(body.caSig, "base64"),
    );
    assert.equal(verified, true);
  });

  await check("config endpoint surfaces mitm { caCert, caSig, pubKey, privateIp }", async () => {
    const res = await configGET(bearer("/api/vm-agent/config", "GET", ocTok));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.mitm?.caCert?.includes("BEGIN CERTIFICATE"));
    assert.equal(body.mitm?.caSig, caSig);
    assert.equal(body.mitm?.pubKey, mitmKeys.publicKey);
    assert.equal(body.mitm?.privateIp, "10.0.0.2");
  });

  await check("unauthenticated CA GET rejected (401)", async () => {
    const res = await caGET(new Request("http://x/api/vm-agent/ca"));
    assert.equal(res.status, 401);
  });

  await db.delete(vmConfig).where(eq(vmConfig.vmId, ocId));
  await db.delete(vm).where(eq(vm.id, ocId));
  await db.delete(vm).where(eq(vm.id, mitmId));

  console.log(fails === 0 ? "\n🎉 CA HANDOFF E2E PASSED" : `\n💥 ${fails} failed`);
  await deleteThrowawayOrg(ORG);
  process.exit(fails);
}

main().catch((e) => { console.error(e); process.exit(1); });
