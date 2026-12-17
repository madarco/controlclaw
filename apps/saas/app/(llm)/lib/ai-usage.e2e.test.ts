/**
 * DB-backed test for AI usage: the `llm_usage` and `llm_run_usage` sinks (a total replaces the row,
 * who paid is resolved from the organization's credentials) and what the page reads (members get
 * no dollars, the firewall is one entity, runs are titled from the activity log).
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(llm)/lib/ai-usage.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { llmRunUsage, llmUsageHourly } from "@/lib/db/schema/ai-usage";
import { agentActivity } from "@/lib/db/schema/activity";
import { vm } from "@/lib/db/schema/vm";
import { llmRunUsageSink, llmUsageRecordSchema, llmUsageSink, llmRunUsageRecordSchema } from "./llm-usage.sink";
import { keptMonthStart, readAiUsage } from "./ai-usage.server";
import { allEntities, calc } from "./usage-calc";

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

async function main() {
  const ORG = await createThrowawayOrg("ai-usage");
  const agent = cuid();
  const fw = cuid();
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } as const;
  await db.insert(vm).values([
    { id: agent, organizationId: ORG, name: `usage-${agent.slice(0, 6)}`, role: "openclaw", ...box },
    { id: fw, organizationId: ORG, name: `fw-${fw.slice(0, 6)}`, role: "mitm", ...box },
  ]);
  await db.insert(llmCredential).values([
    { id: cuid(), organizationId: ORG, provider: "anthropic", kind: "token", state: "active", hint: "Ab12" },
    { id: cuid(), organizationId: ORG, provider: "openai", kind: "api_key", state: "active", hint: "Zz99" },
  ]);
  const now = Date.now();
  const hour = Math.floor(now / 3_600_000) * 3_600_000;
  const rec = (over: Record<string, unknown>) => llmUsageRecordSchema.parse({ source: "llm_usage", hour, provider: "controlclaw", api: "openai-completions", model: "moonshotai/kimi-k2.6", activity: "chat", calls: 2, input: 1000, output: 100, cache_read: 5000, ...over });
  const agentCtx = { organizationId: ORG, vmId: agent, role: "openclaw" as const, now };

  console.log("AI usage (control plane)");

  await check("a total replaces the hour's row: a batch sent again counts once", async () => {
    await llmUsageSink.write([rec({})], agentCtx);
    await llmUsageSink.write([rec({})], agentCtx);
    await llmUsageSink.write([rec({ calls: 3, input: 1500 })], agentCtx);
    const rows = await db.select().from(llmUsageHourly).where(and(eq(llmUsageHourly.organizationId, ORG), eq(llmUsageHourly.vmId, agent)));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].calls, 3);
    assert.equal(rows[0].inputTokens, 1500);
    assert.equal(rows[0].billing, "included");
  });

  await check("who paid comes from the provider and the credential's kind", async () => {
    await llmUsageSink.write(
      [rec({ provider: "anthropic", api: "anthropic-messages", model: "claude-sonnet-5" }), rec({ provider: "openai", api: "openai-codex-responses", model: "gpt-5.5" }), rec({ provider: "openai", api: "openai-responses", model: "gpt-5.4-mini" })],
      agentCtx,
    );
    const rows = await db.select().from(llmUsageHourly).where(eq(llmUsageHourly.organizationId, ORG));
    const by = (m: string) => rows.find((r) => r.model === m)!;
    assert.equal(by("claude-sonnet-5").billing, "subscription", "an Anthropic token is a Claude subscription");
    assert.equal(by("gpt-5.5").credentialProvider, "openai_codex", "a transport that names Codex decides");
    assert.equal(by("gpt-5.5").billing, "subscription");
    assert.equal(by("gpt-5.4-mini").billing, "key");
  });

  await check("a firewall's counts are the firewall's, never an agent's", async () => {
    await llmUsageSink.write([rec({ provider: "controlclaw_included", api: "", model: "typesafe-ai/jev", activity: "requests", calls: 40, cache_read: 0 })], { organizationId: ORG, vmId: fw, role: "mitm", now });
    const data = await readAiUsage(ORG, "owner");
    const fwCells = data.cells.filter((c) => c.e === "fw");
    assert.equal(fwCells.length, 1);
    assert.equal(fwCells[0].a, "requests");
    assert.ok(data.entities.some((e) => e.id === "fw" && e.src === "fw"));
  });

  await check("owners see dollars and key hints; members see tokens only", async () => {
    const owner = await readAiUsage(ORG, "owner");
    const member = await readAiUsage(ORG, "member");
    assert.ok(owner.cells.some((c) => c.api !== null && c.api > 0));
    assert.ok(member.cells.every((c) => c.api === null));
    assert.equal(owner.keys.find((k) => k.id === "openai")?.mask, "…Zz99");
    assert.equal(member.keys.find((k) => k.id === "openai")?.mask, null);
    assert.equal(member.canBuy, false);
    const c = calc(owner, allEntities(owner), new Set([agent]), true);
    assert.ok(c.tot.all.tok > c.tot.agents.tok, "the firewall adds to the total when included");
    assert.equal(c.byKey.find((k) => k.key.id === "anthropic")?.key.kind, "sub");
  });

  await check("an agent's page ranks its runs, titled from the activity log", async () => {
    const run = (id: string, input: number) => llmRunUsageRecordSchema.parse({ source: "llm_run_usage", run_id: id, provider: "controlclaw", model: "moonshotai/kimi-k2.6", activity: "chat", at: now, calls: 1, input, output: 10 });
    await llmRunUsageSink.write([run("run-a", 100), run("run-b", 9000)], agentCtx);
    await llmRunUsageSink.write([run("run-a", 200)], agentCtx);
    await db.insert(agentActivity).values({ id: cuid(), organizationId: ORG, vmId: agent, source: "agent_run", status: "succeeded", occurredAt: new Date(now), summary: "run", detail: { runId: "run-b", title: "Weekly report" }, dedupeKey: `run:${cuid()}` });
    const owner = await readAiUsage(ORG, "owner", { agentId: agent });
    assert.deepEqual(owner.runs?.map((r) => r.runId), ["run-b", "run-a"]);
    assert.equal(owner.runs?.[0].title, "Weekly report");
    assert.equal(owner.runs?.[1].tokens, 210, "a run's total replaced, not added");
    assert.equal(owner.runsByActivity?.chat, 2);
    const member = await readAiUsage(ORG, "member", { agentId: agent });
    assert.equal(member.runs?.[0].title, null, "run titles are owners' and admins'");
    assert.ok(owner.cells.every((c) => c.e === agent), "only that agent's cells");
  });

  // A customer's agent on prod (2026-11-16): ChatGPT is the agent's primary, no OpenAI key, and OpenClaw
  // 2026.11.3 records every call as provider openai, api openai-responses.
  const SUB = await createThrowawayOrg("ai-usage-chatgpt");
  const subAgent = cuid();
  const keyAgent = cuid();
  await db.insert(vm).values([
    { id: subAgent, organizationId: SUB, name: `sub-${subAgent.slice(0, 6)}`, role: "openclaw", ...box },
    { id: keyAgent, organizationId: SUB, name: `key-${keyAgent.slice(0, 6)}`, role: "openclaw", ...box },
  ]);
  const codexCred = cuid();
  await db.insert(llmCredential).values({ id: codexCred, organizationId: SUB, provider: "openai_codex", kind: "oauth", state: "active", hint: "owner@example.com" });
  await db.insert(agentLlmBinding).values({ id: cuid(), organizationId: SUB, vmId: subAgent, credentialId: codexCred, model: "openai/gpt-6-sol", role: "primary", state: "active" });
  const subCtx = { organizationId: SUB, vmId: subAgent, role: "openclaw" as const, now };
  const prodRec = (model: string, activity: string) => rec({ provider: "openai", api: "openai-responses", model, activity });

  await check("a ChatGPT-signed-in agent's calls are the subscription, as OpenClaw 2026.11.3 records them", async () => {
    await llmUsageSink.write([prodRec("gpt-6-sol", "scheduled"), prodRec("gpt-6-sol", "chat"), prodRec("gpt-6-astra", "chat")], subCtx);
    await llmRunUsageSink.write([llmRunUsageRecordSchema.parse({ source: "llm_run_usage", run_id: "r1", provider: "openai", model: "gpt-6-sol", activity: "chat", at: now, calls: 1, input: 10, output: 1 })], subCtx);
    const rows = await db.select().from(llmUsageHourly).where(eq(llmUsageHourly.organizationId, SUB));
    assert.equal(rows.length, 3);
    for (const r of rows) assert.deepEqual([r.credentialProvider, r.billing], ["openai_codex", "subscription"], r.model);
    const [run] = await db.select().from(llmRunUsage).where(eq(llmRunUsage.organizationId, SUB));
    assert.deepEqual([run.credentialProvider, run.billing], ["openai_codex", "subscription"], "a run row, which has no api");
    const data = await readAiUsage(SUB, "owner");
    const c = calc(data, allEntities(data), new Set([subAgent]), false);
    assert.equal(c.tot.all.billed, 0, "nothing billed: a customer's $8.66 was this");
    assert.deepEqual(c.byKey.map((k) => [k.key.name, k.key.kind]), [["ChatGPT subscription", "sub"]]);
  });

  await check("with an OpenAI key and ChatGPT, each agent goes by the one it is bound to", async () => {
    const keyCred = cuid();
    await db.insert(llmCredential).values({ id: keyCred, organizationId: SUB, provider: "openai", kind: "api_key", state: "active", hint: "Kk11" });
    await db.insert(agentLlmBinding).values({ id: cuid(), organizationId: SUB, vmId: keyAgent, credentialId: keyCred, model: "openai/gpt-6-sol", role: "primary", state: "active" });
    await llmUsageSink.write([prodRec("gpt-6.1-sol", "chat")], { ...subCtx, vmId: keyAgent });
    await llmUsageSink.write([prodRec("gpt-6.1-sol", "chat")], subCtx);
    const rows = await db.select().from(llmUsageHourly).where(and(eq(llmUsageHourly.organizationId, SUB), eq(llmUsageHourly.model, "gpt-6.1-sol")));
    const of = (v: string) => rows.find((r) => r.vmId === v)!;
    assert.equal(of(keyAgent).billing, "key");
    assert.equal(of(subAgent).billing, "subscription");
  });

  await check("an earlier month: its rows only, complete, and what is no longer kept", async () => {
    const at = new Date();
    const monthsAgo = (n: number) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - n, 10, 12));
    const row = (hour: Date, inputTokens: number) => ({
      organizationId: SUB, vmId: subAgent, source: "agent", hour, provider: "openai", api: "openai-responses", model: "gpt-6-sol", activity: "chat", billing: "subscription" as const, credentialProvider: "openai_codex", calls: 1, inputTokens,
    });
    await db.insert(llmUsageHourly).values([row(monthsAgo(3), 7000), row(monthsAgo(3), 0), row(monthsAgo(1), 5000)].map((r, i) => ({ ...r, activity: i === 1 ? "email" : r.activity })));
    const key = (d: Date) => d.toISOString().slice(0, 7);
    const old = await readAiUsage(SUB, "owner", { month: key(monthsAgo(3)) });
    assert.equal(old.month.key, key(monthsAgo(3)));
    assert.equal(old.month.current, false);
    assert.equal(old.month.runsKept, "none", "runs are kept 35 days");
    assert.equal(old.day, old.monthDays, "an earlier month is over");
    assert.equal(old.included.forecast, null);
    assert.equal(old.cells.reduce((t, c) => t + c.inp, 0), 7000, "that month's rows only");
    assert.deepEqual(old.month.options, [0, 1, 2, 3].map((n) => key(monthsAgo(n))), "this month back to the oldest with usage");
    const agentOld = await readAiUsage(SUB, "owner", { agentId: subAgent, month: key(monthsAgo(3)) });
    assert.equal(agentOld.runs, null);
    const later = await readAiUsage(SUB, "owner", { month: key(new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 2, 1))) });
    assert.equal(later.month.current, true, "a month to come reads as this month");
    const tooOld = await readAiUsage(SUB, "owner", { month: key(monthsAgo(14)) });
    assert.equal(tooOld.month.current, true, "older than the 13 months kept reads as this month");
    assert.equal(keptMonthStart(key(monthsAgo(14)), at), null, "the tools refuse it instead");
    assert.equal(keptMonthStart(key(monthsAgo(12)), at)?.toISOString().slice(0, 7), key(monthsAgo(12)), "12 months back is kept");
  });

  await deleteThrowawayOrg(SUB);
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
