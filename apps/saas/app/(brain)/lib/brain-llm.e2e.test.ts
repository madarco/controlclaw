/**
 * DB-backed tests for the brain's model key and what it may reach (docs/plans/gbrain.md §6): the
 * firewall push that hands it the included key's placeholder, restricted to the brain's own models,
 * and the rules that keep everything else shut.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain-llm.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { brainEgressRules, BRAIN_EGRESS_ALLOW, BRAIN_EGRESS_METHODS, ensureBrainEgressRules } from "@/app/(vm)/lib/provisioning";
import { egressRule } from "@/lib/db/schema/mitm";
import { queueBrainPush, retryFailedBrainPushes, runReconcileBrainKeys } from "./brain-llm.server";
import { onLlmCommandResult } from "@/app/(llm)/lib/llm.server";
import { event } from "@/lib/db/schema/events";
import { BRAIN_ALLOWED_MODELS, BRAIN_EMBEDDING_MODEL } from "./brain-models";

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

async function box(org: string, role: "mitm" | "gbrain", status = "running") {
  const id = cuid();
  await db.insert(vm).values({ id, organizationId: org, name: `${role === "mitm" ? "mitm" : "brain"}-${id.slice(0, 8)}`, provider: "hetzner", status: status as "running", role, ramGb: 4, zone: "eu", serverType: "cx23", privateIp: role === "mitm" ? "10.0.0.2" : "10.0.0.4" });
  return (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;
}

async function lastPush(org: string) {
  const row = await db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.organizationId, org), eq(firewallCommand.action, "llm.push")),
    orderBy: desc(firewallCommand.createdAt),
  });
  return row?.payload as Record<string, unknown> | undefined;
}

async function main() {
  const ORG = await createThrowawayOrg("brain-llm");

  console.log("brain model key — the firewall push");

  await check("no firewall, no push", async () => {
    const brain = await box(ORG, "gbrain");
    assert.equal(await queueBrainPush(brain), false);
    await db.delete(vm).where(eq(vm.id, brain.id));
  });

  const firewall = await box(ORG, "mitm");
  const brain = await box(ORG, "gbrain");

  await check("an organization whose included key does not pay: the push takes the key away", async () => {
    assert.equal(await queueBrainPush(brain), true);
    const p = (await lastPush(ORG))!;
    assert.equal(p.vmId, brain.id);
    assert.equal(p.embeddings, null, "a brain was given a key that does not pay");
  });

  const credentialId = cuid();
  await db.insert(llmCredential).values({ id: credentialId, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", placeholder: "vck-cc-included-AbCd1234xYz09Qwe", state: "active" });
  await db.insert(orgAiQuota).values({ organizationId: ORG, credentialId, state: "active", limitUsd: 5 });

  await check("while it pays: the included credential, the brain's own models, and nothing else", async () => {
    await queueBrainPush(brain);
    const p = (await lastPush(ORG))!;
    const e = p.embeddings as { credentialId: string; memory: { model: string; baseUrl: string }; allowedModels: string[] };
    assert.equal(e.credentialId, credentialId);
    assert.deepEqual(e.allowedModels, [...BRAIN_ALLOWED_MODELS]);
    // The firewall drops a payer whose allow-list does not cover the model its descriptor names.
    assert.ok(e.allowedModels.includes(e.memory.model), "the embedding model is not on the allow-list");
    assert.equal(e.memory.model, BRAIN_EMBEDDING_MODEL);
    assert.equal(e.memory.baseUrl, "https://ai-gateway.vercel.sh/v1");
    // The agents' chat models are not the brain's.
    assert.ok(!e.allowedModels.some((m) => /kimi|claude|sonnet/i.test(m)), "the brain was allowed an agent model");
    assert.ok(typeof p.hostname === "string" && (p.hostname as string).startsWith(brain.name));
  });

  await check("the hourly sweep pushes every running brain and no one else", async () => {
    const before = (await db.select().from(firewallCommand).where(eq(firewallCommand.organizationId, ORG))).length;
    await runReconcileBrainKeys();
    const rows = await db.select().from(firewallCommand).where(eq(firewallCommand.organizationId, ORG));
    assert.ok(rows.length > before, "no push for this org's brain");
    assert.ok(rows.filter((r) => r.action === "llm.push").every((r) => (r.payload as { vmId: string }).vmId === brain.id));
  });

  await check("a brain push that failed puts nothing on the Activity page (it is not an agent's model)", async () => {
    const cmd = (await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "llm.push")),
      orderBy: desc(firewallCommand.createdAt),
    }))!;
    const failedRow = { ...cmd, result: { ok: false, status: "failed", message: "cc-gbrain-key: no env file", data: { vmId: brain.id, failed: [{ vmId: brain.id, error: "no env file" }] } } };
    await onLlmCommandResult(firewall, failedRow as never);
    const events = await db.query.event.findMany({ where: and(eq(event.organizationId, ORG), eq(event.type, "llm.failed")) });
    assert.equal(events.length, 0, "a brain push failure was reported as an agent's model failure");
  });

  await check("a push that did not reach the brain is sent again after the wait, once, and not before (T-221)", async () => {
    const pushes = and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "llm.push"));
    const count = async () => (await db.select().from(firewallCommand).where(pushes)).length;
    await db.update(firewallCommand).set({ status: "done" }).where(pushes);
    // The first push, as `/ready` sends it before the brain has its certificate.
    const t0 = new Date();
    await queueBrainPush(brain);
    const first = (await db.query.firewallCommand.findFirst({ where: pushes, orderBy: desc(firewallCommand.createdAt) }))!;
    await db
      .update(firewallCommand)
      .set({ status: "failed", updatedAt: t0, result: { ok: false, status: "failed", message: "fetch failed", data: { vmId: brain.id, failed: [{ vmId: brain.id, error: "fetch failed" }], applied: [] } } })
      .where(eq(firewallCommand.id, first.id));
    const before = await count();
    assert.equal(await retryFailedBrainPushes(firewall, new Date(t0.getTime() + 10_000)), false, "pushed again before the wait");
    assert.equal(await count(), before);
    assert.equal(await retryFailedBrainPushes(firewall, new Date(t0.getTime() + 31_000)), true, "not pushed again after the wait");
    assert.equal(await count(), before + 1);
    // That push is on its way: nothing more until it settles.
    assert.equal(await retryFailedBrainPushes(firewall, new Date(t0.getTime() + 120_000)), false, "pushed twice");
    // Once one is taken, nothing more.
    await db.update(firewallCommand).set({ status: "done", updatedAt: sql`now()` }).where(and(pushes, eq(firewallCommand.status, "queued")));
    assert.equal(await retryFailedBrainPushes(firewall, new Date(t0.getTime() + 300_000)), false, "pushed after it was taken");
    assert.equal(await count(), before + 1);
  });

  await check("a brain still unreachable after an agent's 30 minutes is still tried, until two hours (T-221)", async () => {
    const pushes = and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "llm.push"));
    // Only this streak: the pushes above are newer than its back-dated rows.
    await db.delete(firewallCommand).where(pushes);
    const failed = { ok: false, status: "failed", message: "fetch failed", data: { vmId: brain.id, failed: [{ vmId: brain.id, error: "fetch failed" }], applied: [] } };
    // A streak that began 45 minutes ago, the last attempt 6 minutes ago.
    const t0 = new Date();
    for (const [created, settled] of [[45, 44], [6, 6]]) {
      await queueBrainPush(brain);
      const row = (await db.query.firewallCommand.findFirst({ where: pushes, orderBy: desc(firewallCommand.createdAt) }))!;
      await db
        .update(firewallCommand)
        .set({ status: "failed", result: failed, createdAt: new Date(t0.getTime() - created * 60_000), updatedAt: new Date(t0.getTime() - settled * 60_000) })
        .where(eq(firewallCommand.id, row.id));
    }
    assert.equal(await retryFailedBrainPushes(firewall, t0), true, "gave up at an agent's 30 minutes");
    await db.delete(firewallCommand).where(pushes);
    // Past two hours from the first failure: the hourly push's job.
    for (const [created, settled] of [[125, 124], [6, 6]]) {
      await queueBrainPush(brain);
      const row = (await db.query.firewallCommand.findFirst({ where: pushes, orderBy: desc(firewallCommand.createdAt) }))!;
      await db
        .update(firewallCommand)
        .set({ status: "failed", result: failed, createdAt: new Date(t0.getTime() - created * 60_000), updatedAt: new Date(t0.getTime() - settled * 60_000) })
        .where(eq(firewallCommand.id, row.id));
    }
    assert.equal(await retryFailedBrainPushes(firewall, t0), false, "kept trying past the window");
  });

  console.log("\nbrain egress — what it may reach");

  // Every allow the brain should have, as "<method> <host>" ("" for any method).
  const expectedAllows = BRAIN_EGRESS_ALLOW.flatMap((h) => (BRAIN_EGRESS_METHODS[h] ?? [""]).map((m) => `${m} ${h}`)).sort();
  const allowKeys = (rows: { effect?: string | null; matchDomain: string; matchMethod?: string | null }[]) =>
    rows.filter((r) => r.effect === "allow").map((r) => `${r.matchMethod ?? ""} ${r.matchDomain}`).sort();

  await check("the gateway, the two ACME CAs and the apt mirrors, ahead of a block on everything else", async () => {
    const rules = brainEgressRules(ORG, brain.id);
    const allows = rules.filter((r) => r.effect === "allow");
    const block = rules.find((r) => r.effect === "block")!;
    assert.deepEqual(allowKeys(rules), expectedAllows);
    assert.equal(allows.length, 11, "5 hosts for any method, 3 apt hosts for GET and HEAD");
    assert.equal(block.matchDomain, "*");
    // Lower wins: every allow before the block, and the block before any org rule (default 1000).
    assert.ok(allows.every((a) => a.priority! < block.priority!));
    // And below anything the Security rules page accepts (0 and up), so no org rule can outrank it.
    assert.ok(block.priority! < 0);
    assert.ok(rules.every((r) => r.vmId === brain.id), "a brain rule was not scoped to the brain");
  });

  await check("both ACME CAs' extra hosts are allowed: ZeroSSL's account API and Let's Encrypt staging", async () => {
    // Found on the PR 6 round: with Let's Encrypt limited, Caddy's ZeroSSL fallback first asks
    // api.zerossl.com for account credentials, and a brain without it got no certificate.
    assert.ok(BRAIN_EGRESS_ALLOW.includes("api.zerossl.com"));
    assert.ok(BRAIN_EGRESS_ALLOW.includes("acme-staging-v02.api.letsencrypt.org"));
  });

  await check("the apt mirrors are allowed for GET and HEAD only, for unattended-upgrades", async () => {
    // Found on prod (2026-11): "Brain: nothing else" refused apt on every brain outside the nightly Update.
    const rules = brainEgressRules(ORG, brain.id);
    for (const host of ["mirror.hetzner.com", "archive.ubuntu.com", "security.ubuntu.com"]) {
      const methods = rules.filter((r) => r.effect === "allow" && r.matchDomain === host).map((r) => r.matchMethod).sort();
      assert.deepEqual(methods, ["GET", "HEAD"], host);
    }
    assert.ok(!(BRAIN_EGRESS_ALLOW as readonly string[]).includes("esm.ubuntu.com"));
    assert.ok(!(BRAIN_EGRESS_ALLOW as readonly string[]).includes("motd.ubuntu.com"));
  });

  await check("a brain made before a host was added gets the missing allows, once, and nothing else changes", async () => {
    // As an older brain: only the original three allows and the block.
    const old = brainEgressRules(ORG, brain.id).filter((r) => r.effect === "block" || ["ai-gateway.vercel.sh", "acme-v02.api.letsencrypt.org", "acme.zerossl.com"].includes(r.matchDomain));
    await db.delete(egressRule).where(eq(egressRule.vmId, brain.id));
    await db.insert(egressRule).values(old);
    // The two later ACME hosts, and the three apt hosts for GET and HEAD.
    assert.equal(await ensureBrainEgressRules(brain), 8);
    assert.equal(await ensureBrainEgressRules(brain), 0, "idempotent");
    const rows = await db.query.egressRule.findMany({ where: eq(egressRule.vmId, brain.id) });
    assert.deepEqual(allowKeys(rows), expectedAllows);
    assert.ok(rows.filter((r) => r.matchDomain === "mirror.hetzner.com").every((r) => r.matchMethod === "GET" || r.matchMethod === "HEAD"));
    assert.equal(rows.filter((r) => r.effect === "block").length, 1);
    await db.delete(egressRule).where(eq(egressRule.vmId, brain.id));
  });

  await db.delete(event).where(eq(event.organizationId, ORG));
  await db.delete(firewallCommand).where(eq(firewallCommand.organizationId, ORG));
  await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
  await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
  await db.delete(vm).where(eq(vm.organizationId, ORG));
  void firewall;
  await deleteThrowawayOrg(ORG);
  console.log(fails === 0 ? "\n✨ all passed" : `\n💥 ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

void main();
