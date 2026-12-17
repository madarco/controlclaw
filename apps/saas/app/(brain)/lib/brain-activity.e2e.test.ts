/**
 * DB-backed tests for the brain's Activity (docs/plans/gbrain.md §10): what a brain box may ship,
 * whose row an agent's call becomes, the nightly run's line, and the Brain view that reads them.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain-activity.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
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

const brainKeys = generateEd25519Keypair();
const agentKeys = generateEd25519Keypair();
const brainId = cuid();
const agentId = cuid();
const otherOrgAgent = cuid();

async function ship(vmId: string, keys: { privateKey: string }, records: unknown[]) {
  const token = await signJwt({ vmId }, keys.privateKey);
  return activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
}

const call = (over: Record<string, unknown> = {}) => ({
  source: "brain_call",
  call_id: cuid(),
  ts: Date.now() / 1000,
  agent_vm_id: agentId,
  operation: "put_page",
  ok: true,
  status: "success",
  duration_ms: 341,
  ...over,
});

async function main() {
  const ORG = await createThrowawayOrg("brainact");
  const OTHER = await createThrowawayOrg("brainact2");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: brainId, organizationId: ORG, name: `brain-${brainId.slice(0, 8)}`, role: "gbrain", vmPublicKey: brainKeys.publicKey, ...box },
    { id: agentId, organizationId: ORG, name: `ba-agent-${agentId.slice(0, 6)}`, role: "openclaw", vmPublicKey: agentKeys.publicKey, ...box },
    { id: otherOrgAgent, organizationId: OTHER, name: `ba-other-${otherOrgAgent.slice(0, 6)}`, role: "openclaw", ...box },
  ]);

  console.log("brain activity (ingest + view)");

  await check("an agent's call lands on that agent's row, with no content and a duration", async () => {
    const id = cuid();
    const res = await ship(brainId, brainKeys, [call({ call_id: id })]);
    assert.equal(res.status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `brain:${id}`) });
    assert.equal(row?.vmId, agentId);
    assert.equal(row?.source, "brain_call");
    assert.equal(row?.status, "succeeded");
    assert.equal(row?.summary, "Brain: put_page");
    assert.equal((row?.detail as Record<string, unknown>).durationMs, 341);
    assert.equal((row?.detail as Record<string, unknown>).brainVmId, brainId);
  });

  await check("a brain cannot pin a call on an agent of another organization, or on itself", async () => {
    const a = cuid();
    const b = cuid();
    await ship(brainId, brainKeys, [call({ call_id: a, agent_vm_id: otherOrgAgent }), call({ call_id: b, agent_vm_id: brainId })]);
    for (const id of [a, b]) {
      const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `brain:${id}`) });
      assert.equal(row?.organizationId, ORG);
      assert.equal(row?.vmId, null);
    }
  });

  await check("the same call shipped twice is one row", async () => {
    const id = cuid();
    await ship(brainId, brainKeys, [call({ call_id: id })]);
    await ship(brainId, brainKeys, [call({ call_id: id })]);
    const rows = await db.select().from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.dedupeKey, `brain:${id}`)));
    assert.equal(rows.length, 1);
  });

  await check("the nightly run says what it did and what it cost; a failed one says so", async () => {
    await ship(brainId, brainKeys, [
      { source: "brain_cycle", cycle_id: "2026-10-01T02:31:00.000Z", ts: Date.now() / 1000, status: "ok", exit_code: 0, duration_ms: 195000, cost_usd: 0.0241, model_calls: 88, totals: { pages_extracted: 12, pages_embedded: 3 } },
      { source: "brain_cycle", cycle_id: "2026-10-02T02:31:00.000Z", ts: Date.now() / 1000, status: "partial", exit_code: 1, cost_usd: 0, model_calls: 0, totals: {} },
    ]);
    const ok = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "brain-cycle:2026-10-01T02:31:00.000Z") });
    assert.equal(ok?.vmId, brainId);
    assert.equal(ok?.status, "succeeded");
    assert.equal(ok?.summary, "Nightly run: 12 pages read, 3 pages indexed · $0.02 in 88 model calls");
    const bad = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "brain-cycle:2026-10-02T02:31:00.000Z") });
    assert.equal(bad?.status, "failed");
    assert.equal(bad?.summary, "Nightly run failed: nothing new to do · $0.00");
  });

  await check("the night's facts, retired facts and split pages are counted (T-217)", async () => {
    await ship(brainId, brainKeys, [
      {
        source: "brain_cycle",
        cycle_id: "2026-11-20T03:10:00.000Z",
        ts: Date.now() / 1000,
        status: "ok",
        exit_code: 0,
        cost_usd: 0.0512,
        model_calls: 140,
        totals: { pages_extracted: 48, facts_extracted: 200, facts_retired: 2, relationships_ended: 1, atoms_written: 43, pages_fact_checked: 26, facts_waiting: 0 },
      },
    ]);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "brain-cycle:2026-11-20T03:10:00.000Z") });
    assert.equal(row?.summary, "Nightly run: 48 pages read, 200 facts found, 2 old facts retired, 43 short pages from long ones · $0.05 in 140 model calls");
    assert.equal((row?.detail as { totals: Record<string, number> }).totals.pages_fact_checked, 26);
    await ship(brainId, brainKeys, [{ source: "brain_cycle", cycle_id: "2026-11-21T03:10:00.000Z", ts: Date.now() / 1000, status: "ok", exit_code: 0, cost_usd: 0.001, model_calls: 1, totals: { facts_extracted: 1, facts_retired: 1 } }]);
    const one = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "brain-cycle:2026-11-21T03:10:00.000Z") });
    assert.equal(one?.summary, "Nightly run: 1 fact found, 1 old fact retired · $0.0010 in 1 model call");
  });

  await check("an agent box may not ship brain rows, and a brain may not ship an agent's tool calls", async () => {
    assert.equal((await ship(agentId, agentKeys, [call()])).status, 403);
    const tool = { source: "tool_action", event_id: cuid(), sequence: 1, occurred_at: Date.now(), status: "succeeded", tool_name: "x", tool_call_id: cuid() };
    assert.equal((await ship(brainId, brainKeys, [tool])).status, 403);
  });

  await check("a person's edit, import and export on the brain's pages: who and what, never the page", async () => {
    const fw = cuid();
    await db.insert(vm).values({
      id: fw,
      organizationId: ORG,
      name: `mitm-${fw.slice(0, 8)}`,
      role: "mitm",
      ...box,
      access: {
        at: new Date().toISOString(),
        open: true,
        logs: true,
        whatsapp: true,
        origin: "https://fw.example",
        freeWindow: false,
        pending: null,
        deviceCount: 1,
        devices: [{ deviceId: "dev-ana", userId: "u1", email: "ana@example.test", label: "Chrome on Mac", via: "code", createdAt: new Date().toISOString(), lastUsedAt: new Date().toISOString(), listed: true }],
      },
    });
    const [edit, imp, exp, other] = [cuid(), cuid(), cuid(), cuid()];
    const res = await ship(brainId, brainKeys, [
      { source: "brain_page", event_id: edit, ts: Date.now() / 1000, action: "edit", device_id: "dev-ana", ok: true, count: null, slug: "people/alice", content: "secret" },
      { source: "brain_page", event_id: imp, ts: Date.now() / 1000, action: "import", device_id: "dev-ana", ok: true, count: 240 },
      { source: "brain_page", event_id: exp, ts: Date.now() / 1000, action: "export", device_id: "dev-ana", ok: false },
      { source: "brain_page", event_id: other, ts: Date.now() / 1000, action: "edit", device_id: "dev-unknown", ok: true },
    ]);
    assert.equal(res.status, 200);
    const row = async (id: string) => db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `brain-page:${id}`) });
    const e = await row(edit);
    assert.equal(e?.vmId, brainId);
    assert.equal(e?.source, "brain_page");
    assert.equal(e?.summary, "ana@example.test edited a page on the brain");
    assert.ok(!JSON.stringify(e?.detail).includes("alice") && !JSON.stringify(e?.detail).includes("secret"), "the page reached the console");
    assert.equal((await row(imp))?.summary, "ana@example.test imported a zip into the brain (240 pages)");
    const x = await row(exp);
    assert.equal(x?.status, "failed");
    assert.equal(x?.summary, "ana@example.test exported the brain, which did not finish");
    assert.equal((await row(other))?.summary, "Someone edited a page on the brain");
    // An agent box cannot claim a person's edit on the brain.
    assert.equal((await ship(agentId, agentKeys, [{ source: "brain_page", event_id: cuid(), ts: Date.now() / 1000, action: "edit" }])).status, 403);
    const out = await runListActivity(ORG, { source: "brain", verdict: "all", q: "", limit: 50, offset: 0 }, "owner");
    assert.ok(out.rows.some((r) => r.type === "brain_page" && r.source === "Brain pages" && r.agent === "ana@example.test"));
  });

  await check("the Brain view lists both, newest first, with who called", async () => {
    const out = await runListActivity(ORG, { source: "brain", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    assert.ok(out.rows.some((r) => r.type === "brain_call" && r.agent?.startsWith("ba-agent-") && r.message === "Brain: put_page"));
    assert.ok(out.rows.some((r) => r.type === "brain_cycle" && r.source === "Nightly run"));
    assert.equal(out.counts.block, 2, "the failed run and the export that did not finish");
  });

  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER);
  if (fails) {
    console.error(`\n❌ ${fails} brain activity check(s) failed`);
    process.exit(1);
  }
  console.log("\n🎉 BRAIN ACTIVITY PASSED");
  process.exit(0);
}

void main();
