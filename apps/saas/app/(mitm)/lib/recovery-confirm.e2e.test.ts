/**
 * DB-backed test for confirming a firewall change with the recovery key (T-99), control-plane side:
 * a change whose code no channel could deliver is recorded as `sentVia: recovery-key`, the sealed
 * challenge is handed only to an owner or admin of that org, the answer travels as the code does,
 * and the Activity feed says the recovery key was used.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/recovery-confirm.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { deriveRow } from "@/app/(activity)/lib/derive";
import { handoutNextCommand } from "./firewall-commands.server";
import { runConfirmFirewallUpdate, runGetFirewallUpdateChange, runStartFirewallUpdate } from "./firewall-update.server";
import { runGetRecoveryChallenge } from "./recovery-confirm.server";
import { RECOVERY_SENT_VIA } from "./recovery-confirm.schema";

let ORG = "";
let OTHER = "";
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

const keys = generateEd25519Keypair();
const boxId = cuid();
const OWNER = { userId: "test-user-rkc", memberRole: "owner" };
const ADMIN = { userId: "test-user-rkc-a", memberRole: "admin" };
const MEMBER = { userId: "test-user-rkc-m", memberRole: "member" };
const CHALLENGE = "c2VhbGVkLXRvLXRoZS1yZWNvdmVyeS1rZXk=";
const ANSWER = "k7m2q9x4ht3v8wz1";

async function beat(token: string, extra: Record<string, unknown> = {}) {
  const res = await firewallPOST(
    new Request("http://x/api/vm-agent/firewall", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ proxy: "active", uptime_s: 30, features: ["self_update"], ...extra }),
    }),
  );
  assert.equal(res.status, 200, `heartbeat rejected: ${res.status}`);
}

async function takeAndAnswer(token: string, action: string, result: (id: string) => Record<string, unknown>) {
  for (let i = 0; i < 10; i++) {
    const handed = await handoutNextCommand(boxId, new Date());
    assert.ok(handed, `nothing queued while waiting for ${action}`);
    if (handed.action !== action) continue;
    await beat(token, { results: [result(handed.id)] });
    return handed;
  }
  throw new Error(`${action} was never queued`);
}

async function main() {
  ORG = await createThrowawayOrg("rk-confirm");
  OTHER = await createThrowawayOrg("rk-other");
  await db.insert(vm).values({
    id: boxId,
    organizationId: ORG,
    name: `mitm-rkc-${boxId.slice(0, 6)}`,
    provider: "hetzner",
    status: "running",
    role: "mitm",
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    privateIp: "10.0.0.2",
    hetznerServerId: 424299,
    vmPublicKey: keys.publicKey,
    lastSeenAt: new Date(),
  });
  const token = await signJwt({ vmId: boxId }, keys.privateKey);
  await beat(token);

  let changeId = "";
  await check("a code no channel could deliver is recorded as sealed to the recovery key", async () => {
    changeId = (await runStartFirewallUpdate(ORG, ADMIN)).changeId;
    assert.equal(await runGetRecoveryChallenge(ORG, ADMIN, changeId), null, "nothing to hand out before the firewall answered");
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({
      command_id: id,
      ok: true,
      status: "awaiting_code",
      message: "",
      data: {
        changeId,
        sentVia: RECOVERY_SENT_VIA,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        attemptsLeft: 5,
        recovery: { challenge: CHALLENGE, deliveryError: "Could not reach you on any connected channel (OpenClaw is not running on this box)." },
      },
    }));
    const v = await runGetFirewallUpdateChange(ORG, ADMIN, changeId);
    assert.equal(v.status, "awaiting_code");
    assert.equal(v.sentVia, RECOVERY_SENT_VIA);
  });

  await check("an owner and an admin get the sealed challenge and the reason, a member does not", async () => {
    for (const actor of [OWNER, ADMIN]) {
      const c = await runGetRecoveryChallenge(ORG, actor, changeId);
      assert.equal(c?.challenge, CHALLENGE);
      assert.match(String(c?.deliveryError), /OpenClaw is not running/);
      assert.ok(c?.expiresAt);
    }
    await assert.rejects(runGetRecoveryChallenge(ORG, MEMBER, changeId), /owner or an admin/);
  });

  await check("another organization cannot read it, and an unknown change has none", async () => {
    assert.equal(await runGetRecoveryChallenge(OTHER, OWNER, changeId), null);
    assert.equal(await runGetRecoveryChallenge(ORG, OWNER, "no-such-change"), null);
  });

  await check("the 16-letter answer goes to the firewall as the code does: a secret, merged in at hand-out", async () => {
    await runConfirmFirewallUpdate(ORG, ADMIN, changeId, ANSWER);
    const row = (await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.mitmVmId, boxId), eq(firewallCommand.action, "firewall-update.confirm")),
      orderBy: [desc(firewallCommand.createdAt)],
    }))!;
    assert.deepEqual(row.payload, { changeId });
    assert.ok(row.payloadCiphertext);
    const handed = await handoutNextCommand(boxId, new Date());
    assert.equal(handed!.payload.code, ANSWER);
    await beat(token, {
      results: [{ command_id: handed!.id, ok: true, status: "applied", message: "", data: { changeId, sentVia: RECOVERY_SENT_VIA, tofu: false, phase: "resolving" } }],
    });
    assert.equal((await runGetFirewallUpdateChange(ORG, ADMIN, changeId)).status, "applied");
  });

  await check("the Activity feed says the change was confirmed with the recovery key", async () => {
    const ev = (await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "firewall.update.started")) }))!;
    assert.equal((ev.payload as Record<string, unknown>).sentVia, RECOVERY_SENT_VIA);
    const row = deriveRow({ id: ev.id, type: ev.type, createdAt: ev.createdAt, vmName: null, payload: ev.payload as Record<string, unknown> });
    assert.match(row.message, /confirmed with the recovery key/);
  });

  await db.delete(event).where(eq(event.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER);
  console.log(fails === 0 ? "\n🎉 recovery-key confirm tests passed" : `\n💥 ${fails} failed`);
  process.exit(fails);
}

void main();
