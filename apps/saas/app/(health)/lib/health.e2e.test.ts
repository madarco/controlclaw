import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { recordFirewallHeartbeat } from "@/app/(mitm)/lib/firewall.rpc";
import { firewallHeartbeatSchema } from "@/app/(mitm)/lib/firewall.schema";
import { dashboardNotices } from "./health-rules";
import { loadDashboardHealth, primaryIsSlowStart, runAgentHealth, runAgentResources, runHealthStep } from "./health.server";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(health)/lib/health.e2e.test.ts" */

const keys = generateEd25519Keypair();
const owner = { userId: cuid(), memberRole: "owner" };
const member = { userId: cuid(), memberRole: "member" };
let org = "";
let other = "";

async function main() {
  org = await createThrowawayOrg("health");
  other = await createThrowawayOrg("health-other");
  const firewallId = cuid();
  const agentId = cuid();
  const shared = { organizationId: org, provider: "hetzner" as const, ramGb: 4, zone: "eu" as const, serverType: "cx23" as const, secured: true };
  await db.insert(vm).values([
    { ...shared, id: firewallId, name: `health-fw-${firewallId}`, role: "mitm", status: "running", vmPublicKey: keys.publicKey, lastSeenAt: new Date(), serviceStatus: "active" },
    // Off, so the quick status does not try to reach a box that does not exist.
    { ...shared, id: agentId, name: `health-agent-${agentId}`, role: "openclaw", status: "off" },
  ]);
  const firewall = async () => (await db.query.vm.findFirst({ where: eq(vm.id, firewallId) }))!;

  // The beat's `agents_reach` lands on the firewall's row, keyed by agent.
  const t = Date.now();
  await recordFirewallHeartbeat(
    await firewall(),
    firewallHeartbeatSchema.parse({ proxy: "active", agents_reach: [{ vm_id: agentId, ok: false, at: t, last_ok_at: t - 10 * 60_000, error: "timeout", ms: 8000 }] }),
  );
  const reach = (await firewall()).agentsReach!;
  assert.equal(reach.agents[agentId]!.ok, false);
  assert.equal(reach.agents[agentId]!.error, "timeout");
  assert.equal(reach.agents[agentId]!.lastOkAt, new Date(t - 10 * 60_000).toISOString());
  // A malformed field is dropped, not the beat.
  await recordFirewallHeartbeat(await firewall(), firewallHeartbeatSchema.parse({ proxy: "active", agents_reach: [{ vm_id: agentId, ok: "yes" }] }));
  assert.equal((await firewall()).agentsReach!.agents[agentId]!.error, "timeout");
  console.log("  ✅ the heartbeat's agents_reach is stored on the firewall row");

  // Quick status: the firewall is up, the agent's server is off and the fix is Turn on.
  const view = await runAgentHealth(org, owner, agentId);
  assert.equal(view.lines.find((l) => l.id === "firewall")!.tone, "ok");
  const agentLine = view.lines.find((l) => l.id === "agent")!;
  assert.equal(agentLine.tone, "err");
  assert.deepEqual(agentLine.fixes, [{ kind: "turn-on-agent" }]);
  assert.equal(view.overall, "err");
  assert.equal(view.canManage, true);
  assert.equal((await runAgentHealth(org, member, agentId)).canManage, false);
  await assert.rejects(() => runAgentHealth(other, owner, agentId), /not found/i);
  console.log("  ✅ quick status reads the firewall and the agent, and is scoped to the organization");

  // The meters: an agent whose server is off is not asked, and another organization's is not found.
  assert.deepEqual(await runAgentResources(org, agentId), { state: "off" });
  await assert.rejects(() => runAgentResources(other, agentId), /not found/i);
  await assert.rejects(() => runAgentResources(org, firewallId), /not found/i);
  console.log("  ✅ the meters ask nothing of an agent that is off, and are scoped to the organization's agents");

  // The firewall step: queue `health.probe`, answer pending, then read the firewall's answer.
  const first = await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent" });
  assert.equal(first.status, "pending");
  const cmd = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.id, first.commandId!), eq(firewallCommand.mitmVmId, firewallId)) });
  assert.equal(cmd!.action, "health.probe");
  assert.deepEqual(cmd!.payload, { vmId: agentId });
  assert.equal((await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent", commandId: first.commandId })).status, "pending");
  await recordFirewallHeartbeat(
    await firewall(),
    firewallHeartbeatSchema.parse({ proxy: "active", results: [{ command_id: first.commandId, ok: true, status: "done", data: { vmId: agentId, known: true, reachable: false, ms: 8000, error: "timeout", outdated: false, summary: null } }] }),
  );
  const failed = await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent", commandId: first.commandId });
  assert.equal(failed.status, "fail");
  assert.match(failed.detail!, /didn’t answer in time/);
  // This agent's software has no Doctor, so its logs and Update stand in for "Open Doctor".
  assert.deepEqual(failed.fixes.map((f) => f.kind), ["logs", "update", "support"]);
  await db
    .update(vm)
    .set({ software: { agent: null, release: null, openclaw: "2026.9.9", features: ["open_v1", "doctor_v1"] } })
    .where(eq(vm.id, agentId));
  const withDoctor = await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent", commandId: first.commandId });
  assert.deepEqual(withDoctor.fixes.map((f) => f.kind), ["doctor", "support"]);
  await db.update(vm).set({ software: null }).where(eq(vm.id, agentId));
  // Another organization cannot read this one's probe.
  await assert.rejects(() => runHealthStep(other, owner, { vmId: agentId, step: "firewall-agent", commandId: first.commandId }), /not found/i);

  // The agent answered and refused the firewall's token: the step fails and says why, and does not
  // say the agent is old. A clock that is behind offers no Update: an update does not set a clock.
  for (const [reason, says, fixes] of [
    ["ahead", /refused the firewall’s token: the agent’s clock is more than two and a half minutes behind the firewall’s\. It clears by itself when the agent’s time syncs/, []],
    ["unbound", /refused the firewall’s token: .*the firewall runs older software\. Update the firewall/, ["firewall-page"]],
    ["path", /refused the firewall’s token \(path\)/, ["logs"]],
  ] as const) {
    const asked = await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent" });
    await recordFirewallHeartbeat(
      await firewall(),
      firewallHeartbeatSchema.parse({ proxy: "active", results: [{ command_id: asked.commandId, ok: true, status: "done", data: { vmId: agentId, known: true, reachable: true, ms: 40, error: null, outdated: false, refused: reason, summary: null } }] }),
    );
    const refused = await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent", commandId: asked.commandId });
    assert.equal(refused.status, "fail", reason);
    assert.match(refused.detail!, says);
    assert.doesNotMatch(refused.detail!, /Update the agent/);
    assert.deepEqual(refused.fixes.map((f) => f.kind), fixes);
  }
  console.log("  ✅ an agent that refuses the firewall's token: the check says so and why");

  // A firewall older than the health check answers "unknown command".
  const second = await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent" });
  await recordFirewallHeartbeat(await firewall(), firewallHeartbeatSchema.parse({ proxy: "active", results: [{ command_id: second.commandId, ok: false, status: "failed", message: "unknown command health.probe" }] }));
  assert.equal((await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent", commandId: second.commandId })).status, "warn");
  console.log("  ✅ the Check dialog's firewall step queues a probe and reads its answer back");

  // A firewall that stopped beating: the firewall step is skipped, and the dashboard says so.
  await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }).where(eq(vm.id, firewallId));
  assert.equal((await runHealthStep(org, owner, { vmId: agentId, step: "firewall" })).status, "fail");
  assert.equal((await runHealthStep(org, owner, { vmId: agentId, step: "firewall-agent" })).status, "skipped");
  // Running for a while: a row changed in the last few minutes gets the benefit of the doubt.
  await db.update(vm).set({ status: "running", updatedAt: new Date(Date.now() - 30 * 60_000) }).where(eq(vm.id, agentId));
  const h = await loadDashboardHealth(org);
  assert.deepEqual(dashboardNotices(h.firewall, h.agents, h.reach, new Date()), [{ vmId: agentId, subject: null, text: "The firewall is down, so your agents can’t reach the internet." }]);
  // Back up: the agent the firewall cannot reach gets its own line.
  await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, firewallId));
  const h2 = await loadDashboardHealth(org);
  assert.deepEqual(dashboardNotices(h2.firewall, h2.agents, h2.reach, new Date()), [{ vmId: agentId, subject: `health-agent-${agentId}`, text: "is unreachable. Its firewall hasn’t reached it for a few minutes." }]);
  console.log("  ✅ the dashboard notice: firewall down, then the unreachable agent");

  // The model test's slow-start allowance: only for a primary model on a ChatGPT sign-in.
  assert.equal(await primaryIsSlowStart(agentId), false);
  const keyId = cuid();
  const chatgptId = cuid();
  await db.insert(llmCredential).values([
    { id: keyId, organizationId: org, provider: "openai", kind: "api_key", state: "active" },
    { id: chatgptId, organizationId: org, provider: "openai_codex", kind: "oauth", state: "active" },
  ]);
  await db.insert(agentLlmBinding).values([
    { id: cuid(), organizationId: org, vmId: agentId, credentialId: keyId, model: "openai/gpt-5", role: "primary", state: "active" },
    { id: cuid(), organizationId: org, vmId: agentId, credentialId: chatgptId, model: "openai/gpt-5.6-sol", role: "secondary", state: "active" },
  ]);
  assert.equal(await primaryIsSlowStart(agentId), false, "a ChatGPT fallback is not the primary");
  await db.update(agentLlmBinding).set({ role: null, state: "removed" }).where(eq(agentLlmBinding.credentialId, keyId));
  await db.update(agentLlmBinding).set({ role: "primary" }).where(eq(agentLlmBinding.credentialId, chatgptId));
  assert.equal(await primaryIsSlowStart(agentId), true);
  console.log("  ✅ the model test knows a ChatGPT sign-in is slow to start");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
