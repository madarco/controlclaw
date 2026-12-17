import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { channelConnection } from "@/lib/db/schema/channels";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import type { ProblemView } from "@/app/(problems)/lib/problems.schema";
import { loadSetupFacts, setupSkipsFrom } from "./setup-wizard.server";
import { buildSetupSteps, formatSetupSkips, hasRequiredLeft, nextSetupStep, setupSkipCookie, skipStep } from "./setup-wizard";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/setup-wizard.e2e.test.ts" */

const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

async function main() {
  const org = await createThrowawayOrg("setup-wizard");
  const other = await createThrowawayOrg("setup-wizard-other");
  const [templated, plain, stopped, elsewhere] = [cuid(), cuid(), cuid(), cuid()];
  const key = async () => (await generateEd25519Keypair()).publicKey;
  try {
    await db.insert(vm).values([
      { id: templated, organizationId: org, name: `sw-a-${templated.slice(0, 6)}`, status: "running", role: "openclaw", vmPublicKey: await key(), software: { features: ["templates"] } as never, createdAt: new Date("2026-11-01T10:00:00Z"), ...box },
      { id: plain, organizationId: org, name: `sw-b-${plain.slice(0, 6)}`, status: "running", role: "openclaw", vmPublicKey: await key(), createdAt: new Date("2026-11-02T10:00:00Z"), ...box },
      { id: stopped, organizationId: org, name: `sw-c-${stopped.slice(0, 6)}`, status: "off", role: "openclaw", vmPublicKey: await key(), ...box },
      { id: elsewhere, organizationId: other, name: `sw-d-${elsewhere.slice(0, 6)}`, status: "running", role: "openclaw", vmPublicKey: await key(), ...box },
    ]);
    await db.insert(vmConfig).values([
      { id: cuid(), vmId: templated, metadata: { template: "example", templateApply: true, displayName: "Anna's helper", templateTodoDone: ["example-token"] } },
      { id: cuid(), vmId: plain, metadata: { displayName: "Ops" } },
    ]);
    // A channel for the plain agent, and one in the other organization for the templated agent's id: not counted.
    await db.insert(channelConnection).values([
      { id: cuid(), organizationId: org, vmId: plain, type: "telegram", label: "@ops", state: "active" } as never,
      { id: cuid(), organizationId: other, vmId: templated, type: "telegram", label: "@x", state: "active" } as never,
    ]);
    const problem: ProblemView = { id: "p1", kind: "model_no_credit", vmId: plain, agentName: "Ops", severity: "err", text: "OpenAI says the account has no credit left.", fix: null, firstSeenAt: "", lastSeenAt: "", openedAt: "" };

    const facts = await loadSetupFacts(org, { problems: [problem] });
    assert.deepEqual(facts.map((f) => f.name), ["Ops", "Anna's helper"]);
    console.log("  ✅ running agents of this organization only, newest first, by their display name");

    const [ops, anna] = facts;
    assert.equal(ops.channel, true);
    assert.equal(ops.model, "failing");
    assert.equal(ops.modelProblem, problem.text);
    assert.equal(anna.channel, false);
    assert.equal(anna.model, "none");
    console.log("  ✅ channel and model facts, with an open model problem");

    const steps = buildSetupSteps(anna);
    assert.deepEqual(steps.map((s) => [s.id, s.required, s.done, s.manual]), [
      ["_model", true, false, false],
      ["channel", true, false, false],
      ["example-token", false, true, true],
      ["_google", false, false, false],
    ]);
    assert.equal(steps[1].href, `/dashboard/agents/${templated}/channels`);
    assert.equal(hasRequiredLeft(steps), true);
    console.log("  ✅ the template's to-dos, its channel item in place of the console's, marked items done");

    const only = await loadSetupFacts(org, { vmIds: [templated], problems: [] });
    assert.deepEqual(only.map((f) => f.vmId), [templated]);
    assert.deepEqual(await loadSetupFacts(org, { vmIds: [stopped] }), []);
    assert.deepEqual(await loadSetupFacts(org, { vmIds: [elsewhere] }), []);
    console.log("  ✅ one agent, and nothing for a stopped agent or another organization's");

    assert.deepEqual((await loadSetupFacts(org, { vmIds: [templated], todo: false, problems: [] }))[0].todo, []);
    console.log("  ✅ the to-do list can be left out, for the agent page that has the template view");

    const jar = new Map([[setupSkipCookie(templated), { value: formatSetupSkips(skipStep([], { id: "_model", required: true })) }]]);
    const skipped = setupSkipsFrom(jar, [templated, plain]);
    assert.deepEqual(skipped[templated].map((s) => s.id), ["_model"]);
    assert.deepEqual(skipped[plain], []);
    assert.equal(nextSetupStep(steps, new Set(skipped[templated].map((s) => s.id)))?.step.id, "channel");
    assert.deepEqual(setupSkipsFrom(jar, [templated], new Date(Date.now() + 8 * 24 * 3600 * 1000))[templated], []);
    console.log("  ✅ skips read from the cookies move on to the next step, and a required one comes back after a week");
  } finally {
    await db.delete(channelConnection).where(eq(channelConnection.organizationId, other));
    await db.delete(vm).where(eq(vm.organizationId, org));
    await db.delete(vm).where(eq(vm.organizationId, other));
    await deleteThrowawayOrg(org);
    await deleteThrowawayOrg(other);
  }
}

main()
  .then(() => {
    console.log("setup-wizard e2e: ok");
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
