/**
 * DB-backed test: routine network rows are pruned after ROUTINE_ACTIVITY_RETENTION_DAYS, other rows
 * stay, and no count drops: the hourly rollup, the nightly reconcile and requests this month keep
 * the pruned routine requests.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(activity)/lib/routine-retention.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity, egressHourly } from "@/lib/db/schema/activity";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { monthCount, reconcileOrgWindow } from "@/app/(mitm)/lib/firewall-stats.server";
import { monthStart } from "@/app/(mitm)/lib/firewall-stats";
import { runGetFirewallUsage } from "@/app/(metering)/lib/metering.rpc";
import { runListActivity } from "./activity.rpc";
import { PRUNE_EGRESS_STEPS, pruneAgentActivity } from "./retention.server";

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

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const agentId = cuid();
const tag = cuid().slice(0, 8);
const now = Date.now();
const fiveDaysAgo = now - 5 * DAY;
const oneDayAgo = now - DAY;
const hourOf = (ms: number) => new Date(Math.floor(ms / HOUR) * HOUR);

/** A Telegram poll under the channel's managed rule, the token swapped in by the firewall: routine. */
const poll = (id: string, at: number) => ({
  flow_id: `${tag}-${id}`,
  ts: at / 1000,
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
});
/** A request no managed rule decided: never routine. */
const plain = (id: string, at: number) => ({
  flow_id: `${tag}-${id}`,
  ts: at / 1000,
  vm_id: agentId,
  host: "api.github.com",
  method: "GET",
  path: "/",
  effect: "allow",
  status: 200,
});

async function rollupAt(ms: number): Promise<number> {
  const rows = await db
    .select({ n: egressHourly.count })
    .from(egressHourly)
    .where(and(eq(egressHourly.organizationId, ORG), eq(egressHourly.hour, hourOf(ms)), eq(egressHourly.status, "allowed")));
  return rows.reduce((n, r) => n + r.n, 0);
}

const stored = async () =>
  (await db.select({ key: agentActivity.dedupeKey }).from(agentActivity).where(eq(agentActivity.organizationId, ORG))).map((r) => r.key.replace(`egress:${tag}-`, "")).sort();

async function main() {
  ORG = await createThrowawayOrg("routine-retention");
  const box = { provider: "hetzner", status: "running", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `fw-${tag}`, role: "mitm", vmPublicKey: mitmKeys.publicKey, ...box },
    { id: agentId, organizationId: ORG, name: `agent-${tag}`, role: "openclaw", ...box },
  ]);
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const records = [poll("old-routine", fiveDaysAgo), plain("old-plain", fiveDaysAgo), poll("new-routine", oneDayAgo)];
  const res = await activityPOST(
    new Request("http://x/api/vm-agent/activity", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ records }),
    }),
  );
  assert.equal(res.status, 200, await res.clone().text());
  // Requests this month: the three, less any that fell in last month.
  const thisMonth = [fiveDaysAgo, fiveDaysAgo, oneDayAgo].filter((t) => t >= monthStart(new Date(now)).getTime()).length;

  await check("the ingest flags the polls routine and counts all three", async () => {
    const rows = await db.select({ key: agentActivity.dedupeKey, detail: agentActivity.detail }).from(agentActivity).where(eq(agentActivity.organizationId, ORG));
    assert.equal(rows.length, 3);
    for (const r of rows) assert.equal(r.detail.routine === true, r.key.endsWith("routine"), r.key);
    assert.equal(await rollupAt(fiveDaysAgo), 2);
    assert.equal(await rollupAt(oneDayAgo), 1);
  });

  await check("the prune deletes routine rows past 3 days and keeps the rest", async () => {
    const r = await pruneAgentActivity();
    assert.ok(r.routineDeleted >= 1);
    assert.ok(new Date(r.routineCutoff).getTime() > fiveDaysAgo && new Date(r.routineCutoff).getTime() < oneDayAgo);
    assert.deepEqual(await stored(), ["new-routine", "old-plain"]);
  });

  await check("the nightly reconcile leaves the pruned hour's count as it was", async () => {
    for (const step of PRUNE_EGRESS_STEPS) await step.run(new Date());
    assert.equal(await rollupAt(fiveDaysAgo), 2);
    assert.equal(await rollupAt(oneDayAgo), 1);
  });

  await check("requests this month still count the pruned routine request", async () => {
    assert.equal(await monthCount({ organizationId: ORG }), thisMonth);
    assert.equal((await runGetFirewallUsage(ORG)).requestsThisMonth, thisMonth);
  });

  await check("Show routine traffic finds only the routine rows still stored", async () => {
    const out = await runListActivity(ORG, { source: "network", verdict: "all", q: "", routine: true, limit: 100, offset: 0 }, "owner");
    assert.equal(out.total, 2);
    const hidden = await runListActivity(ORG, { source: "network", verdict: "all", q: "", limit: 100, offset: 0 }, "owner");
    assert.equal(hidden.total, 1);
    assert.equal(hidden.routine, 1);
  });

  // Why the reconcile stops at 2 days: recounting the pruned hour from the rows left loses the poll.
  await check("a recount of the pruned hour would drop its routine request", async () => {
    const h = hourOf(fiveDaysAgo);
    await reconcileOrgWindow(ORG, h, new Date(h.getTime() + HOUR));
    assert.equal(await rollupAt(fiveDaysAgo), 1);
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 routine-retention tests passed");
  process.exit(fails);
}

void main();
