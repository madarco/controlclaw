/**
 * DB-backed tests for an agent's resource history (docs/plans/agent-stats.md, step 2): the `metric`
 * records through the real ingest route, the nightly rollup and prune, and the series the cards
 * read.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(health)/lib/metrics.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, asc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { agentMetric } from "@/lib/db/schema/metrics";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { pruneAgentMetricHours, rollupAgentMetrics } from "./metric-retention";
import { resourceSeries } from "./resource-history.server";
import { runListActivity } from "@/app/(activity)/lib/activity.rpc";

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

const agentKeys = generateEd25519Keypair();
const mitmKeys = generateEd25519Keypair();
const agentId = cuid();
const mitmId = cuid();
const quietId = cuid();

async function ship(vmId: string, keys: { privateKey: string }, records: unknown[]) {
  const token = await signJwt({ vmId }, keys.privateKey);
  return activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
}

const sample = (ts: number, over: Record<string, unknown> = {}) => ({ source: "metric", ts, cpu_pct: 12.5, mem_pct: 40, disk_pct: 30, disk_volume: "data", load1: 0.3, ...over });
const minuteRows = (vmId: string) =>
  db.select().from(agentMetric).where(and(eq(agentMetric.vmId, vmId), eq(agentMetric.resolution, "minute"))).orderBy(asc(agentMetric.bucket));

async function main() {
  const ORG = await createThrowawayOrg("metrics");
  const OTHER = await createThrowawayOrg("metrics2");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: agentId, organizationId: ORG, name: `mt-agent-${agentId.slice(0, 6)}`, role: "openclaw", vmPublicKey: agentKeys.publicKey, ...box },
    { id: mitmId, organizationId: ORG, name: `mt-mitm-${mitmId.slice(0, 6)}`, role: "mitm", vmPublicKey: mitmKeys.publicKey, ...box },
    { id: quietId, organizationId: ORG, name: `mt-quiet-${quietId.slice(0, 6)}`, role: "openclaw", ...box },
  ]);

  console.log("agent resource history");

  const minute = Math.floor(Date.now() / 60_000) * 60_000;

  await check("an agent's samples land as minute rows; a second sample in one minute and a resent batch are duplicates", async () => {
    // Twenty minutes back, clear of the minutes the clock-ahead check below fills.
    const batch = [sample(minute - 20 * 60_000 + 5_000), sample(minute - 20 * 60_000 + 30_000, { cpu_pct: 99 }), sample(minute - 19 * 60_000 + 1_000, { cpu_pct: 20, disk_volume: "nonsense", extra: "stripped" })];
    const res = await ship(agentId, agentKeys, batch);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { accepted: 2, duplicates: 1 });
    const rows = await minuteRows(agentId);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.bucket.getTime(), minute - 20 * 60_000);
    assert.equal(rows[0]!.cpuPct, 12.5);
    assert.equal(rows[0]!.organizationId, ORG);
    assert.equal(rows[1]!.cpuPct, 20);
    assert.equal(rows[1]!.diskVolume, null);
    const again = await ship(agentId, agentKeys, batch);
    assert.deepEqual(await again.json(), { accepted: 0, duplicates: 3 });
    assert.equal((await minuteRows(agentId)).length, 2);
  });

  await check("a box clock far ahead: the batch moves back as one, so no queued sample is lost; one older than the minute rows are kept is left out", async () => {
    const ahead = Date.now() + 3_600_000;
    const res = await ship(agentId, agentKeys, [sample(ahead - 120_000, { cpu_pct: 75 }), sample(ahead - 60_000, { cpu_pct: 76 }), sample(ahead, { cpu_pct: 77 }), sample(Date.now() - 50 * 3_600_000)]);
    assert.equal(res.status, 200);
    const rows = await minuteRows(agentId);
    // Two from the first check, and all three of these, the newest at our current minute.
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.slice(2).map((r) => r.cpuPct), [75, 76, 77]);
    assert.ok(rows[4]!.bucket.getTime() <= Date.now());
    assert.ok(rows[4]!.bucket.getTime() >= Math.floor(Date.now() / 60_000) * 60_000 - 60_000);
  });

  await check("a clock a little ahead keeps its own minute", async () => {
    const vmId = quietId;
    const keys = generateEd25519Keypair();
    await db.update(vm).set({ vmPublicKey: keys.publicKey }).where(eq(vm.id, vmId));
    const ts = Date.now() + 2 * 60_000;
    const res = await ship(vmId, keys, [sample(ts)]);
    assert.equal(res.status, 200);
    const rows = await minuteRows(vmId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.bucket.getTime(), Math.floor(ts / 60_000) * 60_000);
    await db.delete(agentMetric).where(eq(agentMetric.vmId, vmId));
  });

  await check("samples and audit records in one batch both land", async () => {
    const run = cuid();
    const res = await ship(agentId, agentKeys, [
      sample(minute - 10 * 60_000),
      { source: "agent_run", event_id: cuid(), sequence: 1, occurred_at: Date.now(), status: "started", action: "agent.run.started", run_id: run },
    ]);
    assert.equal(res.status, 200);
    assert.ok(await db.query.agentActivity.findFirst({ where: and(eq(agentActivity.organizationId, ORG), eq(agentActivity.dedupeKey, `run:${run}`)) }));
    assert.equal((await minuteRows(agentId)).length, 6);
  });

  await check("a firewall may not ship samples (403), and nothing is written", async () => {
    const res = await ship(mitmId, mitmKeys, [sample(minute)]);
    assert.equal(res.status, 403);
    assert.equal((await minuteRows(mitmId)).length, 0);
  });

  await check("the series: 96 fifteen-minute points, null where nothing came, the newest sample", async () => {
    const s = await resourceSeries(ORG, agentId);
    assert.equal(s.slots.length, 96);
    assert.equal(s.cpu.length, 96);
    // Most of the day is a gap, not a zero.
    assert.ok(s.cpu.filter((v) => v === null).length >= 92);
    assert.ok(!s.cpu.includes(0));
    assert.equal(s.latest?.cpuPct, 77);
    assert.equal(s.latest?.fresh, true);
    const quiet = await resourceSeries(ORG, quietId);
    assert.equal(quiet.latest, null);
    assert.ok(quiet.mem.every((v) => v === null));
  });

  await check("the series is only for the organization's own agents", async () => {
    await assert.rejects(resourceSeries(OTHER, agentId), /not found/i);
    await assert.rejects(resourceSeries(ORG, mitmId), /not found/i);
  });

  await check("the nightly rollup: minute rows from hours over 48 h old become hour rows, recent ones stay", async () => {
    const now = new Date("2026-10-23T03:00:00Z");
    const h = (iso: string) => new Date(iso);
    const row = (bucket: Date, cpu: number | null, disk: number, vol: string | null, resolution = "minute") => ({
      id: cuid(),
      organizationId: ORG,
      vmId: quietId,
      bucket,
      resolution,
      cpuPct: cpu,
      memPct: 50,
      diskPct: disk,
      diskVolume: vol,
      load1: 1,
    });
    await db.insert(agentMetric).values([
      // 20 October 10:00: three minutes.
      row(h("2026-10-20T10:00:00Z"), 10, 30, "system"),
      row(h("2026-10-20T10:01:00Z"), 20, 35, "data"),
      row(h("2026-10-20T10:59:00Z"), null, 32, null),
      // 21 October 02:00, the last whole hour past 48 h; 03:00 is not past it yet.
      row(h("2026-10-21T02:30:00Z"), 40, 10, "data"),
      row(h("2026-10-21T03:00:00Z"), 60, 10, "data"),
      // An hour row already there for 20 October 10:00, with a lower disk share.
      row(h("2026-10-20T10:00:00Z"), 99, 20, "system", "hour"),
      // Hour rows: 100 days old (pruned) and 80 days old (kept).
      row(h("2026-07-15T00:00:00Z"), 5, 5, "system", "hour"),
      row(h("2026-08-04T00:00:00Z"), 5, 5, "system", "hour"),
    ]);
    const r = await rollupAgentMetrics(now);
    assert.equal(r.minutes, 4);
    assert.equal(r.hours, 2);
    const hours = await db.select().from(agentMetric).where(and(eq(agentMetric.vmId, quietId), eq(agentMetric.resolution, "hour"))).orderBy(asc(agentMetric.bucket));
    const by = Object.fromEntries(hours.map((x) => [x.bucket.toISOString(), x]));
    // The hour already rolled up keeps its averages and takes the higher disk share.
    assert.equal(by["2026-10-20T10:00:00.000Z"]!.cpuPct, 99);
    assert.equal(by["2026-10-20T10:00:00.000Z"]!.diskPct, 35);
    assert.equal(by["2026-10-21T02:00:00.000Z"]!.cpuPct, 40);
    assert.equal(by["2026-10-21T02:00:00.000Z"]!.diskVolume, "data");
    const left = await minuteRows(quietId);
    assert.deepEqual(left.map((x) => x.bucket.toISOString()), ["2026-10-21T03:00:00.000Z"]);
    const pruned = await pruneAgentMetricHours(now);
    assert.ok(pruned.deleted >= 1);
    const kept = await db.select().from(agentMetric).where(and(eq(agentMetric.vmId, quietId), eq(agentMetric.resolution, "hour")));
    assert.ok(!kept.some((x) => x.bucket.toISOString() === "2026-07-15T00:00:00.000Z"));
    assert.ok(kept.some((x) => x.bucket.toISOString() === "2026-08-04T00:00:00.000Z"));
  });

  await check("the rollup of a fresh hour: averages, highest disk, the newest minute's volume", async () => {
    const vmId = cuid();
    const at = (m: number) => new Date(Date.UTC(2026, 9, 1, 8, m));
    await db.insert(agentMetric).values(
      [
        [0, 10, 30, "system"],
        [1, 20, 35, "data"],
        [2, 30, 32, null],
      ].map(([m, cpu, disk, vol]) => ({ id: cuid(), organizationId: ORG, vmId, bucket: at(m as number), resolution: "minute", cpuPct: cpu as number, memPct: 40, diskPct: disk as number, diskVolume: vol as string | null, load1: 0.5 })),
    );
    await rollupAgentMetrics(new Date("2026-10-23T03:00:00Z"));
    const [hour] = await db.select().from(agentMetric).where(eq(agentMetric.vmId, vmId));
    assert.equal(hour!.resolution, "hour");
    assert.equal(hour!.bucket.toISOString(), "2026-10-01T08:00:00.000Z");
    assert.equal(hour!.cpuPct, 20);
    assert.equal(hour!.diskPct, 35);
    assert.equal(hour!.diskVolume, "data");
    assert.equal(hour!.load1, 0.5);
  });

  await check("the Tools view leaves out an older agent's tool_call wrapper rows that succeeded, and keeps a blocked one (T-163)", async () => {
    const tool = (name: string, status: string) => ({
      id: cuid(),
      organizationId: OTHER,
      vmId: null,
      source: "tool_action",
      status,
      occurredAt: new Date(),
      summary: name,
      detail: { toolName: name },
      dedupeKey: `tool:${cuid()}`,
    });
    await db.insert(agentActivity).values([tool("tool_call", "succeeded"), tool("tool_call", "started"), tool("tool_call", "blocked"), tool("dispatch_action", "succeeded"), tool("dispatch_action", "started"), tool("browser", "succeeded")]);
    const out = await runListActivity(OTHER, { source: "tools", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    const shown = out.rows.map((r) => `${r.message}:${r.verdict}`).sort();
    assert.equal(out.rows.length, 2, shown.join(", "));
    assert.ok(out.rows.some((r) => r.message.includes("tool_call") && r.verdict !== "allow"), shown.join(", "));
    assert.ok(out.rows.some((r) => r.message.includes("browser")), shown.join(", "));
  });

  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER);
  if (fails) {
    console.log(`💥 ${fails} failed`);
    process.exit(1);
  }
  console.log("🎉 resource history tests passed");
  process.exit(0);
}

void main();
