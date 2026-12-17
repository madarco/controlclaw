/**
 * DB-backed test for the organization's FIRST recovery key: the one saved before the org has a
 * firewall, so its first agent (and that agent's firewall) can be built on encrypted disks.
 *
 * What it proves, end to end against the real heartbeat route:
 *   - a new org is told it needs a key, and the create path refuses without one;
 *   - saving one stores both public halves with the fingerprints the firewall would compute, marked
 *     trust-on-first-use, and never overwrites a key that is already there;
 *   - the LUKS vars both boxes are built with carry that key;
 *   - the org's first firewall is handed the key on its first heartbeat, the console keeps showing
 *     the key as saved while that happens, and it is marked confirmed once the box reports holding it;
 *   - an org that already has a firewall is sent to Backups instead.
 *
 * Needs only the local Postgres (no object store, no Hetzner).
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(backups)/lib/first-recovery-key.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { fingerprintOf, generateRecipientKeypair, recoveryKeyFingerprint, recoveryPublicKeys } from "@controlclaw/backup-envelope";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { orgBackupSettings } from "@/lib/db/schema/backups";
import { event } from "@/lib/db/schema/events";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { assertRecoveryKeyForFirstBox, luksVars, orgRecoveryPublicKey, recoveryKeyRequirement } from "@/app/(vm)/lib/disk-encryption";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { runGetBackupSettings, runGetRecoveryKeyRequirement, runSetFirstRecoveryKey } from "./backups.server";

delete process.env.ENABLE_DISK_ENCRYPTION;
delete process.env.ALLOW_UNSECURED_AGENTS;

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

const OWNER = { userId: "test-user-first-rk", memberRole: "owner" };
const MEMBER = { userId: "test-user-first-rk-member", memberRole: "member" };
const settingsOf = (org: string) => db.query.orgBackupSettings.findFirst({ where: eq(orgBackupSettings.organizationId, org) });

async function newRecoveryKey() {
  const kp = await generateRecipientKeypair();
  const pub = await recoveryPublicKeys(kp.secretKey);
  return { publicKey: kp.publicKey, signingPublicKey: pub.signingPublicKey };
}

/** One heartbeat from a firewall box, in the shape the firewall agent (`rust/bins/mitm-agent`) sends it. */
async function beat(box: { id: string; privateKey: string }, backup: Record<string, unknown>, results: unknown[] = []) {
  const token = await signJwt({ vmId: box.id }, box.privateKey);
  const res = await firewallPOST(
    new Request("http://x/api/vm-agent/firewall", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ proxy: "active", features: ["backups"], backup, inventory: { channels: [], credentials: [] }, ...(results.length ? { results } : {}) }),
    }),
  );
  assert.equal(res.status, 200, `heartbeat rejected: ${res.status}`);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

async function main() {
  const ORG = await createThrowawayOrg("first-rk");
  const OTHER = await createThrowawayOrg("first-rk-fw");
  const key = await newRecoveryKey();
  const expectedFp = await fingerprintOf(key.publicKey);
  const expectedControl = await recoveryKeyFingerprint(key);
  const mitmKeys = generateEd25519Keypair();
  const mitmId = cuid();

  console.log("== before the first agent ==");

  await check("a brand-new org is told it needs a key, and the create path refuses without one", async () => {
    assert.deepEqual(await runGetRecoveryKeyRequirement(ORG, OWNER), { state: "needed" });
    await assert.rejects(() => assertRecoveryKeyForFirstBox(ORG, { secured: true }), /Save a recovery key before creating your first agent/);
    assert.throws(() => luksVars({ secured: true, recoveryPublicKey: null }), /no recovery key/);
  });

  await check("a member cannot save it", async () => {
    await assert.rejects(() => runSetFirstRecoveryKey(ORG, MEMBER, { recoveryPublicKey: key.publicKey, recoverySigningPublicKey: key.signingPublicKey }), /permission/i);
    assert.equal((await settingsOf(ORG))?.recoveryPublicKey ?? null, null);
  });

  await check("an owner saves it: both halves, the firewall's fingerprints, trust on first use, awaiting a firewall", async () => {
    const { fingerprint } = await runSetFirstRecoveryKey(ORG, OWNER, { recoveryPublicKey: key.publicKey, recoverySigningPublicKey: key.signingPublicKey });
    assert.equal(fingerprint, expectedFp);
    const s = (await settingsOf(ORG))!;
    assert.equal(s.recoveryPublicKey, key.publicKey);
    assert.equal(s.recoverySigningPublicKey, key.signingPublicKey);
    assert.equal(s.recoveryFingerprint, expectedFp);
    assert.equal(s.recoveryControlFingerprint, expectedControl);
    assert.equal(s.recoveryTofu, true);
    assert.equal(s.recoveryAwaitingFirewall, true);
    assert.equal(s.enabled, true);
    assert.ok(s.recoverySetAt);
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "backup.recovery_key.saved")) });
    assert.equal((ev?.payload as { fingerprint?: string })?.fingerprint, expectedFp, "the activity feed records it");
  });

  await check("a second key is refused, and the first one is untouched", async () => {
    const other = await newRecoveryKey();
    await assert.rejects(() => runSetFirstRecoveryKey(ORG, OWNER, { recoveryPublicKey: other.publicKey, recoverySigningPublicKey: other.signingPublicKey }), /already has a recovery key/);
    assert.equal((await settingsOf(ORG))!.recoveryPublicKey, key.publicKey);
  });

  await check("the org now counts as having a key, and both boxes are built sealed to it", async () => {
    assert.deepEqual(await recoveryKeyRequirement(ORG, { secured: true }), { state: "set", fingerprint: expectedFp });
    assert.equal(await assertRecoveryKeyForFirstBox(ORG, { secured: true }), key.publicKey, "the agent's LUKS key");
    assert.deepEqual(luksVars({ secured: true, recoveryPublicKey: await orgRecoveryPublicKey(ORG) }), { disk_encryption: "true", luks_recovery_pubkey: key.publicKey }, "the firewall's LUKS vars");
  });

  await check("the Backups page shows the key as saved, not 'turn backups on'", async () => {
    const view = await runGetBackupSettings(ORG, OWNER);
    assert.equal(view.enabled, true);
    assert.equal(view.hasFirewall, false);
    assert.equal(view.recovery?.fingerprint, expectedFp);
    assert.equal(view.recovery?.awaitingFirewall, true);
  });

  console.log("== the first firewall comes up ==");

  await db.insert(vm).values({
    id: mitmId,
    organizationId: ORG,
    name: `mitm-${mitmId.slice(0, 6)}`,
    role: "mitm",
    status: "running",
    vmPublicKey: mitmKeys.publicKey,
    lastSeenAt: new Date(),
    hetznerNetworkId: 4242,
    privateIp: "10.0.0.2",
    provider: "hetzner",
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
  });
  const firewallKp = await generateRecipientKeypair();
  const box = { id: mitmId, privateKey: mitmKeys.privateKey };
  let rebind: { id: string; action: string; payload: Record<string, unknown> } | null = null;

  await check("its first heartbeat (holding no key) is handed the org's key, and the console keeps showing it", async () => {
    const res = await beat(box, { publicKey: firewallKp.publicKey, fingerprint: firewallKp.fingerprint, recovery: null });
    const s = (await settingsOf(ORG))!;
    assert.equal(s.recoveryFingerprint, expectedFp, "not read as a rebuilt firewall");
    assert.equal(s.enabled, true);
    assert.equal(s.recoveryAwaitingFirewall, true);
    const queued = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, mitmId), eq(firewallCommand.action, "backup.recovery.rebind")) });
    assert.equal(queued.length, 1, "one rebind, not one per beat");
    rebind = res.command?.action === "backup.recovery.rebind" ? res.command : null;
    if (!rebind) {
      const next = await beat(box, { publicKey: firewallKp.publicKey, fingerprint: firewallKp.fingerprint, recovery: null });
      rebind = next.command;
    }
    assert.equal(rebind?.action, "backup.recovery.rebind");
    assert.equal(rebind?.payload.publicKey, key.publicKey);
    assert.equal(rebind?.payload.signingPublicKey, key.signingPublicKey);
  });

  await check("once the box reports holding it, the key is confirmed and no longer awaiting", async () => {
    await beat(
      box,
      {
        publicKey: firewallKp.publicKey,
        fingerprint: firewallKp.fingerprint,
        recovery: { fingerprint: expectedFp, tofu: true, setAt: new Date().toISOString(), control: expectedControl },
      },
      [{ command_id: rebind!.id, ok: true, status: "applied", message: "", data: { fingerprint: expectedFp, control: expectedControl } }],
    );
    const s = (await settingsOf(ORG))!;
    assert.equal(s.recoveryAwaitingFirewall, false);
    assert.equal(s.recoveryFingerprint, expectedFp);
    assert.equal(s.recoveryControlFingerprint, expectedControl);
    assert.equal(s.enabled, true);
    assert.equal(s.firewallFingerprint, firewallKp.fingerprint);
    const view = await runGetBackupSettings(ORG, OWNER);
    assert.equal(view.recovery?.awaitingFirewall, false);
  });

  await check("from then on a firewall without the key is a rebuilt one, as before", async () => {
    await beat(box, { publicKey: firewallKp.publicKey, fingerprint: firewallKp.fingerprint, recovery: null });
    const s = (await settingsOf(ORG))!;
    assert.equal(s.recoveryFingerprint, null, "no longer claimed live");
    assert.equal(s.recoveryPublicKey, key.publicKey, "the public key is kept for the rebind");
  });

  console.log("== an org that already has a firewall ==");

  await check("is sent to Backups: the key must go through its firewall", async () => {
    const otherMitm = cuid();
    await db.insert(vm).values({ id: otherMitm, organizationId: OTHER, name: `mitm-${otherMitm.slice(0, 6)}`, role: "mitm", status: "running", provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" });
    assert.deepEqual(await runGetRecoveryKeyRequirement(OTHER, OWNER), { state: "needed_via_backups" });
    await assert.rejects(() => assertRecoveryKeyForFirstBox(OTHER, { secured: true }), /Settings → Backups/);
    await assert.rejects(() => runSetFirstRecoveryKey(OTHER, OWNER, { recoveryPublicKey: key.publicKey, recoverySigningPublicKey: key.signingPublicKey }), /already has a firewall/);
    assert.equal((await settingsOf(OTHER))?.recoveryPublicKey ?? null, null);
  });

  await check("unsecured boxes need no key at all", async () => {
    assert.deepEqual(await recoveryKeyRequirement(OTHER, { secured: false }), { state: "not_needed" });
    assert.equal(await assertRecoveryKeyForFirstBox(OTHER, { secured: false }), null);
  });

  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
