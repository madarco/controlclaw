/**
 * DB-backed test: routine traffic (what the rules for providers and channels let through with the
 * organization's own key) is out of the Network list unless asked for or searched for, and anything
 * refused, failed or sent with someone else's key stays in it.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(activity)/lib/activity-routine.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { runListActivity } from "./activity.rpc";

let ORG = "";
let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
    if (process.env.TRACE) console.log((e as Error).stack);
  }
}

const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const agentId = cuid();
const tag = cuid().slice(0, 8);

/** A Telegram poll under the channel's managed rule, the token swapped in by the firewall. */
const poll = (i: number, extra: Record<string, unknown> = {}) => ({
  flow_id: `${tag}-${i}`,
  ts: Date.now() / 1000 - i,
  vm_id: agentId,
  host: "api.telegram.org",
  method: "POST",
  path: "/bot<redacted>/getUpdates",
  effect: "allow",
  rule: "Channel: Telegram",
  rule_id: `managed:telegram:api.telegram.org:${agentId}`,
  managed: "telegram",
  status: 200,
  swapped: ["CC-TG-1"],
  ...extra,
});

const list = (input: { routine?: boolean; q?: string; verdict?: "all" | "allow" | "block" }) =>
  runListActivity(ORG, { source: "network", verdict: input.verdict ?? "all", q: input.q ?? "", routine: input.routine, limit: 100, offset: 0 }, "owner");

async function main() {
  ORG = await createThrowawayOrg("activity-routine");
  const box = { provider: "hetzner", status: "running", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `fw-${tag}`, role: "mitm", vmPublicKey: mitmKeys.publicKey, ...box },
    { id: agentId, organizationId: ORG, name: `agent-${tag}`, role: "openclaw", ...box },
  ]);
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await activityPOST(
    new Request("http://x/api/vm-agent/activity", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        records: [
          poll(1),
          poll(2),
          poll(3, { status: 502 }),
          poll(4, { effect: "block", status: 403 }),
          poll(5, { swapped: [] }),
          poll(6, { error: "upstream_reset" }),
          { flow_id: `${tag}-7`, ts: Date.now() / 1000 - 7, vm_id: agentId, host: "api.github.com", method: "GET", path: "/", effect: "allow", status: 200 },
        ],
      }),
    }),
  );
  assert.equal(res.status, 200, await res.clone().text());

  await check("routine polls are out of the list and its counts, and say how many", async () => {
    const out = await list({});
    assert.equal(out.routine, 2);
    assert.equal(out.total, 5);
    assert.equal(out.counts.allow, 4);
  });

  await check("failed, refused, someone else's token and errors stay", async () => {
    const out = await list({});
    assert.equal(out.rows.filter((r) => r.message.includes("api.telegram.org")).length, 4);
  });

  await check("shown when asked for, or when searching for the site", async () => {
    const all = await list({ routine: true });
    assert.equal(all.total, 7);
    assert.equal(all.routine, 0);
    const site = await list({ q: "telegram" });
    assert.equal(site.total, 6);
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 activity-routine tests passed");
  process.exit(fails);
}

void main();
