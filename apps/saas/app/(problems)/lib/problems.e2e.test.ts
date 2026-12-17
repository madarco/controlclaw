/**
 * DB-backed tests for the problems list (docs/features/problems.md): model refusals through the
 * real ingest route, the agent's minute sample, the sweep over stored state, what closes by itself,
 * and the daily email (simulated).
 *
 * Run: SIMULATE_EMAIL=true npx tsx -r ./scripts/server-only-shim.cjs "app/(problems)/lib/problems.e2e.test.ts"
 */
import assert from "node:assert/strict";
import type * as React from "react";
import { render } from "@react-email/components";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { member, organization, user } from "@/lib/db/schema/auth";
import { problem, orgProblemSettings } from "@/lib/db/schema/problems";
import { agentActivity } from "@/lib/db/schema/activity";
import { channelConnection } from "@/lib/db/schema/channels";
import { agentLlmBinding, llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { mcpServer } from "@/lib/db/schema/mcp-servers";
import { agentmailOrg } from "@/lib/db/schema/agentmail";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { clearModelProblems, clearProblems, holdCondition, listProblems, pruneResolvedProblems, sweepOrg } from "./problems.server";
import { emailOrgProblems } from "./problems-email.server";
import { EMAIL_EVERY_MS, EMAIL_HOLD_MS, problemKey } from "./problem-rules";

process.env.SIMULATE_EMAIL = "true";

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

const agentKeys = generateEd25519Keypair();
const mitmKeys = generateEd25519Keypair();
const agentId = cuid();
const mitmId = cuid();

async function ship(vmId: string, keys: { privateKey: string }, records: unknown[]) {
  const token = await signJwt({ vmId }, keys.privateKey);
  const res = await activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
  assert.equal(res.status, 200, await res.clone().text());
  return res;
}

const egress = (over: Record<string, unknown>) => ({ flow_id: cuid(), ts: Date.now() / 1000, vm_id: agentId, host: "api.openai.com", method: "POST", path: "/v1/chat/completions", effect: "allow", ...over });
const sample = (over: Record<string, unknown> = {}) => ({ source: "metric", ts: Date.now(), cpu_pct: 10, mem_pct: 40, disk_pct: 30, disk_volume: "data", load1: 0.2, ...over });

async function live(org: string) {
  return db.select().from(problem).where(and(eq(problem.organizationId, org)));
}
const byKey = async (org: string, key: string) => (await live(org)).filter((p) => p.key === key);

async function main() {
  const ORG = await createThrowawayOrg("problems");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: agentId, organizationId: ORG, name: `pb-agent-${agentId.slice(0, 6)}`, role: "openclaw", vmPublicKey: agentKeys.publicKey, ...box },
    { id: mitmId, organizationId: ORG, name: `pb-mitm-${mitmId.slice(0, 6)}`, role: "mitm", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
  ]);

  console.log("problems");

  const refused = problemKey(agentId, "model_key_refused", "api.openai.com");

  await check("two refused calls are watched, not shown; the third opens it", async () => {
    await ship(mitmId, mitmKeys, [egress({ status: 401, model_error: "auth" }), egress({ status: 401, model_error: "auth" })]);
    let rows = await byKey(ORG, refused);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, "watching");
    assert.equal(rows[0]!.count, 2);
    assert.equal((await listProblems(ORG)).length, 0, "nobody sees a watching row");
    await ship(mitmId, mitmKeys, [egress({ status: 401, model_error: "auth" })]);
    rows = await byKey(ORG, refused);
    assert.equal(rows[0]!.state, "open");
    const listed = await listProblems(ORG);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.text, "OpenAI refused the agent's key.");
    assert.equal(listed[0]!.fix?.href, `/dashboard/agents/${agentId}#model`);
  });

  await check("a batch the firewall ships twice counts once", async () => {
    const before = (await byKey(ORG, refused))[0]!.count;
    const rec = egress({ status: 401, model_error: "auth" });
    await ship(mitmId, mitmKeys, [rec]);
    await ship(mitmId, mitmKeys, [rec]);
    assert.equal((await byKey(ORG, refused))[0]!.count, before + 1);
  });

  await check("traffic the firewall puts on another organization's agent counts for nobody", async () => {
    const other = await createThrowawayOrg("problems-other");
    const foreign = cuid();
    await db.insert(vm).values({ id: foreign, organizationId: other, name: `pb-foreign-${foreign.slice(0, 6)}`, role: "openclaw", ...box });
    await ship(mitmId, mitmKeys, [1, 2, 3, 4].map(() => egress({ vm_id: foreign, host: "api.mistral.ai", status: 401, model_error: "auth" })));
    assert.equal((await live(ORG)).filter((p) => p.target === "api.mistral.ai").length, 0);
    assert.equal((await live(other)).length, 0);
    await deleteThrowawayOrg(other);
  });

  await check("a call that gets through to the same provider resolves it; another provider's does not", async () => {
    await ship(mitmId, mitmKeys, [egress({ host: "api.anthropic.com", status: 200 })]);
    assert.equal((await byKey(ORG, refused))[0]!.state, "open");
    await ship(mitmId, mitmKeys, [egress({ status: 200, ts: Date.now() / 1000 + 1 })]);
    const rows = await byKey(ORG, refused);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.state, "resolved");
    assert.ok(rows[0]!.resolvedAt);
  });

  await check("a problem that comes back is a new row", async () => {
    await ship(mitmId, mitmKeys, [1, 2, 3].map((i) => egress({ status: 401, model_error: "auth", ts: Date.now() / 1000 + 2 + i })));
    const rows = await byKey(ORG, refused);
    assert.deepEqual(rows.map((r) => r.state).sort(), ["open", "resolved"]);
  });

  await check("a rate limit is not closed by a success, only by quiet", async () => {
    const key = problemKey(agentId, "model_rate_limited", "api.openai.com");
    await ship(mitmId, mitmKeys, Array.from({ length: 20 }, () => egress({ status: 429, model_error: "rate_limit" })));
    await ship(mitmId, mitmKeys, [egress({ status: 200, ts: Date.now() / 1000 + 30 })]);
    assert.equal((await byKey(ORG, key))[0]!.state, "open");
    await sweepOrg(ORG, new Date(Date.now() + 31 * 60_000));
    assert.equal((await byKey(ORG, key))[0]!.state, "resolved");
  });

  await check("the agent's sample: a crash loop opens after five minutes and closes when it runs", async () => {
    const key = problemKey(agentId, "openclaw_down", "");
    await ship(agentId, agentKeys, [sample({ openclaw: "crashing" })]);
    assert.equal((await byKey(ORG, key))[0]!.state, "watching");
    await db.update(problem).set({ firstSeenAt: new Date(Date.now() - 6 * 60_000) }).where(eq(problem.key, key));
    await ship(agentId, agentKeys, [sample({ openclaw: "crashing" })]);
    assert.equal((await byKey(ORG, key))[0]!.state, "open");
    await ship(agentId, agentKeys, [sample({ openclaw: "running" })]);
    assert.equal((await byKey(ORG, key))[0]!.state, "resolved");
  });

  await check("the agent's sample: a revoked Telegram token, on a connection the console set up", async () => {
    const connId = cuid();
    await db.insert(channelConnection).values({ id: connId, organizationId: ORG, vmId: agentId, type: "telegram", state: "active" });
    const key = problemKey(agentId, "channel_disconnected", connId);
    const down = { type: "telegram", configured: true, running: true, connected: false, reason: "auth" };
    // A Slack channel OpenClaw lists with no console connection behind it is not ours to report.
    const stray = { type: "slack", configured: true, running: false, connected: false, reason: "other" };
    await ship(agentId, agentKeys, [sample({ channels: [down, stray] })]);
    const rows = (await live(ORG)).filter((p) => p.kind === "channel_disconnected");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.key, key);
    assert.equal(rows[0]!.reason, "auth");
    await db.update(problem).set({ firstSeenAt: new Date(Date.now() - 11 * 60_000) }).where(eq(problem.key, key));
    await ship(agentId, agentKeys, [sample({ channels: [down] })]);
    const shown = (await listProblems(ORG)).find((p) => p.kind === "channel_disconnected");
    assert.equal(shown?.text, "Telegram is not connected: its token was refused.");
    await ship(agentId, agentKeys, [sample({ channels: [{ ...down, reason: null }] })]);
    assert.equal((await byKey(ORG, key))[0]!.state, "resolved");
  });

  await check("the agent's sample: WhatsApp waiting for its QR scan is not a problem; one that connected and dropped is", async () => {
    const connId = cuid();
    await db.insert(channelConnection).values({ id: connId, organizationId: ORG, vmId: agentId, type: "whatsapp", state: "active" });
    const key = problemKey(agentId, "channel_disconnected", connId);
    const waiting = { type: "whatsapp", configured: true, running: true, connected: false, reason: null, seen: false };
    await ship(agentId, agentKeys, [sample({ channels: [waiting] })]);
    assert.equal((await byKey(ORG, key)).length, 0, "never connected: not watched at all");
    await ship(agentId, agentKeys, [sample({ channels: [{ ...waiting, reason: "logged_out", seen: true }] })]);
    assert.equal((await byKey(ORG, key))[0]?.state, "watching");
    await ship(agentId, agentKeys, [sample({ channels: [{ ...waiting, connected: true, seen: true }] })]);
    assert.equal((await byKey(ORG, key)).filter((p) => p.state !== "resolved").length, 0);
    await db.delete(channelConnection).where(eq(channelConnection.id, connId));
  });

  await check("an older agent's sample (no channels, no state) leaves those problems alone", async () => {
    await holdCondition(ORG, { vmId: agentId, kind: "openclaw_down", severity: "err", reason: "failed" }, new Date(Date.now() - 10 * 60_000));
    await ship(agentId, agentKeys, [sample()]);
    assert.ok((await live(ORG)).some((p) => p.kind === "openclaw_down" && p.state !== "resolved"));
    // ...until the samples have not said anything for 15 minutes.
    await sweepOrg(ORG, new Date(Date.now() + 16 * 60_000));
    assert.ok(!(await live(ORG)).some((p) => p.kind === "openclaw_down" && p.state !== "resolved"));
  });

  await check("disk: warning, then worse, then gone", async () => {
    const key = problemKey(agentId, "disk_full", "");
    await ship(agentId, agentKeys, [sample({ disk_pct: 88 })]);
    await db.update(problem).set({ firstSeenAt: new Date(Date.now() - 4 * 60_000) }).where(eq(problem.key, key));
    await ship(agentId, agentKeys, [sample({ disk_pct: 96 })]);
    let row = (await byKey(ORG, key))[0]!;
    assert.equal(row.state, "open");
    assert.equal(row.severity, "err");
    // Between 80% and 85% it stays open (a warning), so a disk near the line does not flap.
    await ship(agentId, agentKeys, [sample({ disk_pct: 82 })]);
    row = (await byKey(ORG, key))[0]!;
    assert.deepEqual([row.state, row.severity], ["open", "warn"]);
    await ship(agentId, agentKeys, [sample({ disk_pct: 40 })]);
    row = (await byKey(ORG, key))[0]!;
    assert.equal(row.state, "resolved");
  });

  await check("the sweep: included AI used up, an MCP server signed out, a scheduled job failing", async () => {
    const cred = cuid();
    await db.insert(llmCredential).values({ id: cred, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", state: "active" } as typeof llmCredential.$inferInsert);
    await db.insert(agentLlmBinding).values({ id: cuid(), organizationId: ORG, vmId: agentId, credentialId: cred, model: "x/y", role: "primary", state: "active" });
    await db.insert(orgAiQuota).values({ organizationId: ORG, state: "exhausted" });
    await db.insert(mcpServer).values({ id: cuid(), organizationId: ORG, name: "linear", url: "https://mcp.linear.app/sse", auth: "oauth", state: "reauth_required" } as typeof mcpServer.$inferInsert);
    const runs = ["failed", "failed", "failed", "succeeded"].map((status, i) => ({
      id: cuid(),
      organizationId: ORG,
      vmId: agentId,
      source: "agent_run",
      status,
      occurredAt: new Date(Date.now() - (i + 1) * 60_000),
      summary: "run",
      detail: { trigger: "cron", sessionKey: "agent:main:cron:daily" },
      dedupeKey: `run:${cuid()}`,
    }));
    await db.insert(agentActivity).values(runs);
    // AgentMail never set up reads `disconnected` on the firewall: that is not a problem.
    await db.insert(agentmailOrg).values({ organizationId: ORG, status: "disconnected" });
    await sweepOrg(ORG);
    const kinds = (await listProblems(ORG)).map((p) => p.kind).sort();
    assert.ok(!kinds.includes("mailbox_disconnected"), "AgentMail never set up is not a broken mailbox");
    for (const k of ["included_used_up", "job_failing", "mcp_signin_needed"]) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
    await db.update(orgAiQuota).set({ state: "active" }).where(eq(orgAiQuota.organizationId, ORG));
    await sweepOrg(ORG);
    assert.ok(!(await listProblems(ORG)).some((p) => p.kind === "included_used_up"));
  });

  await check("the sweep: a firewall silent for five minutes is down, and back up when it reports in", async () => {
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 2 * 60_000) }).where(eq(vm.id, mitmId));
    await sweepOrg(ORG);
    assert.equal((await byKey(ORG, problemKey(null, "firewall_down", "firewall")))[0]!.state, "watching");
    await sweepOrg(ORG, new Date(Date.now() + 6 * 60_000));
    assert.equal((await byKey(ORG, problemKey(null, "firewall_down", "firewall")))[0]!.state, "open");
    await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, mitmId));
    await sweepOrg(ORG);
    assert.equal((await byKey(ORG, problemKey(null, "firewall_down", "firewall")))[0]!.state, "resolved");
  });

  await check("an agent the firewall reaches whose samples stopped arriving cannot reach the internet (T-famfix)", async () => {
    const offline = problemKey(agentId, "agent_offline", "");
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    await db.update(vm).set({ updatedAt: hourAgo }).where(eq(vm.id, agentId));
    // A sample is recorded by when it arrived, and does not make the agent's row look changed.
    await ship(agentId, agentKeys, [sample({ ts: Date.now() - 20 * 60_000 })]);
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, agentId), columns: { samplesSeenAt: true, updatedAt: true } }))!;
    assert.ok(row.samplesSeenAt && Date.now() - row.samplesSeenAt.getTime() < 60_000, "by our clock, not the sample's (20 minutes slow)");
    assert.equal(row.updatedAt.getTime(), hourAgo.getTime());
    const reach = (at: Date) => ({ at: at.toISOString(), agents: { [agentId]: { ok: true, at: at.toISOString(), lastOkAt: at.toISOString(), error: null } } });
    await db.update(vm).set({ lastSeenAt: new Date(), agentsReach: reach(new Date()) }).where(eq(vm.id, mitmId));
    await sweepOrg(ORG);
    assert.equal((await byKey(ORG, offline)).length, 0, "a sample a minute ago is normal");
    // Nothing for six minutes while the firewall reaches it: watched, then open after ten.
    await db.update(vm).set({ samplesSeenAt: new Date(Date.now() - 6 * 60_000), updatedAt: hourAgo }).where(eq(vm.id, agentId));
    await sweepOrg(ORG);
    assert.equal((await byKey(ORG, offline))[0]!.state, "watching");
    const later = new Date(Date.now() + 11 * 60_000);
    await db.update(vm).set({ lastSeenAt: later, agentsReach: reach(later) }).where(eq(vm.id, mitmId));
    await sweepOrg(ORG, later);
    assert.equal((await byKey(ORG, offline))[0]!.state, "open");
    assert.match((await listProblems(ORG)).find((p) => p.kind === "agent_offline")!.text, /can’t reach the internet/);
    // Its samples come back: closed.
    await db.update(vm).set({ samplesSeenAt: later, updatedAt: hourAgo }).where(eq(vm.id, agentId));
    await sweepOrg(ORG, later);
    assert.equal((await byKey(ORG, offline))[0]!.state, "resolved");
    await db.update(vm).set({ lastSeenAt: new Date(), agentsReach: null }).where(eq(vm.id, mitmId));
  });

  await check("a new key or model closes the agent's model problems", async () => {
    const key = problemKey(agentId, "model_no_credit", "api.openai.com");
    await ship(mitmId, mitmKeys, [1, 2].map(() => egress({ status: 429, model_error: "credit" })));
    assert.equal((await byKey(ORG, key))[0]?.state, "open");
    await clearModelProblems(ORG, agentId);
    assert.equal((await byKey(ORG, key))[0]?.state, "resolved");
  });

  await check("one agent's list has its own problems and the organization's", async () => {
    const mine = await listProblems(ORG, { vmId: agentId });
    assert.ok(mine.some((p) => p.vmId === agentId));
    assert.ok(mine.some((p) => p.vmId === null));
  });

  await check("email: owners and admins once; not again within a day; again when something new comes", async () => {
    const [owner] = await db.select({ id: user.id }).from(user).limit(1);
    await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: owner!.id, role: "owner" });
    const now = new Date();
    // Everything open has been open long enough.
    await db.update(problem).set({ openedAt: new Date(now.getTime() - EMAIL_HOLD_MS - 1000) }).where(and(eq(problem.organizationId, ORG), eq(problem.state, "open")));
    assert.equal(await emailOrgProblems(ORG, now), true);
    const emailed = (await live(ORG)).filter((p) => p.state === "open");
    assert.ok(emailed.every((p) => p.emailedAt && p.emailedSeverity === p.severity));
    assert.equal(await emailOrgProblems(ORG, new Date(now.getTime() + 60_000)), false, "not twice in a day");
    // A day later with nothing new: no email.
    assert.equal(await emailOrgProblems(ORG, new Date(now.getTime() + EMAIL_EVERY_MS + 60_000)), false, "nothing new");
    await holdCondition(ORG, { vmId: null, kind: "mailbox_disconnected", severity: "err" }, new Date(now.getTime() - EMAIL_HOLD_MS - 1000));
    assert.equal(await emailOrgProblems(ORG, new Date(now.getTime() + 60 * 60_000)), false, "a day has not passed");
    assert.equal(await emailOrgProblems(ORG, new Date(now.getTime() + EMAIL_EVERY_MS + 60_000)), true, "new, and a day later");
  });

  await check("email: a problem that closed and came back within the week is not emailed again", async () => {
    const at = Date.now() + 4 * EMAIL_EVERY_MS;
    const k = { vmId: agentId, kind: "job_failing" as const, target: "agent:main:cron:flappy", severity: "warn" as const };
    await holdCondition(ORG, k, new Date(at - EMAIL_HOLD_MS - 1000));
    assert.equal(await emailOrgProblems(ORG, new Date(at)), true);
    await clearProblems(ORG, [problemKey(agentId, "job_failing", k.target)], new Date(at + 1000));
    await holdCondition(ORG, k, new Date(at + 2000));
    await db.update(problem).set({ openedAt: new Date(at - EMAIL_HOLD_MS) }).where(and(eq(problem.key, problemKey(agentId, "job_failing", k.target)), eq(problem.state, "open")));
    assert.equal(await emailOrgProblems(ORG, new Date(at + EMAIL_EVERY_MS + 60_000)), false, "the same job, back the next day");
  });

  await check("email: if sending blows up after the day was claimed, the day is given back", async () => {
    await holdCondition(ORG, { vmId: null, kind: "google_signin_failed", target: "g-throw", severity: "err" }, new Date(Date.now() - EMAIL_HOLD_MS - 1000));
    const at = new Date(Date.now() + 6 * EMAIL_EVERY_MS);
    const before = (await db.query.orgProblemSettings.findFirst({ where: eq(orgProblemSettings.organizationId, ORG) }))!.lastEmailAt;
    const boom = (() => {
      throw new Error("render failed");
    }) as never;
    await assert.rejects(emailOrgProblems(ORG, at, boom));
    const after = (await db.query.orgProblemSettings.findFirst({ where: eq(orgProblemSettings.organizationId, ORG) }))!.lastEmailAt;
    assert.equal(after?.getTime(), before?.getTime());
    assert.equal(await emailOrgProblems(ORG, at), true, "the next run sends it");
  });

  await check("email: two runs at the same moment send one", async () => {
    await holdCondition(ORG, { vmId: null, kind: "google_signin_failed", target: "g1", severity: "err" }, new Date(Date.now() - EMAIL_HOLD_MS - 1000));
    const later = new Date(Date.now() + 8 * EMAIL_EVERY_MS);
    const results = await Promise.all([emailOrgProblems(ORG, later), emailOrgProblems(ORG, later)]);
    assert.deepEqual(results.sort(), [false, true]);
  });

  await check("email: names the organization, the provider and the agents a sign-in is used by; links open that organization", async () => {
    const cred = cuid();
    await db.insert(llmCredential).values({ id: cred, organizationId: ORG, provider: "openai", kind: "oauth", label: "accounts@example.com", state: "failed" } as typeof llmCredential.$inferInsert);
    await db.insert(agentLlmBinding).values({ id: cuid(), organizationId: ORG, vmId: agentId, credentialId: cred, model: "openai/gpt-5", role: "secondary", state: "active" });
    await holdCondition(
      ORG,
      { vmId: null, kind: "model_signin_failed", target: cred, severity: "err", detail: { name: "accounts@example.com", provider: "openai", credKind: "oauth" } },
      new Date(Date.now() - EMAIL_HOLD_MS - 1000),
    );
    const sent: { subject: string; html: string }[] = [];
    const capture = (async (_to: string, subject: string, template: React.ReactElement) => {
      sent.push({ subject, html: await render(template) });
    }) as never;
    assert.equal(await emailOrgProblems(ORG, new Date(Date.now() + 9 * EMAIL_EVERY_MS), capture), true);
    const orgName = (await db.query.organization.findFirst({ where: eq(organization.id, ORG), columns: { name: true } }))!.name;
    const agentName = `pb-agent-${agentId.slice(0, 6)}`;
    assert.equal(sent[0]!.subject, `${orgName}: the ChatGPT sign-in accounts@example.com stopped working`);
    assert.ok(sent[0]!.html.includes(orgName));
    assert.ok(sent[0]!.html.includes(`Used by ${agentName}.`), "names the agent the sign-in is used by");
    assert.ok(sent[0]!.html.includes(`/org/${ORG}?to=${encodeURIComponent("/settings/ai-models")}`), "the fix opens in this organization");
  });

  await check("email: turned off, nothing goes", async () => {
    await db.update(orgProblemSettings).set({ emails: false }).where(eq(orgProblemSettings.organizationId, ORG));
    await holdCondition(ORG, { vmId: null, kind: "google_signin_failed", target: "g2", severity: "err" }, new Date(Date.now() - EMAIL_HOLD_MS - 1000));
    assert.equal(await emailOrgProblems(ORG, new Date(Date.now() + 10 * EMAIL_EVERY_MS)), false);
  });

  await check("resolved rows go after 30 days", async () => {
    await db.update(problem).set({ resolvedAt: new Date(Date.now() - 31 * 86_400_000) }).where(and(eq(problem.organizationId, ORG), eq(problem.state, "resolved")));
    assert.ok((await pruneResolvedProblems()) > 0);
    assert.ok(!(await live(ORG)).some((p) => p.state === "resolved"));
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 problems tests passed");
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
