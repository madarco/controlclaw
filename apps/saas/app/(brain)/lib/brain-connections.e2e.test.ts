/**
 * DB-backed tests for connecting agents to the brain (docs/plans/gbrain.md §5), control-plane half:
 * what is refused and why, the round trip through a (simulated) firewall heartbeat, the code step,
 * disconnects, and what deleting an agent queues.
 *
 * No boxes: the firewall is played by `POST /api/vm-agent/firewall` beats signed with its key.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain-connections.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { brain, brainChange, brainConnection } from "@/lib/db/schema/brain";
import { event } from "@/lib/db/schema/events";
import { decryptSecret } from "@/lib/secrets-crypto";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import {
  queueBrainForget,
  runCancelBrainChange,
  runConfirmBrainChange,
  runConnectAgent,
  runDisconnectAgent,
  runGetBrainChange,
  summarizeBrainChange,
} from "./brain-connections.server";
import { runGetBrain } from "./brain.server";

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

const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const brainVmId = cuid();
const agentA = cuid();
const agentB = cuid();
const looseId = cuid();
const stoppedId = cuid();
const brainId = cuid();
const ADMIN = { userId: "test-user-brainc", memberRole: "admin" };
const MEMBER = { userId: "test-user-brainc-m", memberRole: "member" };

type Command = { id: string; action: string; payload: Record<string, unknown>; secret?: string | null };

async function beat(results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(
    new Request("http://x/api/vm-agent/firewall", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ proxy: "active", features: ["gbrain"], results }),
    }),
  );
  assert.equal(res.status, 200);
  return (await res.json()) as { command: Command | null };
}

async function handout(): Promise<Command> {
  const r = await beat();
  assert.ok(r.command, "a command was queued for the firewall");
  return r.command!;
}

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) if (!(await beat()).command) return;
}

async function answer(c: Command, status: string, data: Record<string, unknown> = {}, message = "") {
  await beat([{ command_id: c.id, ok: status !== "failed", status, message, data }]);
}

async function lastEvent(type: string) {
  const rows = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type))).orderBy(desc(event.createdAt)).limit(1);
  return rows[0];
}

const connectionOf = (agentVmId: string) => db.query.brainConnection.findFirst({ where: and(eq(brainConnection.brainId, brainId), eq(brainConnection.agentVmId, agentVmId)) });

async function main() {
  ORG = await createThrowawayOrg("brainc");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-bc-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: brainVmId, organizationId: ORG, name: `brain-bc-${brainVmId.slice(0, 6)}`, status: "running", role: "gbrain", privateIp: "10.0.0.9", ...box },
    { id: agentA, organizationId: ORG, name: `bc-a-${agentA.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
    { id: agentB, organizationId: ORG, name: `bc-b-${agentB.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
    { id: looseId, organizationId: ORG, name: `bc-loose-${looseId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box, secured: false },
    { id: stoppedId, organizationId: ORG, name: `bc-off-${stoppedId.slice(0, 6)}`, status: "off", role: "openclaw", privateIp: "10.0.0.6", ...box },
  ]);
  await db.insert(brain).values({ id: brainId, organizationId: ORG, vmId: brainVmId, size: "small" });
  await drain();

  console.log("brain connections (control plane)");

  await check("the summary names the agent and says what it will see", async () => {
    assert.equal(summarizeBrainChange("connect", "read_write", "Sales"), "Connect Sales to your organization’s brain (read and write). It will see what your other agents saved");
    assert.match(summarizeBrainChange("connect", "read", "Sales"), /^Let Sales read your organization’s brain/);
    assert.match(summarizeBrainChange("rescope", "read_write", "Sales"), /as well as read it/);
    assert.equal(summarizeBrainChange("rescope", "read", "Sales"), "Make Sales read-only on your organization’s brain");
  });

  await check("the page lists every agent, none connected, with nothing waiting", async () => {
    const v = await runGetBrain(ORG, "member", { plan: async () => "team", call: async () => ({ active: true, status: "active" }) });
    assert.equal(v.brain?.agents.length, 4);
    assert.ok(v.brain?.agents.every((a) => a.connection === null));
    assert.equal(v.brain?.agents.find((a) => a.vmId === looseId)?.secured, false);
    assert.equal(v.brain?.change, null);
  });

  await check("refused: a member, an unsecured agent, a stopped agent, an agent of another org, the brain itself", async () => {
    await assert.rejects(runConnectAgent(ORG, MEMBER, { agentVmId: agentA, scope: "read" }), /owners and admins/);
    await assert.rejects(runConnectAgent(ORG, ADMIN, { agentVmId: looseId, scope: "read" }), /without a firewall/);
    await assert.rejects(runConnectAgent(ORG, ADMIN, { agentVmId: stoppedId, scope: "read" }), /Start the agent/);
    await assert.rejects(runConnectAgent(ORG, ADMIN, { agentVmId: brainVmId, scope: "read" }), /not found/i);
    await assert.rejects(runConnectAgent("some-other-org", ADMIN, { agentVmId: agentA, scope: "read" }), /no brain/);
    assert.equal((await beat()).command, null, "nothing was queued");
  });

  await check("a firewall that has not reported in cannot take it", async () => {
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }).where(eq(vm.id, mitmId));
    await assert.rejects(runConnectAgent(ORG, ADMIN, { agentVmId: agentA, scope: "read_write" }), /hasn’t reported in/);
    await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, mitmId));
  });

  let changeId = "";
  await check("connecting queues gbrain.propose with ids only, and a second one waits its turn", async () => {
    const r = await runConnectAgent(ORG, ADMIN, { agentVmId: agentA, scope: "read_write" });
    assert.ok(r.changeId);
    changeId = r.changeId!;
    await assert.rejects(runConnectAgent(ORG, ADMIN, { agentVmId: agentB, scope: "read" }), /Another brain connection is waiting/);
    const c = await handout();
    assert.equal(c.action, "gbrain.propose");
    // No address, no hostname: the firewall looks both boxes up itself.
    assert.deepEqual(c.payload, { changeId, agentVmId: agentA, brainVmId, scope: "read_write" });
    assert.ok(await lastEvent("brain.connect.proposed"));

    await answer(c, "awaiting_code", { changeId, summary: "Connect A (firewall's words)", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 });
    const v = await runGetBrainChange(ORG, changeId);
    assert.equal(v.status, "awaiting_code");
    assert.equal(v.summary, "Connect A (firewall's words)");
    assert.equal(v.sentVia, "telegram:Marco");
    const page = await runGetBrain(ORG, "admin", { plan: async () => "team", call: async () => ({ active: true, status: "active" }) });
    assert.equal(page.brain?.change?.id, changeId);
  });

  await check("the code rides the sealed half of gbrain.confirm; a wrong one counts down", async () => {
    await runConfirmBrainChange(ORG, ADMIN, { changeId, code: "000000" });
    await assert.rejects(runConfirmBrainChange(ORG, ADMIN, { changeId, code: "000000" }), /already being checked/);
    // Stored sealed, never in the plain payload (and wiped once handed out, so read it first).
    const row = await db.query.firewallCommand.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, ORG), eq(t.action, "gbrain.confirm")) });
    assert.deepEqual(row?.payload, { changeId, agentVmId: agentA });
    assert.equal(JSON.parse(decryptSecret(JSON.parse(row!.payloadCiphertext!))).code, "000000");
    const c = await handout();
    assert.equal(c.action, "gbrain.confirm");
    assert.deepEqual(c.payload, { changeId, agentVmId: agentA, code: "000000" });
    await answer(c, "invalid_code", { changeId, attemptsLeft: 4 }, "Wrong code.");
    const v = await runGetBrainChange(ORG, changeId);
    assert.equal(v.status, "awaiting_code");
    assert.equal(v.attemptsLeft, 4);
  });

  await check("the right code: the connection is recorded with the address the firewall used", async () => {
    await runConfirmBrainChange(ORG, ADMIN, { changeId, code: "424242" });
    const c = await handout();
    await answer(c, "applied", { changeId, agentVmId: agentA, brainVmId, scope: "read_write", agentPrivateIp: "10.0.0.3", tofu: false, summary: "Connect A (firewall's words)" });
    assert.equal((await runGetBrainChange(ORG, changeId)).status, "applied");
    const conn = await connectionOf(agentA);
    assert.equal(conn?.scope, "read_write");
    assert.equal(conn?.agentPrivateIp, "10.0.0.3");
    const ev = await lastEvent("brain.connected");
    assert.equal((ev?.payload as Record<string, unknown>).vmId, agentA);
    const page = await runGetBrain(ORG, "admin", { plan: async () => "team", call: async () => ({ active: true, status: "active" }) });
    assert.equal(page.brain?.agents.find((a) => a.vmId === agentA)?.connection?.scope, "read_write");
    assert.equal(page.brain?.change, null);
  });

  await check("asking for what it already has is a no-op; narrowing goes through the firewall and applies", async () => {
    assert.deepEqual(await runConnectAgent(ORG, ADMIN, { agentVmId: agentA, scope: "read_write" }), { changeId: null });
    assert.equal((await beat()).command, null);
    const r = await runConnectAgent(ORG, ADMIN, { agentVmId: agentA, scope: "read" });
    const c = await handout();
    assert.equal(c.action, "gbrain.propose");
    const row = await db.query.brainChange.findFirst({ where: eq(brainChange.id, r.changeId!) });
    assert.equal(row?.kind, "rescope");
    await answer(c, "applied", { changeId: r.changeId, agentPrivateIp: "10.0.0.3" });
    assert.equal((await connectionOf(agentA))?.scope, "read");
    assert.match(String(row?.summary), /read-only/);
  });

  await check("a stopped agent that is connected can still be narrowed; a stopped one cannot be connected", async () => {
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, agentA));
    await db.update(brainConnection).set({ scope: "read_write" }).where(eq(brainConnection.agentVmId, agentA));
    const r = await runConnectAgent(ORG, ADMIN, { agentVmId: agentA, scope: "read" });
    const c = await handout();
    await answer(c, "applied", { changeId: r.changeId, agentPrivateIp: "10.0.0.3" });
    assert.equal((await connectionOf(agentA))?.scope, "read");
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, agentA));
  });

  await check("cancelling a waiting change tells the firewall to drop it", async () => {
    const r = await runConnectAgent(ORG, ADMIN, { agentVmId: agentB, scope: "read_write" });
    const c = await handout();
    await answer(c, "awaiting_code", { changeId: r.changeId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 });
    await runCancelBrainChange(ORG, ADMIN, { changeId: r.changeId! });
    const cancel = await handout();
    assert.equal(cancel.action, "gbrain.cancel");
    assert.deepEqual(cancel.payload, { changeId: r.changeId, agentVmId: agentB });
    assert.equal((await runGetBrainChange(ORG, r.changeId!)).status, "cancelled");
    assert.equal(await connectionOf(agentB), undefined);
  });

  await check("a code that ran out expires on the next read", async () => {
    const r = await runConnectAgent(ORG, ADMIN, { agentVmId: agentB, scope: "read" });
    const c = await handout();
    await answer(c, "awaiting_code", { changeId: r.changeId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() - 1000).toISOString(), attemptsLeft: 5 });
    assert.equal((await runGetBrainChange(ORG, r.changeId!)).status, "expired");
    assert.equal((await handout()).action, "gbrain.cancel");
  });

  await check("disconnecting needs no code: the row goes at once and the firewall is told", async () => {
    await assert.rejects(runDisconnectAgent(ORG, MEMBER, { agentVmId: agentA }), /owners and admins/);
    await runDisconnectAgent(ORG, ADMIN, { agentVmId: agentA });
    assert.equal(await connectionOf(agentA), undefined);
    const c = await handout();
    assert.equal(c.action, "gbrain.disconnect");
    assert.deepEqual(c.payload, { agentVmId: agentA });
    assert.ok(await lastEvent("brain.disconnected"));
    await answer(c, "applied", { agentVmId: agentA, removed: true });
  });

  await check("deleting a connected agent queues the disconnect; an unconnected one queues nothing", async () => {
    await db.insert(brainConnection).values({ id: cuid(), organizationId: ORG, brainId, agentVmId: agentB, scope: "read" });
    await queueBrainForget({ id: agentB, organizationId: ORG });
    const c = await handout();
    assert.equal(c.action, "gbrain.disconnect");
    assert.deepEqual(c.payload, { agentVmId: agentB });
    await queueBrainForget({ id: agentA, organizationId: ORG });
    assert.equal((await beat()).command, null);
    // The row itself goes with the agent's vm row.
    await db.delete(vm).where(eq(vm.id, agentB));
    assert.equal(await connectionOf(agentB), undefined);
  });

  await check("a late 'applied' for a change cancelled here still records the connection it made", async () => {
    const r = await runConnectAgent(ORG, ADMIN, { agentVmId: agentA, scope: "read_write" });
    const c = await handout();
    await runCancelBrainChange(ORG, ADMIN, { changeId: r.changeId! });
    await drain();
    await answer(c, "applied", { changeId: r.changeId, agentPrivateIp: "10.0.0.3", tofu: true });
    assert.equal((await connectionOf(agentA))?.scope, "read_write");
    assert.equal((await runGetBrainChange(ORG, r.changeId!)).status, "cancelled");
  });

  await deleteThrowawayOrg(ORG);
  if (fails) {
    console.error(`\n❌ ${fails} brain connection check(s) failed`);
    process.exit(1);
  }
  console.log("\n🎉 BRAIN CONNECTIONS PASSED");
  process.exit(0);
}

void main();
