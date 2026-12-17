/**
 * DB-backed tests for the brain's own settings (T-217): "Save what it learns automatically" per
 * agent, and the model for the brain's own calls. No boxes: the calls to the agent and the brain
 * are recorded by the test.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain-settings.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { brain, brainConnection, brainStat } from "@/lib/db/schema/brain";
import { event } from "@/lib/db/schema/events";
import { captureOn, runReconcileBrainSettings, runSetBrainCapture, runSetBrainModel, syncAgentCapture, type BrainSettingsDeps } from "./brain-settings.server";
import { runGetBrain } from "./brain.server";
import { brainNightUsd } from "./brain-models";

let ORG = "";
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

const brainVmId = cuid();
const rw = cuid();
const ro = cuid();
const stopped = cuid();
const brainId = cuid();
const ADMIN = { userId: "test-user-brains", memberRole: "admin" };
const MEMBER = { userId: "test-user-brains-m", memberRole: "member" };

let sent: Array<[string, string, unknown]> = [];
let failAgent = false;
let failBrain = false;
const deps: BrainSettingsDeps = {
  sendCapture: async (agent, enabled) => {
    if (failAgent) throw new Error("agent down");
    sent.push(["capture", agent.id, enabled]);
  },
  sendModel: async (box, model) => {
    if (failBrain) throw new Error("brain down");
    sent.push(["model", box.id, model]);
  },
};

const connectionOf = (agentVmId: string) => db.query.brainConnection.findFirst({ where: and(eq(brainConnection.brainId, brainId), eq(brainConnection.agentVmId, agentVmId)) });
async function lastEvent(type: string) {
  const rows = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type))).orderBy(desc(event.createdAt)).limit(1);
  return rows[0];
}

async function main() {
  ORG = await createThrowawayOrg("brains");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: brainVmId, organizationId: ORG, name: `brain-bs-${brainVmId.slice(0, 6)}`, status: "running", role: "gbrain", privateIp: "10.0.0.9", ...box },
    { id: rw, organizationId: ORG, name: `bs-rw-${rw.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
    { id: ro, organizationId: ORG, name: `bs-ro-${ro.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
    { id: stopped, organizationId: ORG, name: `bs-off-${stopped.slice(0, 6)}`, status: "off", role: "openclaw", privateIp: "10.0.0.5", ...box },
  ]);
  await db.insert(brain).values({ id: brainId, organizationId: ORG, vmId: brainVmId, size: "small" });
  await db.insert(brainConnection).values([
    { id: cuid(), organizationId: ORG, brainId, agentVmId: rw, scope: "read_write" },
    { id: cuid(), organizationId: ORG, brainId, agentVmId: ro, scope: "read" },
    { id: cuid(), organizationId: ORG, brainId, agentVmId: stopped, scope: "read_write" },
  ]);

  console.log("brain settings (T-217)");

  await check("on by default for a connection, but only a Read and write one acts on it", async () => {
    assert.equal((await connectionOf(rw))?.autoCapture, true);
    assert.equal(captureOn({ scope: "read_write", autoCapture: true }), true);
    assert.equal(captureOn({ scope: "read", autoCapture: true }), false);
    assert.equal(captureOn({ scope: "read_write", autoCapture: false }), false);
    assert.equal(captureOn(null), false);
  });

  await check("the page shows each connection's switch, Luna, and both night estimates", async () => {
    await db.insert(brainStat).values({ id: cuid(), organizationId: ORG, boxId: brainVmId, ts: new Date(), pageCount: 1000, chunkCount: 3000 });
    const v = await runGetBrain(ORG, "member", { plan: async () => "team", call: async () => ({ active: true, status: "active" }) });
    assert.equal(v.brain?.agents.find((a) => a.vmId === rw)?.connection?.autoCapture, true);
    assert.equal(v.brain?.model, "gpt-5.6-luna");
    assert.equal(v.brain?.pageCount, 1000);
    assert.deepEqual(
      v.brain?.models.map((m) => [m.id, m.nightUsd]),
      [
        ["gpt-5.6-luna", brainNightUsd("gpt-5.6-luna", 1000)],
        ["gpt-5.6-terra", brainNightUsd("gpt-5.6-terra", 1000)],
      ],
    );
    assert.ok(brainNightUsd("gpt-5.6-terra", 1000) > brainNightUsd("gpt-5.6-luna", 1000));
    assert.equal(brainNightUsd("gpt-5.6-luna", 10), brainNightUsd("gpt-5.6-luna", 200), "a small brain still pays for the fixed steps");
  });

  await check("a member cannot change them; an agent without a connection is not found", async () => {
    await assert.rejects(runSetBrainCapture(ORG, MEMBER, { agentVmId: rw, enabled: false }, deps), /owners and admins/);
    await assert.rejects(runSetBrainModel(ORG, MEMBER, { model: "gpt-5.6-terra" }, deps), /owners and admins/);
    await assert.rejects(runSetBrainCapture(ORG, ADMIN, { agentVmId: brainVmId, enabled: false }, deps), /doesn’t use the brain/);
    await assert.rejects(runSetBrainCapture("other-org", ADMIN, { agentVmId: rw, enabled: false }, deps), /no brain/);
    assert.deepEqual(sent, []);
  });

  await check("off: recorded, sent to the agent, and an event; no code", async () => {
    sent = [];
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: rw, enabled: false }, deps);
    assert.equal((await connectionOf(rw))?.autoCapture, false);
    assert.deepEqual(sent, [["capture", rw, false]]);
    const e = await lastEvent("brain.capture.changed");
    assert.equal((e?.payload as { enabled: boolean }).enabled, false);
  });

  await check("off is recorded even when the agent does not answer (the hourly job sends it again)", async () => {
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: rw, enabled: true }, deps);
    failAgent = true;
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: rw, enabled: false }, deps);
    assert.equal((await connectionOf(rw))?.autoCapture, false);
    failAgent = false;
  });

  await check("on: the agent has to take it first, and has to be running", async () => {
    failAgent = true;
    await assert.rejects(runSetBrainCapture(ORG, ADMIN, { agentVmId: rw, enabled: true }, deps), /didn’t answer/);
    assert.equal((await connectionOf(rw))?.autoCapture, false);
    failAgent = false;
    sent = [];
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: rw, enabled: true }, deps);
    assert.deepEqual(sent, [["capture", rw, true]]);
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: stopped, enabled: false }, deps);
    await assert.rejects(runSetBrainCapture(ORG, ADMIN, { agentVmId: stopped, enabled: true }, deps), /Start the agent/);
  });

  await check("a read-only agent's switch is kept but never sent on", async () => {
    sent = [];
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: ro, enabled: false }, deps);
    await runSetBrainCapture(ORG, ADMIN, { agentVmId: ro, enabled: true }, deps);
    assert.equal((await connectionOf(ro))?.autoCapture, true);
    assert.deepEqual(sent, [["capture", ro, false]]);
    sent = [];
    await syncAgentCapture(ORG, ro, deps);
    assert.deepEqual(sent, [["capture", ro, false]]);
  });

  await check("the model: sent to the brain first, then recorded with an event", async () => {
    failBrain = true;
    await assert.rejects(runSetBrainModel(ORG, ADMIN, { model: "gpt-5.6-terra" }, deps), /didn’t take the model/);
    assert.equal((await db.query.brain.findFirst({ where: eq(brain.id, brainId) }))?.model, "gpt-5.6-luna");
    failBrain = false;
    sent = [];
    await runSetBrainModel(ORG, ADMIN, { model: "gpt-5.6-terra" }, deps);
    assert.deepEqual(sent, [["model", brainVmId, "gpt-5.6-terra"]]);
    assert.equal((await db.query.brain.findFirst({ where: eq(brain.id, brainId) }))?.model, "gpt-5.6-terra");
    const e = await lastEvent("brain.model.changed");
    assert.equal((e?.payload as { from: string }).from, "gpt-5.6-luna");
  });

  await check("a stopped brain, or one whose disk is locked, cannot change model", async () => {
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, brainVmId));
    await assert.rejects(runSetBrainModel(ORG, ADMIN, { model: "gpt-5.6-luna" }, deps), /isn’t running/);
    await db.update(vm).set({ status: "running", diskState: "locked" }).where(eq(vm.id, brainVmId));
    await assert.rejects(runSetBrainModel(ORG, ADMIN, { model: "gpt-5.6-luna" }, deps), /disk is locked/);
    await db.update(vm).set({ diskState: "unlocked" }).where(eq(vm.id, brainVmId));
  });

  await check("every hour: the model to the brain, each running Read and write agent its switch (not a read-only one)", async () => {
    sent = [];
    const r = await runReconcileBrainSettings(deps);
    const mine = sent.filter(([, id]) => [brainVmId, rw, ro, stopped].includes(id));
    assert.deepEqual(
      mine.sort(),
      [
        ["capture", rw, true],
        ["model", brainVmId, "gpt-5.6-terra"],
      ].sort(),
    );
    assert.ok(r.models >= 1 && r.switches >= 1);
  });

  await deleteThrowawayOrg(ORG);
  if (fails) {
    console.error(`\n❌ ${fails} brain settings check(s) failed`);
    process.exit(1);
  }
  console.log("\n🎉 BRAIN SETTINGS PASSED");
  process.exit(0);
}

void main();
