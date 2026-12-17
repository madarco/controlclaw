import assert from "node:assert/strict";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { ruleHourly } from "@/lib/db/schema/activity";
import { securityRule } from "@/lib/db/schema/permissions";
import { vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { ruleActivity } from "./rule-metrics.server";
import { countAutoApproveHits } from "./security-counts.server";

/** The Auto approve rows' 7-day counts: counted by rule id, shown by name, only this organization's, only 7 days. */
async function main() {
  const org = await createThrowawayOrg("autocounts");
  const other = await createThrowawayOrg("autocounts");
  const now = new Date();
  const day = 24 * 60 * 60 * 1000;
  const [pay, del, otherPay] = [cuid(), cuid(), cuid()];
  const hit = (organizationId: string, ruleKey: string, ago: number, count = 1) => {
    const hour = new Date(now.getTime() - ago);
    hour.setUTCMinutes(0, 0, 0);
    return { organizationId, vmId: "", hour, ruleType: "auto", ruleKey, outcome: "allowed", count, lastAt: hour };
  };
  try {
    await db.insert(securityRule).values([
      { id: pay, organizationId: org, name: "Large payments", effect: "ask" },
      { id: del, organizationId: org, name: "Deletes", effect: "block" },
      { id: otherPay, organizationId: other, name: "Large payments", effect: "ask" },
    ]);
    await db.insert(ruleHourly).values([
      hit(org, pay, day),
      hit(org, pay, 6 * day),
      hit(org, pay, 8 * day),
      hit(org, del, 60_000),
      hit(org, "default", 60_000, 4),
      hit(other, otherPay, day),
    ]);
    assert.deepEqual(await countAutoApproveHits(org, now), { "Large payments": 2, Deletes: 1 });
    assert.deepEqual(await countAutoApproveHits(other, now), { "Large payments": 1 });
    // A firewall that keeps the rules: named by its records, never "deleted" for not being in the table.
    await db.insert(vm).values({ id: cuid(), organizationId: other, name: `fw-${cuid().slice(0, 8)}`, provider: "hetzner", status: "running", role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: generateEd25519Keypair().publicKey, updateState: { supported: false, progress: null, at: now.toISOString(), autoApprove: true } });
    await db.insert(ruleHourly).values({ ...hit(other, "fw_rule", 60_000, 3), name: "Allow ls" });
    // What was counted before the switch keeps the name the table gave it.
    assert.deepEqual(await countAutoApproveHits(other, now), { "Allow ls": 3, "Large payments": 1 });
    const item = (await ruleActivity(other, "7d", now)).find((i) => i.key === "fw_rule");
    assert.deepEqual(item && { name: item.name, deleted: item.deleted }, { name: "Allow ls", deleted: false });
    console.log("security-counts: ok");
  } finally {
    await deleteThrowawayOrg(org);
    await deleteThrowawayOrg(other);
    await pool.end();
  }
}

void main().catch((e) => {
  console.error(e);
  process.exit(1);
});
