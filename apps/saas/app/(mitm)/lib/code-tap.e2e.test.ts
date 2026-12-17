import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { recordFirewallHeartbeat } from "./firewall.rpc";
import { firewallHeartbeatSchema } from "./firewall.schema";
import { runGetCodeTap } from "./code-tap.server";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/code-tap.e2e.test.ts" */

const keys = generateEd25519Keypair();
const owner = { memberRole: "owner" };
let org = "";
let other = "";

async function main() {
  org = await createThrowawayOrg("codetap");
  other = await createThrowawayOrg("codetap-other");
  const firewallId = cuid();
  await db.insert(vm).values({
    id: firewallId,
    organizationId: org,
    provider: "hetzner",
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    secured: true,
    name: `codetap-fw-${firewallId}`,
    role: "mitm",
    status: "running",
    vmPublicKey: keys.publicKey,
    lastSeenAt: new Date(),
    serviceStatus: "active",
  });
  const firewall = async () => (await db.query.vm.findFirst({ where: eq(vm.id, firewallId) }))!;
  const soon = new Date(Date.now() + 9 * 60_000).toISOString();
  const send = async (taps: unknown) =>
    recordFirewallHeartbeat(await firewall(), firewallHeartbeatSchema.parse({ proxy: "active", code_recipients: { approved: [], taps } }));

  await send([{ changeId: "ch-1", number: "47", state: "open", expiresAt: soon }]);
  assert.deepEqual(await runGetCodeTap(org, owner, "ch-1"), { number: "47", state: "open", code: null });
  assert.equal(await runGetCodeTap(org, owner, "ch-2"), null);
  assert.equal(await runGetCodeTap(other, owner, "ch-1"), null);
  await assert.rejects(() => runGetCodeTap(org, { memberRole: "member" }, "ch-1"), /owner or an admin/);
  console.log("  ✅ the number rides the beat and is read per change, per organization, by owners and admins");

  // A code the firewall reports on an entry that is not approved is not handed out.
  await send([{ changeId: "ch-1", number: "47", state: "open", expiresAt: soon, code: "123456" }]);
  assert.equal((await runGetCodeTap(org, owner, "ch-1"))!.code, null);
  await send([{ changeId: "ch-1", number: "47", state: "approved", expiresAt: soon, code: "123456" }]);
  assert.deepEqual(await runGetCodeTap(org, owner, "ch-1"), { number: "47", state: "approved", code: "123456" });
  console.log("  ✅ the code is handed out only once the right number was tapped");

  // Expired: nothing. A beat without taps clears them.
  assert.equal(await runGetCodeTap(org, owner, "ch-1", new Date(Date.now() + 10 * 60_000)), null);
  await send(undefined);
  assert.equal(await runGetCodeTap(org, owner, "ch-1"), null);
  console.log("  ✅ an expired entry, or one the firewall stopped reporting, is gone");

  // A malformed list costs the buttons, not the recipients.
  await recordFirewallHeartbeat(
    await firewall(),
    firewallHeartbeatSchema.parse({
      proxy: "active",
      code_recipients: { approved: [{ connectionId: "c", type: "telegram", senderId: "1" }], taps: [{ changeId: "x", number: "4", state: "open", expiresAt: soon }] },
    }),
  );
  const stored = (await firewall()).codeRecipients!;
  assert.equal(stored.approved.length, 1);
  assert.equal(stored.taps, undefined);
  console.log("  ✅ a malformed taps list is dropped and the recipients are kept");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
