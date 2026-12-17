/**
 * DB-backed test for the firewall's AI review on the control plane: the settings rules, the
 * `ai` block the box pulls with its egress rules, the "Scan now" command, and findings landing in
 * the Activity page's Findings view.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/egress-ai.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { llmCredential } from "@/lib/db/schema/llm";
import { egressAiSettings, egressRule } from "@/lib/db/schema/mitm";
import { agentActivity } from "@/lib/db/schema/activity";
import { eq, sql } from "drizzle-orm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET as rulesGET } from "@/app/(vm)/api/vm-agent/egress-rules/route";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { POST as permissionPOST } from "@/app/(vm)/api/vm-agent/permission/route";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { runListActivity } from "@/app/(activity)/lib/activity.rpc";
import { ensureAiReviewDefault, loadEgressAiView, openAiReviewHistory, requestAiScan, saveEgressAiInstructions, saveEgressAiSettings } from "./egress-ai.server";
import { updateEgressAiInstructionsInputSchema, updateEgressAiSettingsInputSchema } from "./egress-ai.schema";
import { findingsToNotify, flushHeldFindings, notifyFindings } from "./log-review-notify.server";
import { member as memberTable } from "@/lib/db/schema/auth";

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
const ocId = cuid();
const gatewayId = cuid();
const codexId = cuid();
const tag = cuid().slice(0, 8);
const admin = { userId: "test-user-admin", memberRole: "admin" };
/** AI Log Review's fields, as the card sends them: on, owners and admins, from medium. */
const LOG = { logReviewEnabled: true, logReviewNotify: "admins", logReviewNotifyUserIds: [] as string[], logReviewNotifyMinSeverity: "medium" } as const;
const member = { userId: "test-user-member", memberRole: "member" };

function req(url: string, body?: unknown, token?: string): Request {
  return new Request(`http://x${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function rulesAiRaw(token: string): Promise<Record<string, unknown> | null> {
  const res = await rulesGET(req("/api/vm-agent/egress-rules", undefined, token));
  assert.equal(res.status, 200);
  return ((await res.json()) as { ai: Record<string, unknown> | null }).ai;
}

/** The settings part of the block: each agent's context (`agents`) is tested in log-review-investigate.e2e.test.ts. */
async function rulesAi(token: string): Promise<unknown> {
  const ai = await rulesAiRaw(token);
  if (!ai) return ai;
  const { agents: _agents, ...rest } = ai;
  return rest;
}

async function main() {
  ORG = await createThrowawayOrg("egress-ai");
  console.log(`== setup under ${ORG} ==`);
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-ai-${tag}`, provider: "hetzner", status: "running", role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: mitmKeys.publicKey },
    { id: ocId, organizationId: ORG, name: `ai-bot-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" },
  ]);
  await db.insert(llmCredential).values([
    { id: gatewayId, organizationId: ORG, provider: "vercel_gateway", kind: "api_key", hint: "…abcd", placeholder: "vck-cc-x", state: "active", isDefault: false },
    { id: codexId, organizationId: ORG, provider: "openai_codex", kind: "oauth", hint: "a@b.c", placeholder: "", state: "active", isDefault: true },
  ]);
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);

  await check("the view offers the gateway key with Jev, not the ChatGPT login", async () => {
    const v = await loadEgressAiView(ORG, "admin");
    assert.deepEqual(v.credentials.map((c) => c.provider), ["vercel_gateway"]);
    assert.equal(v.settings.enabled, false);
    assert.equal(v.settings.credentialId, gatewayId);
    assert.equal(v.settings.model, "typesafe-ai/jev");
    assert.equal(v.hasFirewall, true);
  });

  await check("with no settings row saved, the box gets ai: null", async () => {
    assert.equal(await rulesAi(token), null);
  });

  await check("the firewall's beat turns the review on for an organisation that never said otherwise", async () => {
    await ensureAiReviewDefault({ organizationId: ORG });
    const row = (await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }))!;
    assert.equal(row.enabled, true);
    assert.equal(row.credentialId, gatewayId, "the org's own AI Gateway key is ranked first");
    assert.equal(row.model, "typesafe-ai/jev");
    assert.equal(row.dailyCallCap, 5000, "and the column defaults stand");
    assert.equal(row.scanIntervalHours, 6);
    assert.equal(row.autoApprovePerHour, 30);
    // With Log Review on, the agents' setup rides along (docs/plans/ai-log-review-agent.md).
    assert.ok(Array.isArray((await rulesAiRaw(token))?.agents));
    assert.deepEqual(await rulesAi(token), {
      credential_id: gatewayId,
      provider: "vercel_gateway",
      model: "typesafe-ai/jev",
      checks: true,
      log_review: true,
      daily_call_cap: 5000,
      scan_interval_hours: 6,
      auto_approve_per_hour: 30,
      request_instructions: null,
      review_instructions: null,
    });
  });

  await check("a review somebody switched off stays off, however many beats go by", async () => {
    await saveEgressAiSettings(ORG, admin, { ...LOG, enabled: false, logReviewEnabled: false, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 5000, scanIntervalHours: 6, autoApprovePerHour: 30 });
    await ensureAiReviewDefault({ organizationId: ORG });
    await ensureAiReviewDefault({ organizationId: ORG });
    assert.equal((await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }))!.enabled, false, "the row is the person's answer; it is never overwritten");
    assert.equal(await rulesAi(token), null);
  });

  await check("a key the organisation bought for its agents is never volunteered", async () => {
    await db.delete(egressAiSettings).where(eq(egressAiSettings.organizationId, ORG));
    await db.update(llmCredential).set({ state: "removed" }).where(eq(llmCredential.id, gatewayId));
    const openaiId = cuid();
    await db
      .insert(llmCredential)
      .values({ id: openaiId, organizationId: ORG, provider: "openai", kind: "api_key", hint: "…a1b2", placeholder: "sk-cc-openai-x", state: "active", isDefault: true });
    await ensureAiReviewDefault({ organizationId: ORG });
    assert.equal(
      await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }),
      undefined,
      "switching the review on against it would spend the customer's money on something nobody asked for",
    );
    // It is still offered on the card — the objection is to volunteering it, not to using it.
    assert.ok((await loadEgressAiView(ORG, "admin")).credentials.some((c) => c.id === openaiId));
    await db.delete(llmCredential).where(eq(llmCredential.id, openaiId));
    await db.update(llmCredential).set({ state: "active" }).where(eq(llmCredential.id, gatewayId));
  });

  await check("an organisation with nothing to review with is left without a row", async () => {
    await db.delete(egressAiSettings).where(eq(egressAiSettings.organizationId, ORG));
    await db.update(llmCredential).set({ state: "pending" }).where(eq(llmCredential.id, gatewayId));
    await ensureAiReviewDefault({ organizationId: ORG });
    assert.equal(await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }), undefined, "nothing is written until a key is live; the next beat asks again");
    await db.update(llmCredential).set({ state: "active" }).where(eq(llmCredential.id, gatewayId));
  });

  await check("the plan's included AI tokens are enough on their own", async () => {
    // What a brand-new organisation actually has: no key of its own, just the included tokens.
    await db.delete(egressAiSettings).where(eq(egressAiSettings.organizationId, ORG));
    await db.update(llmCredential).set({ state: "removed" }).where(eq(llmCredential.id, gatewayId));
    const includedId = cuid();
    await db
      .insert(llmCredential)
      .values({ id: includedId, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", hint: "Included", placeholder: "vck-cc-included-x", state: "active", isDefault: true });
    await ensureAiReviewDefault({ organizationId: ORG });
    const row = (await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }))!;
    assert.equal(row.enabled, true);
    assert.equal(row.credentialId, includedId);
    assert.equal(row.model, "typesafe-ai/jev", "Jev is covered by the included tokens (INCLUDED_REVIEW_MODELS)");
    assert.equal((await rulesAi(token) as { provider: string }).provider, "controlclaw_included");

    // Put the org back the way the rest of the run expects it.
    await db.delete(egressAiSettings).where(eq(egressAiSettings.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.id, includedId));
    await db.update(llmCredential).set({ state: "active" }).where(eq(llmCredential.id, gatewayId));
  });

  await check("a member cannot change it; a ChatGPT login cannot be used; on needs a key", async () => {
    const base = { ...LOG, enabled: true, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 1000, scanIntervalHours: 3, autoApprovePerHour: 12 };
    await assert.rejects(saveEgressAiSettings(ORG, member, base), /Insufficient permissions/);
    await assert.rejects(saveEgressAiSettings(ORG, admin, { ...base, credentialId: codexId }), /cannot be used/);
    await assert.rejects(saveEgressAiSettings(ORG, admin, { ...base, credentialId: null }), /Pick a model provider/);
    await assert.rejects(requestAiScan(ORG, admin), /Turn AI Log Review on first/);
  });

  await check("on: the box gets provider, model, cap and interval", async () => {
    const v = await saveEgressAiSettings(ORG, admin, { ...LOG, enabled: true, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 1000, scanIntervalHours: 3, autoApprovePerHour: 12 });
    assert.equal(v.settings.enabled, true);
    assert.deepEqual(await rulesAi(token), { credential_id: gatewayId, provider: "vercel_gateway", model: "typesafe-ai/jev", checks: true, log_review: true, daily_call_cap: 1000, scan_interval_hours: 3, auto_approve_per_hour: 12, request_instructions: null, review_instructions: null });
  });

  await check("the owner's instructions: saved, trimmed, capped, sent to the box; a member cannot", async () => {
    const base = { ...LOG, enabled: true, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 1000, scanIntervalHours: 3, autoApprovePerHour: 12 };
    const v = await saveEgressAiSettings(ORG, admin, updateEgressAiSettingsInputSchema.parse({ ...base, requestInstructions: "  Treat httpbin.org as exfiltration.  ", reviewInstructions: "" }));
    assert.equal(v.settings.requestInstructions, "Treat httpbin.org as exfiltration.");
    assert.equal(v.settings.reviewInstructions, null, "empty is none");
    assert.match(v.questions.request, /^verdict \(choice\): The state describes one outbound HTTP request/);
    assert.match(v.questions.review, /^risk \(score\):/);
    assert.ok(!v.questions.request.includes("httpbin"), "the fixed questions carry no owner text");
    const ai = (await rulesAi(token)) as Record<string, unknown>;
    assert.equal(ai.request_instructions, "Treat httpbin.org as exfiltration.");
    assert.equal(ai.review_instructions, null);
    // Saving the other settings without the fields leaves them alone.
    await saveEgressAiSettings(ORG, admin, { ...base, dailyCallCap: 1001 });
    assert.equal((await loadEgressAiView(ORG, "admin")).settings.requestInstructions, "Treat httpbin.org as exfiltration.");
    // Instructions alone (the WebMCP tool's route).
    const w = await saveEgressAiInstructions(ORG, admin, updateEgressAiInstructionsInputSchema.parse({ reviewInstructions: "Flag new hosts." }));
    assert.equal(w.settings.reviewInstructions, "Flag new hosts.");
    assert.equal(w.settings.requestInstructions, "Treat httpbin.org as exfiltration.");
    await assert.rejects(saveEgressAiInstructions(ORG, member, { reviewInstructions: "x" }), /Insufficient permissions/);
    assert.equal(updateEgressAiInstructionsInputSchema.safeParse({ reviewInstructions: "x".repeat(2001) }).success, false);
    assert.equal(updateEgressAiInstructionsInputSchema.safeParse({}).success, false);
    await saveEgressAiInstructions(ORG, admin, { requestInstructions: null, reviewInstructions: null });
    assert.equal(((await rulesAi(token)) as Record<string, unknown>).request_instructions, null);
  });

  await check("the two switches: a firewall that runs them apart gets both; an older one keeps the old rule", async () => {
    const base = { ...LOG, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 1000, scanIntervalHours: 3, autoApprovePerHour: 12 };
    const split = (on: boolean) => db.update(vm).set({ access: on ? { at: new Date().toISOString(), open: false, aiLogReview: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 } : null }).where(eq(vm.id, mitmId));
    await saveEgressAiSettings(ORG, admin, { ...base, enabled: false, logReviewEnabled: true });
    assert.equal(await rulesAi(token), null, "an older firewall reads any block as everything on, so it gets none while the AI Firewall is off");
    assert.equal((await loadEgressAiView(ORG, "admin")).splitSupported, false);
    await split(true);
    const ai = (await rulesAi(token)) as Record<string, unknown>;
    assert.equal(ai.checks, false);
    assert.equal(ai.log_review, true);
    assert.equal((await loadEgressAiView(ORG, "admin")).splitSupported, true);
    await saveEgressAiSettings(ORG, admin, { ...base, enabled: true, logReviewEnabled: false });
    assert.deepEqual(((await rulesAi(token)) as Record<string, unknown>).log_review, false);
    await saveEgressAiSettings(ORG, admin, { ...base, enabled: false, logReviewEnabled: false });
    assert.equal(await rulesAi(token), null, "both off: no block at all");
    await assert.rejects(requestAiScan(ORG, admin), /Turn AI Log Review on first/);
    await split(false);
    await saveEgressAiSettings(ORG, admin, { ...base, enabled: true, logReviewEnabled: true });
  });

  await check("Notify: only the org's own people, at least one picked, and the list is kept only for Specific people", async () => {
    await db.insert(memberTable).values([
      { id: cuid(), organizationId: ORG, userId: "test-admin", role: "admin" },
      { id: cuid(), organizationId: ORG, userId: "test-member", role: "member" },
    ]);
    const base = { ...LOG, enabled: true, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 1000, scanIntervalHours: 3, autoApprovePerHour: 12 };
    const stale = await saveEgressAiSettings(ORG, admin, { ...base, logReviewNotify: "members", logReviewNotifyUserIds: ["test-solo-owner", "test-admin"] });
    assert.deepEqual(stale.settings.logReviewNotifyUserIds, ["test-admin"], "someone who is not a member is dropped, so a switch's save never fails on the list");
    await assert.rejects(saveEgressAiSettings(ORG, admin, { ...base, logReviewNotify: "members", logReviewNotifyUserIds: [] }), /at least one person/);
    let v = await saveEgressAiSettings(ORG, admin, { ...base, logReviewNotify: "members", logReviewNotifyUserIds: ["test-member", "test-member"], logReviewNotifyMinSeverity: "high" });
    assert.deepEqual(v.settings.logReviewNotifyUserIds, ["test-member"]);
    assert.equal(v.settings.logReviewNotifyMinSeverity, "high");
    assert.deepEqual(v.members.map((m) => m.userId).sort(), ["test-admin", "test-member"]);
    assert.deepEqual((await loadEgressAiView(ORG, "member")).members, [], "a member does not get the others' addresses");
    v = await saveEgressAiSettings(ORG, admin, { ...base, logReviewNotify: "members", logReviewNotifyUserIds: ["test-solo-owner"] });
    assert.equal(v.settings.logReviewNotify, "admins", "nobody picked is left: the owners and admins are told instead");
    assert.deepEqual(v.settings.logReviewNotifyUserIds, []);
    v = await saveEgressAiSettings(ORG, admin, { ...base, logReviewNotify: "admins", logReviewNotifyUserIds: ["test-member"] });
    assert.deepEqual(v.settings.logReviewNotifyUserIds, []);
    v = await saveEgressAiSettings(ORG, admin, { ...base, logReviewNotifyMinSeverity: "low" });
    assert.equal(v.settings.logReviewNotifyMinSeverity, "medium", "low findings are never emailed: Notify from low is saved as medium");
    assert.equal(updateEgressAiSettingsInputSchema.safeParse({ ...base, logReviewNotify: "everyone" }).success, false);
  });

  await check("an MCP client from before the split leaves AI Log Review's fields out: they keep their saved values", async () => {
    const base = { ...LOG, enabled: true, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 1000, scanIntervalHours: 3, autoApprovePerHour: 12 };
    await saveEgressAiSettings(ORG, admin, { ...base, logReviewEnabled: false, logReviewNotify: "members", logReviewNotifyUserIds: ["test-member"], logReviewNotifyMinSeverity: "high" });
    const old = updateEgressAiSettingsInputSchema.parse({ enabled: false, credentialId: gatewayId, model: "typesafe-ai/jev", dailyCallCap: 900, scanIntervalHours: 3, autoApprovePerHour: 12 });
    const v = await saveEgressAiSettings(ORG, admin, old);
    assert.equal(v.settings.enabled, false);
    assert.equal(v.settings.dailyCallCap, 900);
    assert.equal(v.settings.logReviewEnabled, false);
    assert.equal(v.settings.logReviewNotify, "members");
    assert.deepEqual(v.settings.logReviewNotifyUserIds, ["test-member"]);
    assert.equal(v.settings.logReviewNotifyMinSeverity, "high");
    await saveEgressAiSettings(ORG, admin, base);
  });

  await check("a credential that is not active yet keeps the review off on the box", async () => {
    await db.update(llmCredential).set({ state: "pending" }).where(eq(llmCredential.id, gatewayId));
    assert.equal(await rulesAi(token), null);
    await db.update(llmCredential).set({ state: "active" }).where(eq(llmCredential.id, gatewayId));
  });

  await check("Scan now queues an ai.scan command and the view shows it", async () => {
    const { id } = await requestAiScan(ORG, admin);
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, id) });
    assert.equal(row?.action, "ai.scan");
    assert.equal(row?.mitmVmId, mitmId);
    const v = await loadEgressAiView(ORG, "admin");
    assert.equal(v.lastScan?.status, "queued");
  });

  const finding = (i: number, extra: Record<string, unknown> = {}) => ({
    source: "ai_review",
    finding_id: `${tag}-${i}`,
    ts: Date.now() / 1000,
    vm_id: ocId,
    kind: "review",
    severity: "high",
    category: "data_exfiltration",
    explanation: "It posts a large payload to a paste site.",
    hosts: ["paste.example"],
    flow_ids: ["f1", "f2"],
    model: "typesafe-ai/jev",
    ...extra,
  });

  await check("findings from the firewall land once, and show in the Findings view", async () => {
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [finding(1), finding(2, { kind: "scan", severity: "low", category: "made_up", explanation: null })] }, token));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { accepted: 2, duplicates: 0 });
    const again = await activityPOST(req("/api/vm-agent/activity", { records: [finding(1)] }, token));
    assert.deepEqual(await again.json(), { accepted: 0, duplicates: 1 });

    const out = await runListActivity(ORG, { source: "findings", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    assert.equal(out.total, 2);
    assert.deepEqual(out.counts, { all: 2, allow: 1, ask: 0, block: 1 });
    const high = out.rows.find((r) => r.status === "high")!;
    assert.equal(high.verdict, "block");
    assert.equal(high.source, "AI review");
    assert.equal(high.agent, `ai-bot-${tag}`);
    assert.equal(high.message, "Possible data exfiltration · paste.example. It posts a large payload to a paste site.");
    const low = out.rows.find((r) => r.status === "low")!;
    assert.equal(low.source, "AI scan");
    assert.match(low.message, /^Unusual destination/, "an unknown category falls back");

    const onlyHigh = await runListActivity(ORG, { source: "findings", verdict: "block", q: "", limit: 25, offset: 0 }, "owner");
    assert.equal(onlyHigh.total, 1);
    const network = await runListActivity(ORG, { source: "network", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    assert.equal(network.total, 0, "findings stay out of the Network view");
  });

  await check("AI Log Review off: findings from the firewall are dropped, so the switch holds on an older firewall too", async () => {
    await db.update(egressAiSettings).set({ logReviewEnabled: false }).where(eq(egressAiSettings.organizationId, ORG));
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [finding(10)] }, token));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { accepted: 0, duplicates: 0 });
    assert.equal(await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `ai:${tag}-10`) }), undefined);
    await db.update(egressAiSettings).set({ logReviewEnabled: true }).where(eq(egressAiSettings.organizationId, ORG));
  });

  await check("findings at or above Notify from are emailed once each: throttled, held ones flushed later, a high one at once", async () => {
    const notifiedAt = async () => (await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }))!.logReviewNotifiedAt;
    // Count the simulated sends to this org's admin (SIMULATE_EMAIL=true in dev).
    const sends: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => {
      if (typeof a[0] === "string" && a[0].startsWith("[email] simulated send to admin@test.example.com")) sends.push(a[0]);
      else log(...a);
    };
    // Time passing: the last email and every row this org has move sixteen minutes into the past.
    const sixteenMinutesLater = async () => {
      await db.execute(sql`update egress_ai_settings set log_review_notified_at = log_review_notified_at - interval '16 minutes' where organization_id = ${ORG}`);
      await db.execute(sql`update agent_activity set created_at = created_at - interval '16 minutes' where organization_id = ${ORG}`);
      // And when each became ready for an email (docs/plans/ai-log-review-agent.md): the window is on it.
      await db.execute(sql`update ai_finding_review set ready_at = ready_at - interval '16 minutes' where organization_id = ${ORG}`);
    };
    try {
      await db.update(egressAiSettings).set({ logReviewNotify: "admins", logReviewNotifyMinSeverity: "medium", logReviewNotifiedAt: null }).where(eq(egressAiSettings.organizationId, ORG));
      // Everything before this test was already covered; start the window here.
      await db.execute(sql`update egress_ai_settings set log_review_notified_at = now() - interval '20 minutes' where organization_id = ${ORG}`);
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(20, { severity: "low", hosts: [`paste-20.example`] })] }, token));
      assert.equal(sends.length, 0, "a low finding is below medium");
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(21, { severity: "medium", hosts: [`paste-21.example`] })] }, token));
      assert.equal(sends.length, 1, "a medium finding is emailed to the owners and admins");
      const first = (await notifiedAt())!;
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(21, { severity: "medium", hosts: [`paste-21.example`] })] }, token));
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(22, { severity: "medium", hosts: [`paste-22.example`] })] }, token));
      assert.equal(sends.length, 1, "a re-shipped one sends nothing, and another medium waits out the 15 minutes");
      await flushHeldFindings();
      assert.equal(sends.length, 1, "the flush waits for the throttle too");
      assert.equal((await notifiedAt())!.getTime(), first.getTime());
      // Fifteen minutes on, with no new finding: the flush sends the held one, and only once.
      await sixteenMinutesLater();
      await flushHeldFindings();
      assert.equal(sends.length, 2, "the held finding is emailed by the flush");
      await sixteenMinutesLater();
      await flushHeldFindings();
      assert.equal(sends.length, 2, "nothing is emailed twice: the held finding was in the last window");
      // The same host, kind and severity again within a day: a repeat, not emailed again.
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(25, { severity: "medium", hosts: [`paste-21.example`] })] }, token));
      await sixteenMinutesLater();
      await flushHeldFindings();
      assert.equal(sends.length, 2, "a repeat of a finding already emailed is not emailed again");
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(23, { severity: "high", hosts: [`paste-23.example`] })] }, token));
      assert.equal(sends.length, 3, "a high finding is not held back");
      await db.update(egressAiSettings).set({ logReviewNotify: "nobody", logReviewNotifiedAt: null }).where(eq(egressAiSettings.organizationId, ORG));
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(24, { severity: "high", hosts: [`paste-24.example`] })] }, token));
      await flushHeldFindings();
      assert.equal(sends.length, 3, "Nobody: no email, now or later");
      assert.equal(await notifiedAt(), null);
    } finally {
      console.log = log;
    }
    assert.deepEqual(findingsToNotify([{ status: "low" }, { status: "high" }, { status: "medium" }], "medium").map((f) => f.status), ["high", "medium"]);
  });

  await check("low findings are never emailed, even with a Notify from of low saved before that", async () => {
    const notifiedAt = async () => (await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) }))!.logReviewNotifiedAt;
    const sends: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => {
      if (typeof a[0] === "string" && a[0].startsWith("[email] simulated send to admin@test.example.com")) sends.push(a[0]);
      else log(...a);
    };
    try {
      // A `low` saved before the change: it reads as medium and emails nothing low.
      await db.update(egressAiSettings).set({ logReviewNotify: "admins", logReviewNotifyMinSeverity: "low" }).where(eq(egressAiSettings.organizationId, ORG));
      assert.equal((await loadEgressAiView(ORG, "admin")).settings.logReviewNotifyMinSeverity, "medium");
      // Every finding so far was covered (the last check left a high one behind Nobody); the window starts here.
      await db.execute(sql`update agent_activity set created_at = created_at - interval '30 minutes' where organization_id = ${ORG}`);
      await db.execute(sql`update ai_finding_review set ready_at = ready_at - interval '30 minutes' where organization_id = ${ORG}`);
      await db.execute(sql`update egress_ai_settings set log_review_notified_at = now() - interval '20 minutes' where organization_id = ${ORG}`);
      const mark = (await notifiedAt())!;

      // Only low findings: no email, now or from the flush, and the mark does not move.
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(30, { severity: "low" }), finding(31, { severity: "low", category: "unusual_destination" })] }, token));
      assert.equal(sends.length, 0, "a batch of only low findings sends nothing");
      assert.deepEqual(await notifyFindings(ORG, [{ status: "low", vmId: ocId, detail: {} }]), []);
      // The flush covers every org in the database, so count this org's sends, not its return value.
      await flushHeldFindings();
      assert.equal(sends.length, 0, "the flush does not send low findings either");
      assert.equal((await notifiedAt())!.getTime(), mark.getTime(), "low findings do not claim a window");

      // Low and medium: the email lists only the medium. The batch is shipped with Nobody set, so
      // the email is sent by the call below and its lines can be read back.
      await db.update(egressAiSettings).set({ logReviewNotify: "nobody" }).where(eq(egressAiSettings.organizationId, ORG));
      await activityPOST(req("/api/vm-agent/activity", { records: [finding(32, { severity: "low" }), finding(33, { severity: "medium" })] }, token));
      await db.update(egressAiSettings).set({ logReviewNotify: "admins" }).where(eq(egressAiSettings.organizationId, ORG));
      const listed = await notifyFindings(ORG, [
        { status: "low", vmId: ocId, detail: {} },
        { status: "medium", vmId: ocId, detail: {} },
      ]);
      assert.deepEqual(listed, ["medium"], "only the medium is listed, not the three low ones in the same window");
      assert.equal(sends.length, 1);
      assert.ok((await notifiedAt())!.getTime() > mark.getTime());
    } finally {
      console.log = log;
      await db.update(egressAiSettings).set({ logReviewNotifyMinSeverity: "medium" }).where(eq(egressAiSettings.organizationId, ORG));
    }
    assert.deepEqual(findingsToNotify([{ status: "low" }, { status: "medium" }], "low").map((f) => f.status), ["medium"]);
  });

  await check("inline review: only allow rules carry ai_review to the box", async () => {
    await db.insert(egressRule).values([
      { id: cuid(), organizationId: ORG, name: "paste-ai", matchDomain: "paste.example", effect: "allow", aiReview: true, priority: 10 },
      { id: cuid(), organizationId: ORG, name: "ask-ai", matchDomain: "ask.example", effect: "require_permission", aiReview: true, priority: 20 },
      { id: cuid(), organizationId: ORG, name: "ask-policy", matchDomain: "api.github.com", effect: "require_permission", aiReview: true, aiPolicy: "Approve issue comments on acme repos.", priority: 30 },
      { id: cuid(), organizationId: ORG, name: "plain", matchDomain: "*", effect: "allow", priority: 1000 },
      { id: cuid(), organizationId: ORG, name: "bin-note", matchDomain: "httpbin.org", effect: "allow", aiReview: true, aiPolicy: "Only our own bins.", priority: 40 },
    ]);
    const res = await rulesGET(req("/api/vm-agent/egress-rules", undefined, token));
    const { rules } = (await res.json()) as { rules: Array<Record<string, unknown>> };
    assert.equal(rules.find((r) => r.name === "paste-ai")?.ai_review, true);
    assert.equal("ai_review" in rules.find((r) => r.name === "ask-ai")!, false, "an Ask rule without a policy has nothing for the AI to do");
    const withPolicy = rules.find((r) => r.name === "ask-policy")!;
    assert.equal(withPolicy.ai_review, true);
    assert.equal(withPolicy.ai_policy, "Approve issue comments on acme repos.");
    assert.equal("ai_review" in rules.find((r) => r.name === "plain")!, false);
    assert.equal("ai_policy" in rules.find((r) => r.name === "paste-ai")!, false);
    const note = rules.find((r) => r.name === "bin-note")!;
    assert.equal(note.ai_review, true);
    assert.equal(note.ai_policy, "Only our own bins.", "an Allow rule's note for the AI goes to the box");
  });

  await check("a finding row links to its run; the history opens only on a firewall that serves it", async () => {
    const out = await runListActivity(ORG, { source: "findings", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    assert.ok(out.rows.some((r) => r.status === "high" && r.review?.vmId === ocId && r.review.runId === `${tag}-1`));
    const who = { ...member, email: null };
    await assert.rejects(openAiReviewHistory(ORG, who, { vmId: ocId }), /Update your firewall/);
    const keys = generateEd25519Keypair();
    await db.update(vm).set({ saasPrivateKey: keys.privateKey, lastSeenAt: new Date(), access: { at: new Date().toISOString(), open: true, aiReview: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 } }).where(eq(vm.id, mitmId));
    const v = await loadEgressAiView(ORG, "member");
    assert.equal(v.historyAvailable, true);
    assert.deepEqual(v.agents.map((a) => a.id), [ocId]);
    const { url } = await openAiReviewHistory(ORG, who, { vmId: ocId, runId: `${tag}-1` });
    assert.match(url, new RegExp(`/__cc/doctor/ai-review/open#i=[^&]+&run=${tag}-1$`));
    await assert.rejects(openAiReviewHistory(ORG, who, { vmId: mitmId }), /Agent not found/, "the firewall itself is not an agent");
    await assert.rejects(openAiReviewHistory(ORG, { userId: "x", memberRole: "guest", email: null }, { vmId: ocId }), /Insufficient permissions/);
  });

  await check("an AI-blocked request shows who decided and why in the Network view", async () => {
    const egress = (i: number, extra: Record<string, unknown>) => ({ flow_id: `${tag}-e${i}`, ts: Date.now() / 1000, vm_id: ocId, host: "paste.example", method: "POST", path: "/api/post", rule: "paste-ai", ...extra });
    const res = await activityPOST(req("/api/vm-agent/activity", {
      records: [
        egress(1, { effect: "block", status: 403, ai: { verdict: "block", category: "data_exfiltration", cached: false } }),
        egress(2, { effect: "allow", status: 200, ai: { verdict: "allow", category: "normal", cached: true } }),
        egress(3, { effect: "allow", status: 200, ai: { verdict: "maybe", category: "x" } }),
      ],
    }, token));
    assert.deepEqual(await res.json(), { accepted: 3, duplicates: 0 }, "a malformed ai field is dropped, not the record");
    const out = await runListActivity(ORG, { source: "network", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    const blocked = out.rows.find((r) => r.verdict === "block")!;
    assert.equal(blocked.source, "AI review (paste-ai)");
    assert.equal(blocked.message, "POST paste.example/api/post · Possible data exfiltration");
    const allowed = out.rows.filter((r) => r.verdict === "allow");
    assert.ok(allowed.every((r) => r.source === "paste-ai"), "an AI allow keeps the rule as the decider");
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `egress:${tag}-e1`) });
    assert.deepEqual(row?.detail.ai, { verdict: "block", category: "data_exfiltration", cached: false });
  });

  await check("an Ask the AI approved is a decision in the log, once, and says so in Network", async () => {
    const approved = { flow_id: `${tag}-a1`, ts: Date.now() / 1000, vm_id: ocId, host: "api.github.com", method: "POST", path: "/repos/acme/app/issues/1/comments", rule: "ask-policy", effect: "allow", status: 201, permission_id: "perm_ai1", ai: { verdict: "allow", category: "normal", by: "ai" } };
    const first = await activityPOST(req("/api/vm-agent/activity", { records: [approved] }, token));
    assert.deepEqual(await first.json(), { accepted: 1, duplicates: 0 });
    const again = await activityPOST(req("/api/vm-agent/activity", { records: [approved] }, token));
    assert.deepEqual(await again.json(), { accepted: 0, duplicates: 1 });
    const decisions = await runListActivity(ORG, { source: "decisions", verdict: "allow", q: "comments", limit: 25, offset: 0 }, "owner");
    assert.equal(decisions.total, 1, "one decision, not one per upload");
    assert.equal(decisions.rows[0].source, "AI review");
    assert.equal(decisions.rows[0].message, "POST api.github.com/repos/acme/app/issues/1/comments");
    const net = await runListActivity(ORG, { source: "network", verdict: "allow", q: "comments", limit: 25, offset: 0 }, "owner");
    assert.equal(net.rows[0].source, "AI review (ask-policy)");
    assert.match(net.rows[0].message, /approved by the AI under the rule's policy$/);
  });

  await check("a permission the AI asked for says so on the card", async () => {
    const res = await permissionPOST(req("/api/vm-agent/permission", {
      permission_id: `perm_${tag}`, scope: "DELETE api.github.com/repos/x", summary: "DELETE api.github.com/repos/x",
      host: "api.github.com", method: "DELETE", path: "/repos/x", ai_reason: "destructive_change",
    }, token));
    assert.equal(res.status, 200);
    const row = await db.query.permissionRequest.findFirst({ where: eq(permissionRequest.externalId, `perm_${tag}`) });
    assert.deepEqual(row?.detail.at(-1), ["AI review", "Destructive change"]);
    const decisions = await runListActivity(ORG, { source: "decisions", verdict: "ask", q: "", limit: 25, offset: 0 }, "owner");
    assert.equal(decisions.rows.find((r) => r.message.includes("api.github.com/repos/x"))?.source, "AI review");
    const plain = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `perm2_${tag}`, host: "h", method: "GET", path: "/", ai_reason: "bogus" }, token));
    assert.equal(plain.status, 200, "an unknown reason is ignored, not an error");
  });

  await check("an OpenClaw box may not ship findings", async () => {
    const ocKeys = generateEd25519Keypair();
    await db.update(vm).set({ vmPublicKey: ocKeys.publicKey }).where(eq(vm.id, ocId));
    const res = await activityPOST(req("/api/vm-agent/activity", { records: [finding(3)] }, await signJwt({ vmId: ocId }, ocKeys.privateKey)));
    assert.equal(res.status, 403);
  });

  await check("removing the credential clears it from the settings", async () => {
    await db.delete(llmCredential).where(eq(llmCredential.id, gatewayId));
    const row = await db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, ORG) });
    assert.equal(row?.credentialId, null);
    assert.equal(await rulesAi(token), null);
    const v = await loadEgressAiView(ORG, "admin");
    assert.equal(v.settings.enabled, false, "the card shows it off, as the firewall sees it");
  });

  console.log("== teardown ==");
  await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
  await db.delete(permissionRequest).where(eq(permissionRequest.organizationId, ORG));
  await db.delete(vm).where(eq(vm.id, mitmId));
  await db.delete(vm).where(eq(vm.id, ocId));
  console.log(fails ? `💥 ${fails} failed` : "🎉 egress AI tests passed");
  await deleteThrowawayOrg(ORG);
  process.exit(fails);
}

void main();
