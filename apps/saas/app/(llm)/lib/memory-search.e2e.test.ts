/**
 * DB-backed test for the hourly memory-search sweep (T-94): every agent of an organisation whose
 * included AI tokens can pay gets the embeddings block, whatever model it answers with, and the
 * push that carries it names the included key rather than the agent's own credential.
 *
 * The agent boxes are faked at `globalThis.fetch`; nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(llm)/lib/memory-search.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentLlmBinding, llmCredential, orgAiQuota, type OrgAiQuotaState } from "@/lib/db/schema/llm";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { agentHostname, LEGACY_DOMAIN_SUFFIX } from "@/app/(agents)/lib/agent-domain";
import { INCLUDED_BASE_URL, INCLUDED_EMBEDDING_MODEL, INCLUDED_EMBEDDING_MODEL_IDS, INCLUDED_MODELS, includedProviderBlock } from "./included-ai";
import { pushAgentMemory } from "./llm.server";
import { runReconcileAgentMemory, wantedMemoryFor } from "./memory-search.server";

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

const CHATGPT_MODEL = "openai/gpt-5.6-codex@openai:controlclaw-chatgpt";
const KEYWORD_ONLY = { provider: null, model: null, dreaming: true, indexError: null };
/** What a box reports once the included embeddings block has landed on it. */
const SEMANTIC = { provider: "openai-compatible", model: INCLUDED_EMBEDDING_MODEL.id, dreaming: true, indexError: null };

let PAYS = "";
let BROKE = "";
const payingMitm = cuid();
const brokeMitm = cuid();
/** Answers on a ChatGPT subscription — the prod case (a customer's agent). */
const chatgptAgent = cuid();
/** No model at all: it still writes memory files, so it still gets recall. */
const modellessAgent = cuid();
/** Its own OpenAI key: OpenClaw already searches by meaning, and we must not touch it. */
const openaiAgent = cuid();
/** In an organisation whose included tokens cannot pay. */
const brokeAgent = cuid();

// ---- fake agent boxes ----
/** What each box says `/llm/status` is, by hostname. */
const boxes = new Map<string, { model: { primary: string | null; fallbacks: string[] }; providers: string[]; memory: unknown; blocks?: unknown }>();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const box = boxes.get(url.hostname);
  if (!box) return realFetch(input as string, init);
  if (url.pathname.endsWith("/llm/status")) return new Response(JSON.stringify(box), { status: 200, headers: { "content-type": "application/json" } });
  return new Response("{}", { status: 404 });
}) as typeof globalThis.fetch;

/** The `llm.push` commands queued for an organisation, newest first. */
async function pushes(organizationId: string) {
  const rows = await db.query.firewallCommand.findMany({
    where: and(eq(firewallCommand.organizationId, organizationId), eq(firewallCommand.action, "llm.push")),
    orderBy: [desc(firewallCommand.createdAt)],
  });
  return rows.map((r) => r.payload as { vmId: string; providerBlocks?: Array<{ credentialId: string; providerBlock: ReturnType<typeof includedProviderBlock> }>; refresh?: { credentialId: string; memory: unknown }; embeddings: { credentialId: string; memory: { provider: string; model: string; baseUrl: string; dreaming: boolean }; allowedModels: string[] } | null });
}

const pushFor = async (organizationId: string, vmId: string) => (await pushes(organizationId)).find((p) => p.vmId === vmId);
const clearPushes = () => db.delete(firewallCommand).where(and(eq(firewallCommand.action, "llm.push"), inArray(firewallCommand.organizationId, [PAYS, BROKE])));

async function setQuotaState(organizationId: string, state: OrgAiQuotaState) {
  await db.update(orgAiQuota).set({ state }).where(eq(orgAiQuota.organizationId, organizationId));
}

async function main() {
  PAYS = await createThrowawayOrg("memory-pays");
  BROKE = await createThrowawayOrg("memory-broke");
  const box = { provider: "hetzner", secured: true, ramGb: 8, zone: "eu", serverType: "cx33" } satisfies Partial<typeof vm.$inferInsert>;
  const agent = (id: string, organizationId: string, name: string) => {
    const keys = generateEd25519Keypair();
    boxes.set(agentHostname({ name, domainSuffix: LEGACY_DOMAIN_SUFFIX }), { model: { primary: null, fallbacks: [] }, providers: [], memory: KEYWORD_ONLY });
    return { id, organizationId, name, status: "running" as const, role: "openclaw" as const, vmPublicKey: keys.publicKey, saasPrivateKey: keys.privateKey, ...box };
  };
  await db.insert(vm).values([
    { id: payingMitm, organizationId: PAYS, name: `mitm-pays-${payingMitm.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), ...box },
    { id: brokeMitm, organizationId: BROKE, name: `mitm-broke-${brokeMitm.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), ...box },
    agent(chatgptAgent, PAYS, `ops-test-${chatgptAgent.slice(0, 6)}`),
    agent(modellessAgent, PAYS, `quiet-${modellessAgent.slice(0, 6)}`),
    agent(openaiAgent, PAYS, `own-key-${openaiAgent.slice(0, 6)}`),
    agent(brokeAgent, BROKE, `broke-${brokeAgent.slice(0, 6)}`),
  ]);

  // The organisation that can pay: an included key the firewall holds, plus two credentials of its
  // own. Nothing is bound to the included key — it is here for embeddings only, which is what an
  // organisation with a provider of its own gets.
  const includedCred = cuid();
  const chatgptCred = cuid();
  const openaiCred = cuid();
  const brokeIncludedCred = cuid();
  const brokeChatgptCred = cuid();
  await db.insert(llmCredential).values([
    { id: includedCred, organizationId: PAYS, provider: "controlclaw_included", kind: "api_key", hint: "Included", placeholder: "vck-cc-included-e2e", state: "active" },
    { id: chatgptCred, organizationId: PAYS, provider: "openai_codex", kind: "token", hint: "chatgpt", placeholder: "eyJ-cc-codex-e2e", state: "active", isDefault: true },
    { id: openaiCred, organizationId: PAYS, provider: "openai", kind: "api_key", hint: "…a1b2", placeholder: "sk-cc-openai-e2e", state: "active" },
    { id: brokeIncludedCred, organizationId: BROKE, provider: "controlclaw_included", kind: "api_key", hint: "Included", placeholder: "vck-cc-included-broke", state: "active" },
    { id: brokeChatgptCred, organizationId: BROKE, provider: "openai_codex", kind: "token", hint: "chatgpt", placeholder: "eyJ-cc-codex-broke", state: "active", isDefault: true },
  ]);
  await db.insert(orgAiQuota).values([
    { organizationId: PAYS, credentialId: includedCred, gatewayKeyId: "key_pays", limitUsd: 5, spentUsd: 0.1, state: "active", periodStart: new Date() },
    // Used up: the allowance is spent, so embeddings stop and keyword search carries on.
    { organizationId: BROKE, credentialId: brokeIncludedCred, gatewayKeyId: "key_broke", limitUsd: 5, spentUsd: 5, state: "exhausted", periodStart: new Date() },
  ]);
  await db.insert(agentLlmBinding).values([
    { id: cuid(), organizationId: PAYS, vmId: chatgptAgent, credentialId: chatgptCred, model: CHATGPT_MODEL, role: "primary", state: "active" },
    { id: cuid(), organizationId: PAYS, vmId: openaiAgent, credentialId: openaiCred, model: "openai/gpt-5.6-sol@openai:controlclaw", role: "primary", state: "active" },
    { id: cuid(), organizationId: BROKE, vmId: brokeAgent, credentialId: brokeChatgptCred, model: CHATGPT_MODEL, role: "primary", state: "active" },
  ]);
  for (const [id, model] of [
    [chatgptAgent, CHATGPT_MODEL],
    [openaiAgent, "openai/gpt-5.6-sol@openai:controlclaw"],
  ] as const) {
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { name: true, domainSuffix: true } }))!;
    boxes.get(agentHostname(row))!.model = { primary: model, fallbacks: [] };
  }

  console.log("memory search sweep (T-94)");

  await check("the descriptor no longer depends on the credential the agent answers with", async () => {
    const chatgpt = await wantedMemoryFor({ id: chatgptAgent, organizationId: PAYS });
    assert.ok(chatgpt, "a ChatGPT subscription used to get keyword search only");
    assert.deepEqual(chatgpt, { provider: "openai-compatible", model: INCLUDED_EMBEDDING_MODEL.id, baseUrl: INCLUDED_BASE_URL, dreaming: true });

    // No model at all is not a reason to lose recall.
    assert.ok(await wantedMemoryFor({ id: modellessAgent, organizationId: PAYS }));
    // Its own OpenAI key already searches by meaning; writing ours would force a reindex for nothing.
    assert.equal(await wantedMemoryFor({ id: openaiAgent, organizationId: PAYS }), null);
    // An allowance that is used up stops search by meaning, and nothing else.
    assert.equal(await wantedMemoryFor({ id: brokeAgent, organizationId: BROKE }), null);
  });

  await check("the sweep pushes the block to the boxes that now qualify", async () => {
    await clearPushes();
    // The sweep is fleet-wide and this database holds other organisations, so nothing here asserts
    // a total: what matters is which of these six agents it decided to push at.
    const r = await runReconcileAgentMemory();
    assert.ok(r.read >= 4, "these agents were all inside the window");

    const chatgpt = await pushFor(PAYS, chatgptAgent);
    assert.ok(chatgpt, "the ChatGPT agent is pushed to");
    // The included key, not the subscription: an OAuth subscription token on an embeddings
    // endpoint is refused with `invalid_issuer`, which is the prod bug this fixes.
    assert.equal(chatgpt.embeddings?.credentialId, includedCred);
    assert.equal(chatgpt.embeddings?.memory.model, INCLUDED_EMBEDDING_MODEL.id);
    assert.equal(chatgpt.embeddings?.memory.baseUrl, INCLUDED_BASE_URL);
    // The sweep runs on the model the agent answers with, which is its own bill, so OpenClaw's
    // default stands rather than the `false` an agent answering on these tokens gets.
    assert.equal(chatgpt.embeddings?.memory.dreaming, true);
    // Both spellings, or the proxy answers the embedding request itself and recall goes to zero.
    assert.deepEqual(chatgpt.embeddings?.allowedModels, [...INCLUDED_EMBEDDING_MODEL_IDS]);
    // And the embedding model ONLY. This key's placeholder sits in the box's own config, which the
    // organisation's people can read, so it must not also buy the chat models they never had.
    for (const m of INCLUDED_MODELS) assert.ok(!chatgpt.embeddings!.allowedModels.includes(m.id), `${m.id} must not be reachable with the embeddings placeholder`);
    // The chat side is untouched: the subscription keeps the slot, and it pays for no embeddings.
    assert.equal(chatgpt.refresh?.credentialId, chatgptCred);
    assert.equal(chatgpt.refresh?.memory, null);

    // An agent with no model is pushed to as well, and the push says nothing about a model.
    const quiet = await pushFor(PAYS, modellessAgent);
    assert.ok(quiet, "an agent with no model still gets recall");
    assert.equal(quiet.embeddings?.credentialId, includedCred);
    assert.equal(quiet.refresh, undefined);

    // Left alone: its own OpenAI key, and an organisation whose allowance is spent.
    assert.equal(await pushFor(PAYS, openaiAgent), undefined);
    assert.equal(await pushFor(BROKE, brokeAgent), undefined);
  });

  await check("a box that already has the block is not pushed at again", async () => {
    for (const id of [chatgptAgent, modellessAgent]) {
      const row = (await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { name: true, domainSuffix: true } }))!;
      boxes.get(agentHostname(row))!.memory = SEMANTIC;
    }
    await clearPushes();
    await runReconcileAgentMemory();
    assert.equal((await pushes(PAYS)).length, 0, "an hourly push that changes nothing would run for the life of the box");
  });

  await check("a failed index rebuild is chased again", async () => {
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, chatgptAgent), columns: { name: true, domainSuffix: true } }))!;
    boxes.get(agentHostname(row))!.memory = { ...SEMANTIC, indexError: "sqlite-vec is not loaded" };
    await clearPushes();
    await runReconcileAgentMemory();
    assert.ok(await pushFor(PAYS, chatgptAgent), "paused vectors are not recall");
    boxes.get(agentHostname(row))!.memory = SEMANTIC;
  });

  await check("an allowance that runs out takes the block back off, and the agent keeps answering", async () => {
    await clearPushes();
    // The sweep deliberately will not chase this: "nothing pays and the box has something set" is
    // also what somebody's own hand-written memory.search looks like. It rides on the change.
    await setQuotaState(PAYS, "exhausted");
    await runReconcileAgentMemory();
    assert.equal((await pushes(PAYS)).length, 0, "the sweep leaves a box that may be hand-set alone");

    await pushAgentMemory(PAYS);
    const chatgpt = await pushFor(PAYS, chatgptAgent);
    assert.ok(chatgpt, "the box is told to stop sending a placeholder it cannot spend");
    assert.equal(chatgpt.embeddings, null, "null, not absent: absent would leave the block in place");
    // The model it answers with is not ours and does not move.
    assert.equal(chatgpt.refresh?.credentialId, chatgptCred);
    const binding = await db.query.agentLlmBinding.findFirst({ where: and(eq(agentLlmBinding.vmId, chatgptAgent), eq(agentLlmBinding.credentialId, chatgptCred)) });
    assert.equal(binding?.state, "active");
    // The ref may lose its profile pin when the rows settle against the box, which is the normal
    // `syncAgentLlmFromBox` behaviour; what matters is that it is still the same model.
    assert.match(String(binding?.model), /^openai\/gpt-5\.6-codex/);
    // An agent with no model of its own is told too, or it would keep sending a placeholder that
    // the gateway now refuses — and OpenClaw reports no recall at all rather than keyword recall.
    const quiet = await pushFor(PAYS, modellessAgent);
    assert.ok(quiet, "an agent with no model still has to be told");
    assert.equal(quiet.embeddings, null);

    // And the reset on the 1st puts it back, without waiting for the sweep.
    await setQuotaState(PAYS, "active");
    await clearPushes();
    await pushAgentMemory(PAYS);
    assert.equal((await pushFor(PAYS, chatgptAgent))?.embeddings?.credentialId, includedCred);
  });

  await check("a box on an agent build from before memory search is left alone", async () => {
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, chatgptAgent), columns: { name: true, domainSuffix: true } }))!;
    boxes.get(agentHostname(row))!.memory = undefined;
    await clearPushes();
    await runReconcileAgentMemory();
    // It cannot be told apart from a box that simply has none, and pushing at it would repeat
    // every hour for the life of the box.
    assert.equal(await pushFor(PAYS, chatgptAgent), undefined);
    boxes.get(agentHostname(row))!.memory = KEYWORD_ONLY;
  });

  await check("a box that cannot be reached is not chased", async () => {
    // Every other box is settled, so the unreachable one is the only thing the sweep could push at.
    for (const id of [chatgptAgent, modellessAgent]) {
      const r = (await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { name: true, domainSuffix: true } }))!;
      boxes.get(agentHostname(r))!.memory = SEMANTIC;
    }
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, modellessAgent), columns: { name: true, domainSuffix: true } }))!;
    const host = agentHostname(row);
    const saved = boxes.get(host)!;
    boxes.delete(host); // falls through to the real fetch, which cannot resolve it
    await clearPushes();
    await runReconcileAgentMemory();
    assert.equal((await pushes(PAYS)).length, 0, "a box that is down settles by itself, it is not chased");
    boxes.set(host, saved);
  });

  await check("an agent on the included tokens whose block has no caching switches is pushed the current block, once its firewall can forward it", async () => {
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, modellessAgent), columns: { name: true, domainSuffix: true } }))!;
    const host = agentHostname(row);
    const ref = `controlclaw/${INCLUDED_MODELS[0].id}@controlclaw:included`;
    const bindingId = cuid();
    await db.insert(agentLlmBinding).values({ id: bindingId, organizationId: PAYS, vmId: modellessAgent, credentialId: includedCred, model: ref, role: "primary", state: "active" });
    const wanted = includedProviderBlock();
    const old = [{ provider: "controlclaw", models: wanted.models.map((m) => ({ id: m.id, compat: null })) }];
    Object.assign(boxes.get(host)!, { model: { primary: ref, fallbacks: [] }, memory: SEMANTIC, blocks: old });
    try {
      await clearPushes();
      await runReconcileAgentMemory();
      // The firewall would push the block it already holds, and the box would be behind again next hour.
      assert.equal(await pushFor(PAYS, modellessAgent), undefined, "a firewall without llm_blocks is not asked");

      await db.update(vm).set({ software: { agent: null, release: null, openclaw: null, features: ["llm_blocks"] } }).where(eq(vm.id, payingMitm));
      await clearPushes();
      await runReconcileAgentMemory();
      const push = await pushFor(PAYS, modellessAgent);
      assert.ok(push, "the box is behind and its firewall can settle it");
      assert.deepEqual(push.providerBlocks, [{ credentialId: includedCred, providerBlock: wanted }]);
      assert.ok(push.providerBlocks![0].providerBlock.models.every((m) => m.compat.supportsPromptCacheKey));
      // Left alone: the agent on a ChatGPT subscription has no block of ours to bring up to date.
      assert.equal(await pushFor(PAYS, chatgptAgent), undefined);
      // A box the push did not settle is not pushed at again within the day: each push restarts its gateway.
      await runReconcileAgentMemory();
      assert.equal((await pushes(PAYS)).filter((p) => p.vmId === modellessAgent).length, 1, "one push a day for a stale block");

      boxes.get(host)!.blocks = [{ provider: "controlclaw", models: wanted.models.map((m) => ({ id: m.id, compat: m.compat })) }];
      await clearPushes();
      await runReconcileAgentMemory();
      assert.equal(await pushFor(PAYS, modellessAgent), undefined, "settled: nothing to push");

      // An agent build that reports no blocks is left alone, like one from before memory search.
      boxes.get(host)!.blocks = undefined;
      await clearPushes();
      await runReconcileAgentMemory();
      assert.equal(await pushFor(PAYS, modellessAgent), undefined);
    } finally {
      await db.delete(agentLlmBinding).where(eq(agentLlmBinding.id, bindingId));
      await db.update(vm).set({ software: null }).where(eq(vm.id, payingMitm));
      Object.assign(boxes.get(host)!, { model: { primary: null, fallbacks: [] }, blocks: undefined });
    }
  });
}

main()
  .catch((e) => {
    fails++;
    console.error(e);
  })
  .finally(async () => {
    globalThis.fetch = realFetch;
    await clearPushes().catch(() => undefined);
    if (PAYS) await deleteThrowawayOrg(PAYS).catch(() => undefined);
    if (BROKE) await deleteThrowawayOrg(BROKE).catch(() => undefined);
    console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
    process.exit(fails ? 1 : 0);
  });
