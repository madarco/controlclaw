/**
 * DB-backed tests for agent-stats steps 4 and 5 (docs/plans/agent-stats.md): a run's title through
 * the ingest, the timeline's hover, what each agent is busy with on the Overview card, and Last
 * actions on the Home tab.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(health)/lib/agent-now.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { agentSession } from "@/lib/db/schema/agent-session";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { loadAgentLive } from "@/app/(agents)/lib/agent-live.server";
import { agentTimeline } from "./agent-stats.server";
import { agentLastActions } from "./agent-now.server";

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
const agentId = cuid();
const busyAgent = cuid();
const meetingAgent = cuid();
const quietAgent = cuid();
const otherAgent = cuid();

async function ship(records: unknown[]) {
  const token = await signJwt({ vmId: agentId }, keys.privateKey);
  return activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
}

let seq = 0;
const runRec = (runId: string, status: string, ms: number, extra: Record<string, unknown> = {}) => ({
  source: "agent_run",
  event_id: cuid(),
  sequence: seq++,
  occurred_at: ms,
  status,
  run_id: runId,
  session_key: "agent:main:main",
  agent_id: "main",
  ...extra,
});
const titleOf = async (runId: string) =>
  ((await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `run:${runId}`) }))?.detail as Record<string, unknown> | undefined)?.title;

let org = "";
let other = "";

async function main() {
  org = await createThrowawayOrg("agentnow");
  other = await createThrowawayOrg("agentnow-other");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: agentId, organizationId: org, name: `an-agent-${agentId.slice(0, 6)}`, role: "openclaw", vmPublicKey: keys.publicKey, ...box },
    { id: busyAgent, organizationId: org, name: `an-busy-${busyAgent.slice(0, 6)}`, role: "openclaw", ...box },
    { id: meetingAgent, organizationId: org, name: `an-meet-${meetingAgent.slice(0, 6)}`, role: "openclaw", ...box },
    { id: quietAgent, organizationId: org, name: `an-quiet-${quietAgent.slice(0, 6)}`, role: "openclaw", ...box },
    { id: otherAgent, organizationId: other, name: `an-other-${otherAgent.slice(0, 6)}`, role: "openclaw", ...box },
  ]);

  console.log("agent now (titles, doing, last actions)");

  await check("the finished record's title lands on the run, and the timeline's bar has it", async () => {
    const t0 = Date.now() - 10 * 60_000;
    assert.equal((await ship([runRec("r-title", "started", t0)])).status, 200);
    assert.equal(await titleOf("r-title"), undefined);
    assert.equal((await ship([runRec("r-title", "succeeded", t0 + 60_000, { title: "Find flights Milan → Lisbon" })])).status, 200);
    assert.equal(await titleOf("r-title"), "Find flights Milan → Lisbon");
    const t = await agentTimeline(org, agentId);
    assert.equal(t.bars.find((b) => b.start === new Date(t0).toISOString())?.title, "Find flights Milan → Lisbon");
  });

  await check("a later record without a title keeps the one the row has; a batch keeps it too", async () => {
    const t0 = Date.now() - 20 * 60_000;
    assert.equal((await ship([runRec("r-title", "succeeded", Date.now() - 9 * 60_000)])).status, 200);
    assert.equal(await titleOf("r-title"), "Find flights Milan → Lisbon");
    assert.equal((await ship([runRec("r-batch", "started", t0, { title: "Summarize my inbox" }), runRec("r-batch", "succeeded", t0 + 5000)])).status, 200);
    assert.equal(await titleOf("r-batch"), "Summarize my inbox");
  });

  await check("a title on the older record still lands: in one batch, or in a later one", async () => {
    const t0 = Date.now() - 30 * 60_000;
    assert.equal((await ship([runRec("r-order", "succeeded", t0 + 5000), runRec("r-order", "started", t0, { title: "Plan the offsite" })])).status, 200);
    assert.equal(await titleOf("r-order"), "Plan the offsite");
    assert.equal((await ship([runRec("r-late", "succeeded", t0 + 5000)])).status, 200);
    assert.equal((await ship([runRec("r-late", "started", t0, { title: "Late title" })])).status, 200);
    assert.equal(await titleOf("r-late"), "Late title");
  });

  await check("a heartbeat keeps no title: one its start borrowed from a message is dropped", async () => {
    const t0 = Date.now() - 40 * 60_000;
    assert.equal((await ship([runRec("r-hb-title", "started", t0, { title: "Old message" })])).status, 200);
    assert.equal(await titleOf("r-hb-title"), "Old message");
    assert.equal((await ship([runRec("r-hb-title", "succeeded", t0 + 5000, { trigger: "heartbeat" })])).status, 200);
    assert.equal(await titleOf("r-hb-title"), undefined);
    // In one batch, either order.
    assert.equal((await ship([runRec("r-hb-batch", "succeeded", t0 + 5000, { trigger: "cron" }), runRec("r-hb-batch", "started", t0, { title: "Old message" })])).status, 200);
    assert.equal(await titleOf("r-hb-batch"), undefined);
  });

  await check("a title over 120 characters is dropped, not the record", async () => {
    const res = await ship([runRec("r-long", "succeeded", Date.now() - 60_000, { title: "x".repeat(200) })]);
    assert.equal(res.status, 200);
    assert.equal(await titleOf("r-long"), undefined);
    assert.ok(await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-long") }));
  });

  const now = new Date();
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  const row = (vmId: string, organizationId: string, source: string, status: string, at: Date, detail: Record<string, unknown> = {}) => ({
    id: cuid(),
    organizationId,
    vmId,
    source,
    status,
    occurredAt: at,
    startedAt: source === "egress" ? null : at,
    summary: source,
    detail,
    dedupeKey: `${source}:${cuid()}`,
  });
  await db.insert(agentActivity).values([
    // busyAgent: a heartbeat going (left out), an older abandoned run, and a run asked for 70 min
    // ago that is alive through a tool call 2 min ago.
    row(busyAgent, org, "agent_run", "started", ago(3), { runId: "hb", sessionKey: "agent:main:main", trigger: "heartbeat" }),
    row(busyAgent, org, "agent_run", "started", ago(300), { runId: "dead", sessionKey: "agent:main:main" }),
    row(busyAgent, org, "agent_run", "started", ago(70), { runId: "live", sessionKey: "agent:main:main", title: "Research CRM vendors" }),
    row(busyAgent, org, "tool_action", "succeeded", ago(2), { runId: "live", toolName: "browser" }),
    row(busyAgent, org, "agent_run", "started", ago(1), { runId: "cron", sessionKey: "agent:main:cron:job:run:1" }),
    // meetingAgent: a run going and an open meeting; the meeting wins.
    row(meetingAgent, org, "agent_run", "started", ago(1), { runId: "m-run", sessionKey: "agent:main:main" }),
    // quietAgent: its last run finished.
    row(quietAgent, org, "agent_run", "succeeded", ago(1), { runId: "q", sessionKey: "agent:main:main", title: "Done thing" }),
    // otherAgent, another org: going, never seen from `org`.
    row(otherAgent, other, "agent_run", "started", ago(1), { runId: "o", sessionKey: "agent:main:main", title: "Secret" }),
  ]);
  await db.insert(agentSession).values({ id: cuid(), organizationId: org, vmId: meetingAgent, kind: "meeting", externalId: "m1", startedAt: ago(12) });

  await check("what each agent is busy with: the run asked for, a meeting over a run, nothing for the rest", async () => {
    const { byVm } = await loadAgentLive({ organizationId: org, vmIds: [busyAgent, meetingAgent, quietAgent, otherAgent], memberRole: "owner", now });
    assert.deepEqual(byVm.get(busyAgent)?.doing, { kind: "working", title: "Research CRM vendors", since: ago(70).toISOString() });
    assert.equal(byVm.get(meetingAgent)?.doing?.kind, "meeting");
    assert.equal(byVm.get(meetingAgent)?.doing?.since, ago(12).toISOString());
    assert.equal(byVm.get(quietAgent)?.doing, null);
    assert.equal(byVm.get(otherAgent)?.doing, null);
  });

  await db.insert(agentActivity).values([
    row(quietAgent, org, "tool_action", "succeeded", ago(5), { toolName: "tool_call" }),
    // The same wrapper as OpenClaw 2026.10.10 names it.
    row(quietAgent, org, "tool_action", "succeeded", ago(5), { toolName: "dispatch_action" }),
    row(quietAgent, org, "tool_action", "succeeded", ago(5), { toolName: "browser" }),
    row(quietAgent, org, "tool_action", "failed", ago(4), { toolName: "exec" }),
    row(quietAgent, org, "egress", "allowed", ago(6), { method: "GET", host: "www.skyscanner.net", durationMs: 300 }),
    row(quietAgent, org, "egress", "allowed", ago(3), { method: "POST", host: "api.telegram.org", durationMs: 30_000 }),
    row(quietAgent, org, "egress", "blocked", ago(2), { method: "POST", host: "evil.example", durationMs: 40 }),
    row(otherAgent, other, "egress", "allowed", ago(1), { method: "GET", host: "other.example" }),
  ]);
  await db.insert(permissionRequest).values([
    { id: cuid(), organizationId: org, vmId: quietAgent, kind: "egress", title: "Pay €96 on ryanair.com", status: "pending", createdAt: ago(30) },
    { id: cuid(), organizationId: org, vmId: quietAgent, kind: "egress", title: "Old and answered", status: "approved", createdAt: ago(1) },
  ]);

  await check("last actions: open approvals first, then tools and requests by time, without wrappers or long-polls", async () => {
    const items = await agentLastActions(org, quietAgent, now);
    assert.deepEqual(
      items.map((i) => [i.kind, i.what, i.host, i.verdict]),
      [
        ["approval", "Pay €96 on ryanair.com", null, "ask"],
        ["request", "POST", "evil.example", "block"],
        ["tool", "exec", null, "error"],
        ["tool", "browser", null, "allow"],
        ["request", "GET", "www.skyscanner.net", "allow"],
      ],
    );
    assert.ok(items[0]!.requestId);
  });

  await check("an older agent's heartbeats (no trigger, no title, every 30 min) are Scheduled and not tasks", async () => {
    const before = await agentTimeline(org, quietAgent, now);
    await db.insert(agentActivity).values([200, 170, 140].map((m) => row(quietAgent, org, "agent_run", "succeeded", ago(m), { runId: `old-hb-${m}`, sessionKey: "agent:main:main" })));
    const t = await agentTimeline(org, quietAgent, now);
    assert.equal(t.bars.filter((b) => b.kind === "scheduled").length, 3);
    assert.equal(t.tasksDone, before.tasksDone);
    assert.equal(t.busy, before.busy);
  });

  await check("an older agent's heartbeat going now is Idle on the card, not Working", async () => {
    const oldAgent = cuid();
    await db.insert(vm).values({ id: oldAgent, organizationId: org, name: `an-old-${oldAgent.slice(0, 6)}`, role: "openclaw", provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" });
    await db.insert(agentActivity).values([
      row(oldAgent, org, "agent_run", "succeeded", ago(61), { runId: "ob1", sessionKey: "agent:main:main" }),
      row(oldAgent, org, "agent_run", "succeeded", ago(31), { runId: "ob2", sessionKey: "agent:main:main" }),
      row(oldAgent, org, "agent_run", "started", ago(1), { runId: "ob3", sessionKey: "agent:main:main" }),
    ]);
    assert.equal((await loadAgentLive({ organizationId: org, vmIds: [oldAgent], memberRole: "owner", now })).byVm.get(oldAgent)?.doing, null);
    // A direct message going now, on the same agent, a few minutes off the beat: Working.
    await db.insert(agentActivity).values(row(oldAgent, org, "agent_run", "started", ago(0.5), { runId: "ob-dm", sessionKey: "agent:main:main" }));
    assert.equal((await loadAgentLive({ organizationId: org, vmIds: [oldAgent], memberRole: "owner", now })).byVm.get(oldAgent)?.doing?.kind, "working");
  });

  await check("another organization's agent is not found", async () => {
    await assert.rejects(agentLastActions(org, otherAgent, now), /not found/i);
  });

  if (fails) throw new Error(`${fails} check(s) failed`);
}

main()
  .then(() => console.log("agent now e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
