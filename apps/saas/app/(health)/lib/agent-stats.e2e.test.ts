/**
 * DB-backed tests for the agent Home tab stats (docs/plans/agent-stats.md, steps 1 and 3): the run
 * upsert keeps a run's start, and the timeline's bars, busy share and tasks done over seeded runs.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(health)/lib/agent-stats.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { agentSession } from "@/lib/db/schema/agent-session";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { agentCards, agentTimeline } from "./agent-stats.server";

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
const otherAgent = cuid();

async function ship(records: unknown[]) {
  const token = await signJwt({ vmId: agentId }, keys.privateKey);
  return activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
}

let seq = 0;
const runRec = (runId: string, status: string, ms: number, sessionKey = "agent:main:main") => ({
  source: "agent_run",
  event_id: cuid(),
  sequence: seq++,
  occurred_at: ms,
  status,
  run_id: runId,
  session_key: sessionKey,
  agent_id: "main",
});

let org = "";
let other = "";

async function main() {
  org = await createThrowawayOrg("agentstats");
  other = await createThrowawayOrg("agentstats-other");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: agentId, organizationId: org, name: `as-agent-${agentId.slice(0, 6)}`, role: "openclaw", vmPublicKey: keys.publicKey, ...box },
    { id: otherAgent, organizationId: other, name: `as-other-${otherAgent.slice(0, 6)}`, role: "openclaw", ...box },
  ]);

  console.log("agent stats (ingest + timeline)");

  await check("the finished event moves occurred_at and keeps the start", async () => {
    const t0 = Date.now() - 10 * 60_000;
    assert.equal((await ship([runRec("r-two-batches", "started", t0)])).status, 200);
    assert.equal((await ship([runRec("r-two-batches", "succeeded", t0 + 90_000)])).status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-two-batches") });
    assert.equal(row?.status, "succeeded");
    assert.equal(row?.startedAt?.getTime(), t0);
    assert.equal(row?.occurredAt.getTime(), t0 + 90_000);
  });

  await check("a started and a finished event in one batch keep both ends, in either order", async () => {
    const t0 = Date.now() - 20 * 60_000;
    assert.equal((await ship([runRec("r-one-batch", "succeeded", t0 + 30_000), runRec("r-one-batch", "started", t0)])).status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-one-batch") });
    assert.equal(row?.status, "succeeded");
    assert.equal(row?.startedAt?.getTime(), t0);
    assert.equal(row?.occurredAt.getTime(), t0 + 30_000);
  });

  await check("a started event that arrives after its finished one still sets the start", async () => {
    const t0 = Date.now() - 40 * 60_000;
    assert.equal((await ship([runRec("r-late-start", "succeeded", t0 + 60_000)])).status, 200);
    assert.equal((await ship([runRec("r-late-start", "started", t0)])).status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-late-start") });
    assert.equal(row?.status, "succeeded");
    assert.equal(row?.occurredAt.getTime(), t0 + 60_000);
    assert.equal(row?.startedAt?.getTime(), t0);
  });

  await check("a run's trigger from the box is kept on the row", async () => {
    const t0 = Date.now() - 50 * 60_000;
    assert.equal((await ship([{ ...runRec("r-hb", "succeeded", t0), trigger: "heartbeat" }])).status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-hb") });
    assert.equal((row?.detail as Record<string, unknown>).trigger, "heartbeat");
  });

  await check("a re-shipped started event does not move the start later or undo the end", async () => {
    const row0 = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-two-batches") });
    assert.equal((await ship([runRec("r-two-batches", "started", row0!.startedAt!.getTime())])).status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, "run:r-two-batches") });
    assert.equal(row?.status, "succeeded");
    assert.equal(row?.startedAt?.getTime(), row0!.startedAt!.getTime());
  });

  await check("a session record is kept once, and its end is added when it ends", async () => {
    const t0 = Date.now() - 30 * 60_000;
    const rec = (ended: number | null) => ({ source: "session", kind: "meeting", session_id: "m-ship", started_at: t0, ended_at: ended });
    assert.equal((await ship([rec(null)])).status, 200);
    assert.equal((await ship([rec(null)])).status, 200);
    const rows = await db.select().from(agentSession).where(and(eq(agentSession.vmId, agentId), eq(agentSession.externalId, "m-ship")));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.endedAt, null);
    assert.equal((await ship([rec(t0 + 20 * 60_000)])).status, 200);
    // A late "still going" does not take the end back.
    assert.equal((await ship([rec(null)])).status, 200);
    const [after] = await db.select().from(agentSession).where(and(eq(agentSession.vmId, agentId), eq(agentSession.externalId, "m-ship")));
    assert.equal(after!.startedAt.getTime(), t0);
    assert.equal(after!.endedAt?.getTime(), t0 + 20 * 60_000);
    assert.equal(after!.organizationId, org);
    // A meeting that went on after an end was written (a mode switch): the later end wins, an
    // earlier one never comes back.
    assert.equal((await ship([rec(t0 + 25 * 60_000)])).status, 200);
    assert.equal((await ship([rec(t0 + 10 * 60_000)])).status, 200);
    const [last] = await db.select().from(agentSession).where(and(eq(agentSession.vmId, agentId), eq(agentSession.externalId, "m-ship")));
    assert.equal(last!.endedAt?.getTime(), t0 + 25 * 60_000);
  });

  await check("a session record with anything more keeps only times and a kind; an unknown kind is skipped", async () => {
    const res = await ship([{ source: "session", kind: "meeting", session_id: "m-extra", started_at: Date.now() - 60_000, ended_at: null, title: "Board meeting", transcript: "secret" }, { source: "session", kind: "dinner", session_id: "x", started_at: Date.now(), ended_at: null }]);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { skipped?: number };
    assert.equal(body.skipped, 1);
    const row = await db.query.agentSession.findFirst({ where: eq(agentSession.externalId, "m-extra") });
    assert.deepEqual(Object.keys(row!).sort(), ["createdAt", "endedAt", "externalId", "id", "kind", "organizationId", "startedAt", "vmId"]);
  });

  await db.delete(agentActivity).where(eq(agentActivity.organizationId, org));
  await db.delete(agentSession).where(eq(agentSession.organizationId, org));

  const now = new Date("2026-10-23T14:00:00Z");
  const at = (hhmm: string, day = "2026-10-23") => new Date(`${day}T${hhmm}:00Z`);
  const run = (runId: string, status: string, start: Date, end: Date, sessionKey = "agent:main:main", vmId = agentId, organizationId = org) => ({
    id: cuid(),
    organizationId,
    vmId,
    source: "agent_run",
    status,
    occurredAt: end,
    startedAt: start,
    summary: "run · main",
    detail: { runId, sessionKey },
    dedupeKey: `run:${runId}`,
  });
  const tool = (runId: string, toolName: string, when: Date) => ({
    id: cuid(),
    organizationId: org,
    vmId: agentId,
    source: "tool_action",
    status: "succeeded",
    occurredAt: when,
    startedAt: when,
    summary: toolName,
    detail: { runId, toolName, toolCallId: cuid() },
    dedupeKey: `tool:${cuid()}`,
  });
  await db.insert(agentActivity).values([
    // A chat, a browsing task (the wrapper too), a meeting and an email, all finished.
    run("chat", "succeeded", at("03:00"), at("03:30")),
    run("web", "succeeded", at("05:00"), at("06:00")),
    tool("web", "tool_call", at("05:10")),
    tool("web", "dispatch_action", at("05:10")),
    tool("web", "browser", at("05:10")),
    run("meet", "succeeded", at("08:00"), at("09:00"), "agent:main:meeting-m1"),
    run("mail", "failed", at("10:00"), at("10:10"), "agentmail:abc"),
    // Overlaps the meeting: busy counts the hour once.
    run("chat2", "cancelled", at("08:30"), at("08:31")),
    // Still going, with a tool call a minute ago: reaches now.
    run("live", "started", at("13:30"), at("13:30")),
    tool("live", "browser", at("13:59")),
    // Lost its gateway at 11:20: ends there, not at now.
    run("lost", "started", at("11:00"), at("11:00")),
    tool("lost", "read", at("11:20")),
    // A heartbeat (drawn Scheduled, not counted); left out: a run that ended before the window, another agent, an older row with no start.
    run("hb", "succeeded", at("12:00"), at("12:01"), "agent:main:heartbeat"),
    run("old", "succeeded", at("00:30"), at("01:30")),
    run("theirs", "succeeded", at("12:00"), at("12:30"), "agent:main:main", otherAgent, other),
  ]);
  // A call from the box's session record, with the run it made inside it; a meeting still going.
  await db.insert(agentSession).values([
    { id: cuid(), organizationId: org, vmId: agentId, kind: "call", externalId: "c1", startedAt: at("12:00"), endedAt: at("12:20") },
    { id: cuid(), organizationId: org, vmId: agentId, kind: "meeting", externalId: "m-old", startedAt: at("00:00"), endedAt: at("01:00") },
  ]);
  await db.insert(agentActivity).values(run("callrun", "succeeded", at("12:01"), at("12:02"), "agent:main:voice:call:c1"));
    // A heartbeat in the main session, told apart by its trigger: Scheduled, and not a task done.
  await db.insert(agentActivity).values({ ...run("hb-main", "succeeded", at("07:00"), at("07:01")), detail: { runId: "hb-main", sessionKey: "agent:main:main", trigger: "heartbeat" } });
    // An older row from before `started_at`: read as a point at its end.
  await db.insert(agentActivity).values({ ...run("legacy", "succeeded", at("12:40"), at("12:40")), startedAt: null });

  await check("one bar per run in the window, with its kind and both ends", async () => {
    const t = await agentTimeline(org, agentId, now);
    assert.equal(t.from, "2026-10-23T02:00:00.000Z");
    const bars = t.bars.map((b) => `${b.kind} ${b.start.slice(11, 16)}-${b.end.slice(11, 16)}${b.running ? " running" : ""}`);
    assert.deepEqual(bars, ["chat 03:00-03:30", "web 05:00-06:00", "scheduled 07:00-07:01", "meeting 08:00-09:00", "chat 08:30-08:31", "email 10:00-10:10", "chat 11:00-11:20", "call 12:00-12:20", "scheduled 12:00-12:01", "chat 12:40-12:40", "web 13:30-14:00 running"]);
  });

  await check("busy counts overlapping runs once; tasks done counts succeeded runs", async () => {
    const t = await agentTimeline(org, agentId, now);
    // 30 + 60 + 60 + 10 + 20 + 20 (the call) + 30 minutes over 12 hours.
    assert.equal(Math.round(t.busy * 720), 230);
    // The call's run is drawn by the call, and still counts as a task done.
    assert.equal(t.tasksDone, 5);
  });

  await check("another organization's agent is not found", async () => {
    await assert.rejects(agentTimeline(org, otherAgent, now), /not found/i);
    await assert.rejects(agentCards(org, otherAgent), /not found/i);
  });

  await check("an agent that did nothing: no bars, not busy", async () => {
    const t = await agentTimeline(other, otherAgent, new Date("2026-10-24T14:00:00Z"));
    assert.deepEqual(t.bars, []);
    assert.equal(t.busy, 0);
    assert.equal(t.tasksDone, 0);
  });

  if (fails) throw new Error(`${fails} check(s) failed`);
}

main()
  .then(() => console.log("agent stats e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
