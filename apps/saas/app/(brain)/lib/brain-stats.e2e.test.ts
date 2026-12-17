/**
 * DB-backed tests for the Brain Overview (docs/plans/brain-overview-charts.md): the `brain_stats`
 * sink (who may ship it, a resent batch, the caps), the cards, the feed, growth, per agent, the
 * nightly thinning, and that every operation the database has seen is in one of the lists.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain-stats.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { brain, brainStat } from "@/lib/db/schema/brain";
import { agentActivity } from "@/lib/db/schema/activity";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { knownOp } from "./brain-stats";
import { pruneBrainStats, runBrainOverview, seenBrainOperations } from "./brain-stats.server";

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

const brainKeys = generateEd25519Keypair();
const agentKeys = generateEd25519Keypair();
const brainId = cuid();
const oldBrainId = cuid();
const agentA = cuid();
const agentB = cuid();

async function ship(vmId: string, keys: { privateKey: string }, records: unknown[]) {
  const token = await signJwt({ vmId }, keys.privateKey);
  return activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
}

const H = 3_600_000;
const D = 24 * H;
// Noon UTC today: "today" and "yesterday to the same time" are then 12 hours each.
const NOW = new Date(Math.floor(Date.now() / D) * D + 12 * H);
const at = (msBeforeNow: number) => new Date(NOW.getTime() - msBeforeNow);

function callRow(ORG: string, vmId: string | null, operation: string, when: Date, over: { status?: string; durationMs?: number; box?: string } = {}) {
  return {
    id: cuid(),
    organizationId: ORG,
    vmId,
    source: "brain_call",
    status: over.status ?? "succeeded",
    occurredAt: when,
    summary: `Brain: ${operation}`,
    detail: { operation, durationMs: over.durationMs ?? 100, status: "success", brainVmId: over.box ?? brainId },
    dedupeKey: `brain:${cuid()}`,
  };
}

const stats = (over: Record<string, unknown> = {}) => ({
  source: "brain_stats",
  ts: Math.floor(Date.now() / 1000),
  page_count: 100,
  chunk_count: 300,
  pages_by_type: { person: 60, meeting: 40 },
  disk_used_bytes: 1_300_000_000,
  disk_free_bytes: 38_700_000_000,
  ...over,
});

async function main() {
  const ORG = await createThrowawayOrg("brainstat");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: brainId, organizationId: ORG, name: `brain-${brainId.slice(0, 8)}`, role: "gbrain", vmPublicKey: brainKeys.publicKey, ...box },
    { id: oldBrainId, organizationId: ORG, name: `brain-old-${oldBrainId.slice(0, 6)}`, role: "gbrain", ...box },
    { id: agentA, organizationId: ORG, name: `bs-alpha-${agentA.slice(0, 6)}`, role: "openclaw", vmPublicKey: agentKeys.publicKey, ...box },
    { id: agentB, organizationId: ORG, name: `bs-beta-${agentB.slice(0, 6)}`, role: "openclaw", ...box },
  ]);
  await db.insert(brain).values({ id: cuid(), organizationId: ORG, vmId: brainId, size: "small" });

  console.log("brain stats (sink + overview)");

  await check("a brain's counts land in brain_stat; the same reading shipped twice is one row", async () => {
    const ts = Math.floor(Date.now() / 1000) - 600;
    const r = stats({ ts });
    const res = await ship(brainId, brainKeys, [r]);
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { accepted: number }).accepted, 1);
    const again = await ship(brainId, brainKeys, [r]);
    assert.equal(((await again.json()) as { accepted: number }).accepted, 0);
    const rows = await db.select().from(brainStat).where(and(eq(brainStat.boxId, brainId), eq(brainStat.ts, new Date(ts * 1000))));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.organizationId, ORG);
    assert.deepEqual(rows[0]!.byType, { person: 60, meeting: 40 });
    assert.equal(rows[0]!.diskUsedBytes, 1_300_000_000);
  });

  await check("a type that is not one of GBrain's base types is stored as other, never by name", async () => {
    const ts = Math.floor(Date.now() / 1000) - 300;
    await ship(brainId, brainKeys, [stats({ ts, pages_by_type: { person: 2, "acme-merger-secret": 3 } })]);
    const row = await db.query.brainStat.findFirst({ where: and(eq(brainStat.boxId, brainId), eq(brainStat.ts, new Date(ts * 1000))) });
    assert.deepEqual(row?.byType, { person: 2, other: 3 });
  });

  await check("an agent may not ship a brain's counts", async () => {
    assert.equal((await ship(agentA, agentKeys, [stats()])).status, 403);
  });

  await check("too many types, a long name, a reading from the future: refused or dropped", async () => {
    const many = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`t${i}`, 1]));
    const res = await ship(brainId, brainKeys, [stats({ pages_by_type: many }), stats({ pages_by_type: { ["x".repeat(41)]: 1 } })]);
    assert.equal(res.status, 400);
    const future = Math.floor(Date.now() / 1000) + 3600;
    const f = await ship(brainId, brainKeys, [stats({ ts: future })]);
    assert.equal(((await f.json()) as { accepted: number }).accepted, 0);
  });

  // The rest reads rows written straight into the tables, at times around NOW.
  await db.delete(brainStat).where(eq(brainStat.organizationId, ORG));
  await db.insert(agentActivity).values([
    // Today: 3 searches (2 by A, 1 by B), 2 saves by A in one quarter hour, a failed save, a read.
    callRow(ORG, agentA, "search", at(1 * H), { durationMs: 100 }),
    callRow(ORG, agentA, "query", at(1 * H + 60_000), { durationMs: 300 }),
    callRow(ORG, agentB, "search", at(3 * H), { durationMs: 200 }),
    callRow(ORG, agentA, "put_page", at(2 * H + 60_000)),
    callRow(ORG, agentA, "add_tag", at(2 * H + 120_000)),
    callRow(ORG, agentB, "put_page", at(30 * 60_000), { status: "failed" }),
    callRow(ORG, agentA, "get_page", at(4 * H)),
    // Yesterday before this time: 1 search; after this time: 1 more (not counted against today).
    callRow(ORG, agentB, "search", at(D + H)),
    callRow(ORG, agentB, "search", at(D - H)),
    // Five days ago: a save by B.
    callRow(ORG, agentB, "put_page", at(5 * D)),
    // The old brain's calls are not this brain's.
    callRow(ORG, agentA, "search", at(H), { box: oldBrainId }),
  ]);
  await db.insert(brainStat).values([
    // Day -3 (two readings; the day's last counts), nothing on day -2, two readings today.
    { id: cuid(), organizationId: ORG, boxId: brainId, ts: at(3 * D + H), pageCount: 90, chunkCount: 1, byType: { person: 60, meeting: 30 } },
    { id: cuid(), organizationId: ORG, boxId: brainId, ts: at(3 * D), pageCount: 95, chunkCount: 1, byType: { person: 60, meeting: 35 } },
    { id: cuid(), organizationId: ORG, boxId: brainId, ts: at(2 * H), pageCount: 100, chunkCount: 1, byType: { person: 62, meeting: 38 } },
    { id: cuid(), organizationId: ORG, boxId: brainId, ts: at(H), pageCount: 100, chunkCount: 1, byType: { person: 62, meeting: 38 }, diskUsedBytes: 5, diskFreeBytes: 95 },
    { id: cuid(), organizationId: ORG, boxId: oldBrainId, ts: at(H / 2), pageCount: 9999, chunkCount: 1, byType: { note: 9999 } },
  ]);

  const view = await runBrainOverview(ORG, { now: NOW });

  await check("cards: searches and saves today against yesterday, the median answer, the last save", async () => {
    assert.equal(view.searches.today, 3);
    assert.equal(view.searches.yesterday, 1);
    assert.equal(view.saves.today, 2, "the failed save does not count");
    assert.equal(view.answerMs.today, 200);
    assert.equal(view.hours.length, 24);
    assert.equal(view.searches.hourly.reduce((a, b) => a + b, 0), 4, "the last 24 hours hold yesterday's late search too");
    assert.equal(view.lastSavedAt, at(2 * H + 60_000).toISOString());
  });

  await check("the latest reading is this brain's, with its disk", async () => {
    assert.equal(view.latest?.pageCount, 100);
    assert.equal(view.latest?.diskFreeBytes, 95);
  });

  await check("feed: saves grouped by agent per quarter hour, count changes, newest first", async () => {
    const saves = view.feed.filter((f) => f.kind === "saves");
    const changes = view.feed.filter((f) => f.kind === "changes");
    assert.deepEqual(
      saves.map((s) => s.kind === "saves" && [s.agentVmId, s.count]),
      [
        [agentA, 2],
        [agentB, 1],
      ],
    );
    // -3d+1h → -3d: +5 meetings; -3d → -2h: +2 people, +3 meetings (across the days without
    // readings); -2h → -1h: nothing.
    assert.equal(changes.length, 2);
    const newest = changes[0]!;
    assert.ok(newest.kind === "changes");
    assert.deepEqual(newest.changes.map((c) => [c.key, c.delta]), [["meeting", 3], ["person", 2]]);
    const times = view.feed.map((f) => f.at);
    assert.deepEqual([...times].sort().reverse(), times);
  });

  await check("growth: a count from before the window carries into its first days", async () => {
    const id = cuid();
    await db.insert(brainStat).values({ id, organizationId: ORG, boxId: brainId, ts: at(40 * D), pageCount: 80, chunkCount: 1, byType: {} });
    const v = await runBrainOverview(ORG, { now: NOW });
    assert.equal(v.growth[0]!.pages, 80);
    assert.equal(v.growth.at(-1)!.pages, 100);
    await db.delete(brainStat).where(eq(brainStat.id, id));
  });

  await check("growth: 30 days, empty before the first reading, carried over a day without one", async () => {
    assert.equal(view.growth.length, 30);
    const last4 = view.growth.slice(-4);
    assert.deepEqual(
      last4.map((d) => [d.pages, d.saves]),
      [
        [95, 0],
        [95, 0],
        [95, 0],
        [100, 2],
      ],
    );
    assert.equal(view.growth[0]!.pages, null);
    assert.equal(view.growth.reduce((a, d) => a + d.saves, 0), 3);
  });

  await check("per agent: searches and saves over 30 days, busiest first", async () => {
    assert.deepEqual(
      view.agents.map((a) => [a.vmId, a.searches, a.saves]),
      [
        [agentA, 2, 2],
        [agentB, 3, 1],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
  });

  await check("an organization with no brain gets an empty view", async () => {
    const OTHER = await createThrowawayOrg("brainstat2");
    const empty = await runBrainOverview(OTHER, { now: NOW });
    assert.equal(empty.latest, null);
    assert.equal(empty.feed.length, 0);
    await deleteThrowawayOrg(OTHER);
  });

  await check("nightly: 15-minute readings for a week, then the one nearest noon UTC, for a year", async () => {
    await db.delete(brainStat).where(eq(brainStat.organizationId, ORG));
    const day = (n: number, h: number) => new Date(Math.floor(NOW.getTime() / D) * D - n * D + h * H);
    await db.insert(brainStat).values(
      [day(10, 1), day(10, 11), day(10, 23), day(3, 1), day(3, 2), day(400, 1)].map((ts) => ({ id: cuid(), organizationId: ORG, boxId: brainId, ts, pageCount: 1, chunkCount: 1, byType: {} })),
    );
    const r = await pruneBrainStats(NOW);
    assert.ok(r.thinned >= 2 && r.expired >= 1);
    const left = (await db.select({ ts: brainStat.ts }).from(brainStat).where(eq(brainStat.organizationId, ORG))).map((x) => x.ts.getTime()).sort();
    assert.deepEqual(left, [day(10, 11), day(3, 1), day(3, 2)].map((d) => d.getTime()).sort());
  });

  await check("every operation the database has seen is a search, a save or a known other", async () => {
    const unknown = (await seenBrainOperations()).filter((o) => !knownOp(o));
    assert.deepEqual(unknown, [], `add these to packages/console-ui/src/lib/brain-stats.ts: ${unknown.join(", ")}`);
  });

  await deleteThrowawayOrg(ORG);
  if (fails) {
    console.error(`\n❌ ${fails} brain stats check(s) failed`);
    process.exit(1);
  }
  console.log("\n🎉 BRAIN STATS PASSED");
  process.exit(0);
}

void main();
