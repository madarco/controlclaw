/**
 * DB-backed test: a box's own calls to ControlClaw and its backups, let through by the firewall, are
 * not the agent's doing. The ingest drops them; rows stored before it did are left out of the Network
 * list and the request counts. A refused one stays, and so does an owner's rule with the same name.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(activity)/lib/box-own-calls.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, eq, gte, sql } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity, egressHourly } from "@/lib/db/schema/activity";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { reconcileOrgWindow } from "@/app/(mitm)/lib/firewall-stats.server";
import { runGetUsageStats } from "@/app/(metering)/lib/metering.rpc";
import { HOUR_MS } from "./stats";
import { egressCounts } from "./stats.server";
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

/** A record as the Python proxy writes it for a box's call to the control plane. */
const own = (i: number, extra: Record<string, unknown> = {}) => ({
  flow_id: `${tag}-${i}`,
  ts: Date.now() / 1000 - i,
  vm_id: agentId,
  host: "controlclaw.com",
  method: "POST",
  path: "/api/vm-agent/disk",
  effect: "allow",
  rule: "control_plane",
  rule_id: null,
  status: 200,
  swapped: [],
  ...extra,
});

const list = (input: { routine?: boolean; q?: string }) =>
  runListActivity(ORG, { source: "network", verdict: "all", q: input.q ?? "", routine: input.routine, limit: 100, offset: 0 }, "owner");

async function main() {
  ORG = await createThrowawayOrg("box-own-calls");
  const box = { provider: "hetzner", status: "running", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `fw-${tag}`, role: "mitm", vmPublicKey: mitmKeys.publicKey, ...box },
    { id: agentId, organizationId: ORG, name: `agent-${tag}`, role: "openclaw", ...box },
  ]);

  // Two rows stored before the ingest dropped them, in a closed hour: a control-plane call and an
  // ordinary request, both already counted in the rollup.
  const hourStart = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 2 * HOUR_MS);
  const at = new Date(hourStart.getTime() + 10 * 60_000);
  await db.insert(agentActivity).values([
    {
      id: cuid(),
      organizationId: ORG,
      vmId: agentId,
      source: "egress",
      status: "allowed",
      occurredAt: at,
      summary: "POST controlclaw.com/api/vm-agent/activity",
      detail: { host: "controlclaw.com", path: "/api/vm-agent/activity", rule: "control_plane", method: "POST", ruleId: null, swapped: [], statusCode: 200 },
      dedupeKey: `egress:${tag}-old-1`,
    },
    {
      id: cuid(),
      organizationId: ORG,
      vmId: agentId,
      source: "egress",
      status: "allowed",
      occurredAt: at,
      summary: "GET example.org/",
      detail: { host: "example.org", path: "/", rule: null, method: "GET", ruleId: null, swapped: [], statusCode: 200 },
      dedupeKey: `egress:${tag}-old-2`,
    },
  ]);
  await db.insert(egressHourly).values({ organizationId: ORG, vmId: agentId, hour: hourStart, status: "allowed", count: 2 });

  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await activityPOST(
    new Request("http://x/api/vm-agent/activity", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        records: [
          own(1),
          own(2, { path: "/api/vm-agent/activity" }),
          own(3, { host: "backups.example", path: "/org/archive", rule: "backup_store" }),
          // Refused: stays.
          own(4, { host: "other-bucket.example", rule: "backup_store", effect: "block", status: 403, error: "not this organization's archive" }),
          // An owner's website rule with the same name: stays.
          own(5, { rule_id: "r_owner" }),
          { flow_id: `${tag}-6`, ts: Date.now() / 1000 - 6, vm_id: agentId, host: "api.github.com", method: "GET", path: "/", effect: "allow", status: 200 },
        ],
      }),
    }),
  );
  assert.equal(res.status, 200, await res.clone().text());

  await check("the ingest drops the allowed own calls and keeps the rest", async () => {
    const rows = await db
      .select({ key: agentActivity.dedupeKey })
      .from(agentActivity)
      .where(and(eq(agentActivity.organizationId, ORG), sql`${agentActivity.dedupeKey} like ${`egress:${tag}-_`}`));
    assert.deepEqual(rows.map((r) => r.key).sort(), [`egress:${tag}-4`, `egress:${tag}-5`, `egress:${tag}-6`]);
  });

  await check("the rollup counts only what was stored", async () => {
    const thisHour = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS - HOUR_MS);
    const [row] = await db
      .select({ n: sql<number>`coalesce(sum(${egressHourly.count}), 0)::int` })
      .from(egressHourly)
      .where(and(eq(egressHourly.organizationId, ORG), gte(egressHourly.hour, thisHour)));
    assert.equal(row?.n, 3);
  });

  await check("stored own calls are out of the Network list, also when routine is shown or searched", async () => {
    for (const input of [{}, { routine: true }, { q: "controlclaw.com" }]) {
      const out = await list(input);
      assert.ok(!out.rows.some((r) => r.message.includes("/api/vm-agent/activity")), JSON.stringify(input));
    }
    const out = await list({});
    assert.equal(out.total, 4);
    const searched = await list({ q: "controlclaw.com" });
    assert.equal(searched.total, 1); // the owner's rule named control_plane
  });

  await check("the 24-hour counts and today's usage leave them out", async () => {
    const counts = await egressCounts({ organizationId: ORG });
    assert.equal(
      counts.hourly.reduce((n, h) => n + h.total, 0),
      4,
    );
    const usage = await runGetUsageStats(ORG);
    const sinceMidnight = at >= new Date(new Date().setUTCHours(0, 0, 0, 0)) ? 4 : 3;
    assert.equal(usage.requestsToday, sinceMidnight);
  });

  await check("the nightly reconcile takes them out of the rollup", async () => {
    await reconcileOrgWindow(ORG, new Date(hourStart.getTime() - HOUR_MS), new Date(hourStart.getTime() + HOUR_MS));
    const [row] = await db
      .select({ n: egressHourly.count })
      .from(egressHourly)
      .where(and(eq(egressHourly.organizationId, ORG), eq(egressHourly.hour, hourStart), eq(egressHourly.status, "allowed")));
    assert.equal(row?.n, 1);
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 box-own-calls tests passed");
  process.exit(fails);
}

void main();
