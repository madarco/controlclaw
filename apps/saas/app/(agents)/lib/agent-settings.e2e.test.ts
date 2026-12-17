/**
 * DB-backed test for the agent settings loader: it is scoped to the caller's organization,
 * ignores the org's mitm box, counts only this agent's pending approvals, and reports the agent
 * count the Destroy dialog uses to warn about the last one.
 * Run: set -a; source apps/saas/.env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/agent-settings.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { runGetAgentSettings } from "./agent-settings.server";

let ORG = "";
let OTHER = "";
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

const agentId = cuid();
const secondId = cuid();
const mitmId = cuid();
const foreignId = cuid();

async function makeVm(id: string, organizationId: string, name: string, role: "openclaw" | "mitm") {
  await db.insert(vm).values({
    id,
    organizationId,
    name,
    provider: "hetzner",
    status: "running",
    role,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
  });
}

async function main() {
  ORG = await createThrowawayOrg("agentset");
  OTHER = await createThrowawayOrg("agentset-other");
  console.log("== setup ==");
  await makeVm(agentId, ORG, "settings-bot", "openclaw");
  await makeVm(mitmId, ORG, "settings-proxy", "mitm");
  await makeVm(foreignId, OTHER, "someone-elses-bot", "openclaw");
  await db.insert(vmConfig).values({ id: cuid(), vmId: agentId, metadata: { displayName: "Settings Bot" } });

  await check("returns the header facts an owner sees", async () => {
    const view = await runGetAgentSettings(ORG, agentId, "owner");
    assert.equal(view.vm.id, agentId);
    assert.equal(view.vm.name, "settings-bot");
    assert.equal(view.vm.displayName, "Settings Bot");
    assert.equal(view.vm.hostname, "settings-bot.vm.controlclaw.com");
    assert.equal(view.vm.status, "running");
    assert.equal(view.vm.ramGb, 4);
    assert.equal(view.vm.serverType, "cx23");
    assert.equal(view.vm.zone, "eu");
    assert.equal(view.canManage, true);
    assert.ok(!Number.isNaN(Date.parse(view.vm.createdAt)));
  });

  await check("a role without manageAgents gets a read-only page", async () => {
    const view = await runGetAgentSettings(ORG, agentId, "viewer");
    assert.equal(view.canManage, false, "the controls and Destroy must be off for it");
  });

  await check("the org's mitm box has no settings page", async () => {
    await assert.rejects(runGetAgentSettings(ORG, mitmId, "owner"), /not found/i);
  });

  await check("another organization's agent is not found", async () => {
    await assert.rejects(runGetAgentSettings(ORG, foreignId, "owner"), /not found/i);
  });

  await check("an unknown id is not found", async () => {
    await assert.rejects(runGetAgentSettings(ORG, "nope", "owner"), /not found/i);
  });

  await check("an agent being deleted is gone from the page", async () => {
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, agentId));
    await assert.rejects(runGetAgentSettings(ORG, agentId, "owner"), /not found/i);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, agentId));
  });

  await check("counts only this agent's pending approvals", async () => {
    await db.insert(permissionRequest).values([
      { id: cuid(), organizationId: ORG, vmId: agentId, kind: "tool", title: "Mine", status: "pending" },
      { id: cuid(), organizationId: ORG, vmId: agentId, kind: "tool", title: "Mine too", status: "pending" },
      { id: cuid(), organizationId: ORG, vmId: agentId, kind: "tool", title: "Already answered", status: "approved" },
      { id: cuid(), organizationId: ORG, vmId: mitmId, kind: "tool", title: "The proxy's", status: "pending" },
    ]);
    const view = await runGetAgentSettings(ORG, agentId, "owner");
    assert.equal(view.vm.pendingRequests, 2);
  });

  await check("the agent count drives the last-agent warning", async () => {
    const one = await runGetAgentSettings(ORG, agentId, "owner");
    assert.equal(one.agentCount, 1, "the mitm box must not count as an agent");
    await makeVm(secondId, ORG, "settings-bot-2", "openclaw");
    const two = await runGetAgentSettings(ORG, agentId, "owner");
    assert.equal(two.agentCount, 2);
  });

  console.log("== teardown ==");
  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  if (OTHER) await deleteThrowawayOrg(OTHER).catch(() => undefined);
  process.exit(1);
});
