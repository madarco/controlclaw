/**
 * DB-backed tests for the Firewall page's Overview (docs/plans/firewall-overview-charts.md): the
 * hourly rollup the ingest fills, its backfill, the chart's ranges, the response time and the
 * live list.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/firewall-stats.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { agentActivity, egressHourly } from "@/lib/db/schema/activity";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { byAgent, egressSeries, liveRequests, monthCount, pruneEgressHourly, reconcileEgressHourlyDay, reconcileOrgWindow, shieldCounts, typicalResponse } from "./firewall-stats.server";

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
const fwId = cuid();
const agentA = cuid();
const agentB = cuid();
let org = "";

async function ship(records: unknown[]) {
  const token = await signJwt({ vmId: fwId }, keys.privateKey);
  const res = await activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
  return { status: res.status, body: (await res.json()) as { accepted: number; duplicates: number } };
}

const egress = (over: Record<string, unknown>) => ({ flow_id: cuid(), ts: Date.now() / 1000, vm_id: agentA, host: "api.example.com", method: "GET", effect: "allow", status: 200, duration_ms: 100, ...over });

async function rollup() {
  return db
    .select({ vmId: egressHourly.vmId, status: egressHourly.status, count: egressHourly.count, sum: egressHourly.durationMsSum, n: egressHourly.durationN })
    .from(egressHourly)
    .where(eq(egressHourly.organizationId, org));
}

const total = (rows: Array<{ count: number }>) => rows.reduce((s, r) => s + r.count, 0);

async function main() {
  org = await createThrowawayOrg("fwstats");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: fwId, organizationId: org, name: `fw-${fwId.slice(0, 8)}`, role: "mitm", vmPublicKey: keys.publicKey, ...box },
    { id: agentA, organizationId: org, name: `fa-${agentA.slice(0, 6)}`, role: "openclaw", ...box },
    { id: agentB, organizationId: org, name: `fb-${agentB.slice(0, 6)}`, role: "openclaw", ...box, status: "off" },
  ]);

  console.log("firewall overview stats");

  const now = Date.now() / 1000;
  const batch = [
    egress({ ts: now - 60, duration_ms: 100 }),
    egress({ ts: now - 60, duration_ms: 300 }),
    // A Telegram long-poll and a tunnel: counted, not timed.
    egress({ ts: now - 60, host: "api.telegram.org", duration_ms: 30_100 }),
    egress({ ts: now - 60, effect: "tunnel", duration_ms: 5 }),
    egress({ ts: now - 120, effect: "block", status: null, duration_ms: null, vm_id: agentB }),
    egress({ ts: now - 120, effect: "require_permission", vm_id: null }),
  ];

  await check("the rollup counts the rows a batch inserted, and a repeated batch once", async () => {
    const first = await ship(batch);
    assert.equal(first.status, 200);
    assert.equal(first.body.accepted, 6);
    const again = await ship(batch);
    assert.equal(again.body.accepted, 0);
    const rows = await rollup();
    assert.equal(total(rows), 6);
    const allowedA = rows.filter((r) => r.vmId === agentA && r.status === "allowed");
    assert.equal(total(allowedA), 4);
    // Only the two ordinary requests are timed.
    assert.equal(allowedA.reduce((s, r) => s + r.n, 0), 2);
    assert.equal(allowedA.reduce((s, r) => s + Number(r.sum), 0), 400);
    // Traffic with no agent is kept, under an empty id.
    assert.equal(total(rows.filter((r) => r.vmId === "" && r.status === "asked")), 1);
  });

  await check("a batch that repeats some rows adds only the new ones", async () => {
    const res = await ship([batch[0], egress({ ts: now - 30 })]);
    assert.equal(res.body.accepted, 1);
    assert.equal(total(await rollup()), 7);
  });

  await check("the migration's backfill gives the same rollup as the ingest", async () => {
    const file = readFileSync(join(process.cwd(), "lib/db/migrations/0117_egress-hourly.sql"), "utf8");
    const backfill = file.slice(file.indexOf("INSERT INTO"));
    const ingest = (await rollup()).map((r) => `${r.vmId}|${r.status}|${r.count}|${r.sum}|${r.n}`).sort();
    const ROLLBACK = new Error("rollback");
    let replayed: string[] = [];
    try {
      await db.transaction(async (tx) => {
        await tx.delete(egressHourly).where(eq(egressHourly.organizationId, org));
        await tx.execute(sql.raw(backfill));
        const rows = await tx
          .select({ vmId: egressHourly.vmId, status: egressHourly.status, count: egressHourly.count, sum: egressHourly.durationMsSum, n: egressHourly.durationN })
          .from(egressHourly)
          .where(eq(egressHourly.organizationId, org));
        replayed = rows.map((r) => `${r.vmId}|${r.status}|${r.count}|${r.sum}|${r.n}`).sort();
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    assert.deepEqual(replayed, ingest);
  });

  await check("the nightly reconcile sets closed hours from the raw rows, zeroes the ones with none, and changes nothing when they agree", async () => {
    const snap = async () => (await rollup()).map((x) => `${x.vmId}|${x.status}|${x.count}|${x.sum}|${x.n}`).sort();
    const before = await snap();
    // Two hours ahead, so the test's rows (all in the last few minutes) are in day 0's closed hours.
    const later = new Date(Date.now() + 2 * 3_600_000);
    // The reconcile covers every organization, and the seed writes raw egress rows with no rollup:
    // settle those first. This org's rollup, written by the ingest, must come out of it unchanged.
    await reconcileEgressHourlyDay(0, later);
    assert.deepEqual(await snap(), before);
    const same = await reconcileEgressHourlyDay(0, later);
    assert.equal(same.upserted + same.zeroed, 0);
    assert.equal(same.failed, 0);
    // A gap: the rollup lost its rows, as when an older deploy stored traffic without counting it.
    await db.delete(egressHourly).where(eq(egressHourly.organizationId, org));
    // And a counted hour whose raw rows are gone.
    const hourAgo = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000);
    await db.insert(egressHourly).values({ organizationId: org, vmId: agentA, hour: hourAgo, status: "blocked", count: 9, durationMsSum: 0, durationN: 0 });
    const fixed = await reconcileOrgWindow(org, new Date(hourAgo.getTime() - 3_600_000), new Date(Math.floor(later.getTime() / 3_600_000) * 3_600_000));
    assert.equal(fixed.zeroed, 1);
    const after = (await snap()).filter((x) => !x.endsWith("|0|0|0"));
    assert.deepEqual(after, before);
    await db.delete(egressHourly).where(and(eq(egressHourly.organizationId, org), eq(egressHourly.count, 0)));
  });

  await check("the chart: 1h and 24h from raw rows, 7d from the rollup, all agreeing", async () => {
    for (const range of ["1h", "24h", "7d"] as const) {
      const points = await egressSeries({ organizationId: org, range });
      const sum = points.reduce((t, p) => ({ allowed: t.allowed + p.allowed, asked: t.asked + p.asked, blocked: t.blocked + p.blocked }), { allowed: 0, asked: 0, blocked: 0 });
      assert.deepEqual(sum, { allowed: 5, asked: 1, blocked: 1 }, range);
    }
    assert.equal((await egressSeries({ organizationId: org, range: "1h" })).length, 60);
    assert.equal((await egressSeries({ organizationId: org, range: "24h" })).length, 48);
    assert.equal((await egressSeries({ organizationId: org, range: "7d" })).length, 56);
  });

  await check("the typical response time is the median, without tunnels or long-polls", async () => {
    const r = await typicalResponse({ organizationId: org, now: new Date() });
    // 100, 300 and 100 (the later single row): median 100.
    assert.equal(r.value, 100);
    assert.equal(r.series.length, 24);
  });

  await check("the month counts across a month boundary only from the 1st", async () => {
    const t = new Date();
    const lastOfPrev = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1) - 3_600_000);
    await db.insert(egressHourly).values({ organizationId: org, vmId: agentA, hour: lastOfPrev, status: "allowed", count: 50 });
    assert.equal(await monthCount({ organizationId: org }), 7);
    assert.equal(await monthCount({ organizationId: org, now: lastOfPrev }), 50);
  });

  await check("the prune leaves the last 13 months", async () => {
    const old = new Date(Date.UTC(2020, 0, 1));
    await db.insert(egressHourly).values({ organizationId: org, vmId: agentA, hour: old, status: "allowed", count: 1 });
    await pruneEgressHourly(new Date());
    const left = await db.select().from(egressHourly).where(and(eq(egressHourly.organizationId, org), eq(egressHourly.hour, old)));
    assert.equal(left.length, 0);
    assert.equal(await monthCount({ organizationId: org }), 7);
  });

  await check("live requests: newest first, and only newer than the cursor", async () => {
    const rows = await liveRequests({ organizationId: org });
    assert.equal(rows.length, 7);
    const long = rows.filter((r) => r.long);
    assert.equal(long.length, 2);
    assert.ok(rows.every((r) => !("path" in r)));
    const newest = rows[0]!.createdAt;
    const have = new Set(rows.map((r) => r.id));
    // The server looks back a little before the cursor; the browser drops what it has by id.
    const unseen = async () => (await liveRequests({ organizationId: org, after: new Date(newest) })).filter((r) => !have.has(r.id));
    assert.equal((await unseen()).length, 0);
    await ship([egress({ host: "later.example.com" })]);
    assert.deepEqual((await unseen()).map((r) => r.host), ["later.example.com"]);
    // Older than the look-back: not sent again.
    assert.equal((await liveRequests({ organizationId: org, after: new Date(Date.now() + 60_000) })).length, 0);
  });

  await check("by agent: every agent listed, traffic with no agent as Firewall", async () => {
    const since = new Date(Date.now() - 86_400_000);
    const list = await byAgent({ organizationId: org, since });
    const a = list.find((x) => x.vmId === agentA)!;
    const b = list.find((x) => x.vmId === agentB)!;
    const fw = list.find((x) => x.vmId === null)!;
    assert.equal(a.total, 6);
    assert.equal(b.blocked, 1);
    assert.equal(b.running, false);
    assert.equal(fw.name, "Firewall");
    assert.equal(list.at(-1)!.vmId, null);
    assert.equal(a.hourly.reduce((s, n) => s + n, 0), 6);
  });

  await check("by agent: the brain is listed as Brain, only a box with no row as Deleted agent", async () => {
    const brainId = cuid();
    const goneId = cuid();
    await db.insert(vm).values({ id: brainId, organizationId: org, name: `gb-${brainId.slice(0, 6)}`, role: "gbrain", ...box });
    const res = await ship([egress({ vm_id: brainId }), egress({ vm_id: brainId, effect: "block", status: null, duration_ms: null }), egress({ vm_id: goneId })]);
    assert.equal(res.body.accepted, 3);
    const list = await byAgent({ organizationId: org, since: new Date(Date.now() - 86_400_000) });
    const brain = list.find((x) => x.vmId === brainId)!;
    assert.equal(brain.name, "Brain");
    assert.equal(brain.brain, true);
    assert.equal(brain.deleted, false);
    assert.equal(brain.running, true);
    assert.equal(brain.total, 2);
    assert.equal(brain.blocked, 1);
    const gone = list.find((x) => x.vmId === goneId)!;
    assert.equal(gone.name, "Deleted agent");
    assert.equal(gone.deleted, true);
    assert.equal(list.filter((x) => x.name === "Deleted agent").length, 1);
    assert.equal(list.at(-1)!.vmId, null);
    // The live list names the brain the same way.
    const live = await liveRequests({ organizationId: org });
    assert.ok(live.some((r) => r.agent === "Brain"));
    assert.ok(!live.some((r) => r.agent?.startsWith("gb-")));
    // A brain being deleted keeps its name; it is not linked.
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, brainId));
    const after = (await byAgent({ organizationId: org, since: new Date(Date.now() - 86_400_000) })).find((x) => x.vmId === brainId)!;
    assert.equal(after.name, "Brain");
    assert.equal(after.deleted, true);
    assert.equal(after.total, 2);
  });

  await check("shields: Messages and Email rules come from the firewall's newest answer, unknown until it gave one", async () => {
    const before = await shieldCounts(org);
    assert.equal(before.messageRules, null);
    assert.equal(before.emailRules, null);
    const rule = (id: string, enabled: boolean) => ({ id, name: id, direction: "out", channels: ["telegram"], patterns: ["salary"], detectors: [], action: "block", reason: "No pay details.", enabled });
    const content = (rules: unknown[]) => ({ rules, core: [], held: 0 });
    const emailRules = {
      version: 1,
      inbound: { requireAuth: "aligned", senders: [{ value: "a@example.com", mailbox: null }, { value: "*@example.org", mailbox: null }] },
      outbound: { mode: "ask", mailboxModes: [], recipients: [{ value: "b@example.com", mailbox: null }], repliesToSenders: true, perHour: 20, perDay: 100 },
    };
    const at = (s: number) => new Date(Date.now() - s * 1000);
    const cmd = (action: string, createdAt: Date, data: Record<string, unknown>, status = "applied") => ({
      id: cuid(), organizationId: org, mitmVmId: fwId, action, status: "done" as const, createdAt, result: { ok: true, status, message: "", data },
    });
    await db.insert(firewallCommand).values([
      cmd("rules.read", at(300), content([rule("one", true), rule("two", true), rule("three", true)]), "read"),
      // The newest answer with the rules: a confirmed change that left one rule on and one off.
      cmd("rules.confirm", at(200), content([rule("one", true), rule("two", false)])),
      // A change held for its code carries no rules, so it changes nothing here.
      cmd("rules.propose", at(100), { sentVia: "telegram" }, "awaiting_code"),
      cmd("email.read", at(150), { rules: emailRules, held: [] }, "read"),
    ]);
    const after = await shieldCounts(org);
    assert.equal(after.messageRules, 1);
    assert.equal(after.emailRules, 3);
  });

  // Not the overview's own data: the raw rows stay as they were.
  const raw = await db.select({ n: sql<number>`count(*)::int` }).from(agentActivity).where(eq(agentActivity.organizationId, org));
  assert.equal(raw[0]!.n, 11);

  if (fails) throw new Error(`${fails} check(s) failed`);
}

main()
  .then(() => console.log("firewall stats e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    await pool.end();
  });
