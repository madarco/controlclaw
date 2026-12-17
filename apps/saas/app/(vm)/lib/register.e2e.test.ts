/**
 * DB-backed integration test for on-box keygen + TOFU public-key registration.
 * Run: npx tsx "app/(vm)/lib/register.e2e.test.ts"  (needs Postgres on :5434)
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { vm } from "@/lib/db/schema/vm";
import { eq } from "drizzle-orm";
import { generateEd25519Keypair, generateBootstrapToken } from "@/app/(vm)/lib/crypto";
import { POST as registerPOST } from "@/app/(vm)/api/vm-agent/register/route";

const ORG = "test-org";
let fails = 0;
const ok = (m: string) => console.log(`  ✅ ${m}`);
const bad = (m: string, e?: unknown) => { fails++; console.log(`  ❌ ${m}${e ? ` — ${(e as Error).message}` : ""}`); };
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); ok(name); } catch (e) { bad(name, e); }
}

function req(token: string | null, body: unknown): Request {
  return new Request("http://x/api/vm-agent/register", {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function freshVm(opts: { ttlMs?: number } = {}) {
  const id = cuid();
  const boot = generateBootstrapToken(opts.ttlMs ?? 60_000);
  await db.insert(vm).values({
    id, organizationId: ORG, name: "reg-e2e", provider: "hetzner", status: "creating",
    role: "openclaw", ramGb: 4, zone: "eu", serverType: "cx23",
    vmPublicKey: null, vmPrivateKey: null,
    bootstrapTokenHash: boot.hash, bootstrapTokenExpiresAt: boot.expiresAt,
  });
  return { id, token: boot.token };
}

async function main() {
  await check("bad token is rejected (401)", async () => {
    const { id } = await freshVm();
    const keys = generateEd25519Keypair();
    const res = await registerPOST(req("deadbeef", { vm_id: id, public_key: keys.publicKey }));
    assert.equal(res.status, 401);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { vmPublicKey: true } });
    assert.equal(row?.vmPublicKey, null);
    await db.delete(vm).where(eq(vm.id, id));
  });

  await check("valid token registers the pubkey + consumes the token", async () => {
    const { id, token } = await freshVm();
    const keys = generateEd25519Keypair();
    const res = await registerPOST(req(token, { vm_id: id, public_key: keys.publicKey }));
    assert.equal(res.status, 200);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, id) });
    assert.equal(row?.vmPublicKey?.trim(), keys.publicKey.trim());
    assert.equal(row?.bootstrapTokenHash, null); // consumed
    await db.delete(vm).where(eq(vm.id, id));
  });

  await check("re-register with the SAME key is idempotent (200)", async () => {
    const { id, token } = await freshVm();
    const keys = generateEd25519Keypair();
    await registerPOST(req(token, { vm_id: id, public_key: keys.publicKey }));
    // Token already consumed; a retry with the same key must still succeed.
    const res = await registerPOST(req(token, { vm_id: id, public_key: keys.publicKey }));
    assert.equal(res.status, 200);
    await db.delete(vm).where(eq(vm.id, id));
  });

  await check("re-register with a DIFFERENT key is refused (409 — no silent swap)", async () => {
    const { id, token } = await freshVm();
    const keys = generateEd25519Keypair();
    await registerPOST(req(token, { vm_id: id, public_key: keys.publicKey }));
    const attacker = generateEd25519Keypair();
    const res = await registerPOST(req(token, { vm_id: id, public_key: attacker.publicKey }));
    assert.equal(res.status, 409);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { vmPublicKey: true } });
    assert.equal(row?.vmPublicKey?.trim(), keys.publicKey.trim()); // unchanged
    await db.delete(vm).where(eq(vm.id, id));
  });

  await check("expired token is rejected (401)", async () => {
    const { id, token } = await freshVm({ ttlMs: -1000 }); // already expired
    const keys = generateEd25519Keypair();
    const res = await registerPOST(req(token, { vm_id: id, public_key: keys.publicKey }));
    assert.equal(res.status, 401);
    await db.delete(vm).where(eq(vm.id, id));
  });

  await check("missing bootstrap token header is rejected (401)", async () => {
    const { id } = await freshVm();
    const keys = generateEd25519Keypair();
    const res = await registerPOST(req(null, { vm_id: id, public_key: keys.publicKey }));
    assert.equal(res.status, 401);
    await db.delete(vm).where(eq(vm.id, id));
  });

  console.log(fails === 0 ? "\n🎉 REGISTER E2E PASSED" : `\n💥 ${fails} failed`);
  process.exit(fails);
}

main().catch((e) => { console.error(e); process.exit(1); });
