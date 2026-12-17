/**
 * DB-backed test for the included AI tokens: the key the heartbeat provisions, what the firewall
 * is asked to do with it, the usage sync, and what happens when the plan changes or the firewall
 * is rebuilt. The AI Gateway is faked; nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(llm)/lib/included-ai.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, desc, eq, ne } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentLlmBinding, llmChange, llmCredential, orgAiQuota } from "@/lib/db/schema/llm";
import { subscription } from "@/lib/db/schema/payments";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { setGatewayFetch } from "./ai-gateway-keys.server";
import { creditTopup, keyNamespace, planAiTokens, runEnableIncludedAi, runGetIncludedAi, runSyncIncludedAi, syncIncludedAiPlan, topupAfterMonth } from "./included-ai.server";
import { aiQuotaSample } from "@/lib/db/schema/ai-usage";
import { includedEmbeddingsStatus } from "./memory-embeddings.server";
import { forgetFirewallHeldSecrets } from "@/app/(mitm)/lib/firewall-forgotten.server";

process.env.AI_GATEWAY_ADMIN_TOKEN = "test-token";
process.env.AI_GATEWAY_TEAM_ID = "team_test";
process.env.AI_GATEWAY_KEY_NAMESPACE = "e2e";

let ORG = "";
let OTHER_ORG = "";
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

// ---- fake AI Gateway ----
type Key = {
  id: string;
  name: string;
  limitAmount: number;
  currentSpend: number;
  createdAt: number;
};
const keys = new Map<string, Key>();
const calls: string[] = [];
let createFails = false;
let authFails = false;
let seq = 0;
setGatewayFetch((async (url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  const method = init?.method ?? "GET";
  calls.push(`${method} ${u.pathname}`);
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  if (u.hostname === "ai-gateway.vercel.sh") {
    return json(200, {
      data: [
        {
          id: "moonshotai/kimi-k2.6",
          pricing: { input: "0.00000095", output: "0.000004" },
        },
      ],
    });
  }
  if (authFails) return json(403, { error: { message: "Not authorized" } });
  assert.equal(u.searchParams.get("teamId"), "team_test", "every call is scoped to our own team");
  assert.equal((init?.headers as Record<string, string>).authorization, "Bearer test-token");
  if (u.pathname === "/v1/api-keys" && method === "POST") {
    if (createFails) return json(500, { error: "nope" });
    const body = JSON.parse(String(init?.body)) as {
      name: string;
      aiGatewayQuota: { limitAmount: number; refreshPeriod: string };
    };
    assert.equal(body.aiGatewayQuota.refreshPeriod, "monthly");
    const key: Key = {
      id: `key_${++seq}`,
      name: body.name,
      limitAmount: body.aiGatewayQuota.limitAmount,
      currentSpend: 0,
      createdAt: Date.now(),
    };
    keys.set(key.id, key);
    return json(200, {
      apiKeyString: `vck_secret_${key.id}`,
      apiKey: { id: key.id },
    });
  }
  if (u.pathname === "/v1/api-keys" && method === "GET") {
    return json(200, {
      apiKeys: [...keys.values()].map((k) => ({
        id: k.id,
        name: k.name,
        createdAt: k.createdAt,
        quota: { limitAmount: k.limitAmount, currentSpend: k.currentSpend },
      })),
    });
  }
  const id = u.pathname.split("/")[3];
  if (u.pathname.endsWith("/quota") && method === "PATCH") {
    const body = JSON.parse(String(init?.body)) as { limitAmount: number };
    keys.get(id)!.limitAmount = body.limitAmount;
    return json(200, { quota: { limitAmount: body.limitAmount } });
  }
  if (method === "DELETE") {
    keys.delete(id);
    return json(200, {});
  }
  return json(404, {});
}) as unknown as typeof fetch);

function request(body: unknown, token: string): Request {
  return new Request("http://x/api/vm-agent/firewall", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

type Beat = { command: { id: string; action: string; payload: Record<string, unknown> } | null };

async function beatOnce(includedAi: string | null, features: string[], results?: unknown[]): Promise<Beat> {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(request({ proxy: "active", features, included_ai: includedAi, ...(results ? { results } : {}) }, token));
  assert.equal(res.status, 200);
  return (await res.json()) as Beat;
}

/**
 * One heartbeat from a firewall that can hold the included tokens, answering any `llm.push` the
 * queue hands out on the way.
 *
 * The pushes are real work and they share one queue with the proposals: settling memory search
 * across an organisation queues one per agent (docs/features/agent-memory.md), and that happens
 * whenever the included key starts or stops paying for embeddings. A test asking "what is the
 * firewall asked to do next" means the next *change*, so these are answered the way a firewall
 * would and the next command is returned.
 */
async function beat(includedAi: string | null = null, features: string[] = ["included_ai"]) {
  let r = await beatOnce(includedAi, features);
  for (let i = 0; r.command?.action === "llm.push" && i < 20; i++) {
    const done = [{ command_id: r.command.id, ok: true, status: "applied", message: "", data: { vmId: r.command.payload.vmId, applied: [], failed: [] } }];
    r = await beatOnce(includedAi, features, done);
  }
  assert.notEqual(r.command?.action, "llm.push", "the push queue never drained");
  return r;
}

const quota = async () =>
  (await db.query.orgAiQuota.findFirst({
    where: eq(orgAiQuota.organizationId, ORG),
  }))!;
const included = async () =>
  db.query.llmCredential.findFirst({
    where: and(eq(llmCredential.organizationId, ORG), eq(llmCredential.provider, "controlclaw_included")),
  });

/** Settle the open change the way a firewall that applied it would. */
async function applyOpenChange() {
  const row = (await db.query.llmChange.findFirst({
    where: and(eq(llmChange.organizationId, ORG), eq(llmChange.status, "queued")),
  }))!;
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(
    request(
      {
        proxy: "active",
        features: ["included_ai"],
        included_ai: null,
        results: [
          {
            command_id: row.commandId,
            ok: true,
            status: "applied",
            message: "",
            data: {
              changeId: row.id,
              applied: [ocId],
              tofu: true,
              mode: "placeholder",
            },
          },
        ],
      },
      token,
    ),
  );
  assert.equal(res.status, 200);
  return row;
}

async function main() {
  ORG = await createThrowawayOrg("included-ai");
  OTHER_ORG = await createThrowawayOrg("included-ai-2");
  const box = {
    provider: "hetzner",
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
  } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    {
      id: mitmId,
      organizationId: ORG,
      name: `mitm-inc-${mitmId.slice(0, 6)}`,
      status: "running",
      role: "mitm",
      privateIp: "10.0.0.2",
      vmPublicKey: mitmKeys.publicKey,
      lastSeenAt: new Date(),
      ...box,
    },
    {
      id: ocId,
      organizationId: ORG,
      name: `inc-bot-${ocId.slice(0, 6)}`,
      status: "running",
      role: "openclaw",
      privateIp: "10.0.0.3",
      vmPublicKey: generateEd25519Keypair().publicKey,
      ...box,
    },
  ]);
  await db.insert(subscription).values({
    id: cuid(),
    referenceId: ORG,
    plan: "starter",
    status: "active",
    seats: 1,
    maxTokens: 0,
    maxCompute: 0,
  });

  console.log("included AI tokens (control plane)");

  await check("a fresh organization's firewall gets a key and a proposal on its first beat", async () => {
    const r = await beat();
    assert.equal(r.command?.action, "llm.propose", "the proposal is handed out on the same beat");
    const payload = r.command!.payload as Record<string, unknown>;
    assert.equal(payload.provider, "controlclaw");
    assert.equal(payload.profileId, "controlclaw:included");
    assert.deepEqual(payload.swap, {
      matchDomain: "ai-gateway.vercel.sh",
      locations: ["header:authorization"],
    });
    // The four an agent may answer with, plus the embedding model memory search needs under both
    // names (`INCLUDED_EMBEDDING_MODEL_IDS`): the gateway's list says `openai/…` and OpenClaw asks
    // for the bare id.
    assert.deepEqual(payload.allowedModels, [
      "moonshotai/kimi-k2.6",
      "openai/gpt-5.4-mini",
      "anthropic/claude-haiku-4.5",
      "anthropic/claude-sonnet-5",
      "text-embedding-3-small",
      "openai/text-embedding-3-small",
    ]);
    const block = payload.providerBlock as {
      baseUrl: string;
      models: unknown[];
    };
    assert.equal(block.baseUrl, "https://ai-gateway.vercel.sh/v1");
    assert.equal(block.models.length, 4);
    assert.equal((payload.secret as { apiKey: string }).apiKey, `vck_secret_key_${seq}`, "the key rides in the encrypted part");
    assert.equal((payload.agents as Array<{ model: string }>)[0].model, "controlclaw/moonshotai/kimi-k2.6@controlclaw:included");

    const q = await quota();
    assert.equal(q.state, "active");
    assert.equal(q.limitUsd, 5, "Starter's 5M tokens are a $5 monthly budget");
    assert.equal(keys.get(q.gatewayKeyId!)!.limitAmount, 5);
  });

  await check("the key itself is never stored on the control plane", async () => {
    const rows = await db.query.llmCredential.findMany({
      where: eq(llmCredential.organizationId, ORG),
    });
    const dump = JSON.stringify(rows);
    assert.ok(!dump.includes("vck_secret"), "no key in the credential rows");
    assert.equal(rows[0].hint, "Included");
    assert.ok(rows[0].placeholder?.startsWith("vck-cc-included-"));
    const q = await quota();
    assert.ok(!JSON.stringify(q).includes("vck_secret"), "no key in the quota row");
  });

  await check("a second beat while the key is on its way does not make another key", async () => {
    const before = keys.size;
    await beat();
    assert.equal(keys.size, before);
  });

  await check("once the firewall applies it, the credential is active and the agent is bound", async () => {
    await applyOpenChange();
    const c = await included();
    assert.equal(c!.state, "active");
    assert.equal(c!.isDefault, true, "a fresh org's agents get it by default");
    const b = await db.query.agentLlmBinding.findMany({
      where: eq(agentLlmBinding.vmId, ocId),
    });
    assert.equal(b[0].state, "active");
    assert.equal(b[0].model, "controlclaw/moonshotai/kimi-k2.6");
  });

  await check("the console shows the allowance, the weights and the reset date", async () => {
    const v = await runGetIncludedAi(ORG, "owner");
    assert.equal(v.state, "active");
    assert.equal(v.includedTokens, 5_000_000);
    assert.equal(v.usedTokens, 0);
    assert.deepEqual(v.models.find((m) => m.id === "moonshotai/kimi-k2.6")?.weight, { input: 0.95, output: 4, cacheRead: null }, "weights come from the gateway's own price list");
    assert.ok(new Date(v.resetsAt!).getUTCDate() === 1);
  });

  await check("the sync reads spend from the gateway and marks the month used up", async () => {
    const q = await quota();
    keys.get(q.gatewayKeyId!)!.currentSpend = 1.5;
    await runSyncIncludedAi();
    assert.equal((await runGetIncludedAi(ORG, "owner")).usedTokens, 1_500_000);
    assert.equal((await quota()).state, "active");

    keys.get(q.gatewayKeyId!)!.currentSpend = 5;
    await runSyncIncludedAi();
    const v = await runGetIncludedAi(ORG, "owner");
    assert.equal(v.state, "exhausted");
    assert.equal(v.usedTokens, 5_000_000);
    assert.equal((await quota()).alertedPercent, 100, "the 100% email went out once");
  });

  await check("moving to a bigger plan raises the budget on the same key", async () => {
    const before = (await quota()).gatewayKeyId;
    await db.update(subscription).set({ plan: "team" }).where(eq(subscription.referenceId, ORG));
    await syncIncludedAiPlan(ORG);
    const q = await quota();
    assert.equal(q.gatewayKeyId, before, "no new key");
    assert.equal(q.limitUsd, 30);
    assert.equal(keys.get(q.gatewayKeyId!)!.limitAmount, 30);
    assert.equal(q.state, "active", "the raised budget has room again");
  });

  await check("a rebuilt firewall that lost the key is given a new one, and the old one is deleted", async () => {
    const old = (await quota()).gatewayKeyId!;
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    const r = await beat(null);
    assert.equal(r.command?.action, "llm.propose");
    const q = await quota();
    assert.notEqual(q.gatewayKeyId, old);
    assert.ok(!keys.has(old), "the key the firewall lost is revoked");
    await applyOpenChange();
  });

  await check("a rebuilt firewall that beats before it is running is not sent a key, and loses no retry window", async () => {
    const before = await quota();
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, mitmId));
    const early = await beat(null);
    assert.equal(early.command, null);
    const q = await quota();
    assert.equal(q.gatewayKeyId, before.gatewayKeyId, "no new key for a box that would refuse it");
    assert.equal(q.state, "active");
    assert.equal(q.attemptedAt, null, "the ten-minute throttle is not started");
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, mitmId));
    const r = await beat(null);
    assert.equal(r.command?.action, "llm.propose", "the first beat once it is running gets the key");
    await applyOpenChange();
  });

  await check("a bind the firewall refused is asked again, spaced out, and one that failed on the box is not", async () => {
    const cred = (await included())!;
    const mine = and(eq(agentLlmBinding.vmId, ocId), eq(agentLlmBinding.credentialId, cred.id));
    const lastChange = async () => (await db.query.llmChange.findFirst({ where: eq(llmChange.vmId, ocId), orderBy: [desc(llmChange.createdAt)] }))!;
    // What `/ready` leaves behind when the firewall does not hold the credential yet.
    const refuse = async (minutesAgo: number) => {
      await db.update(agentLlmBinding).set({ state: "failed", lastError: "This provider is not set up on the firewall. Add it again." }).where(mine);
      await db.delete(llmChange).where(eq(llmChange.vmId, ocId));
      await db.insert(llmChange).values({
        id: cuid(),
        organizationId: ORG,
        vmId: ocId,
        credentialId: cred.id,
        provider: cred.provider,
        kind: "bind",
        summary: "Use Included AI tokens on the agent as the main model",
        status: "failed",
        error: "This provider is not set up on the firewall. Add it again.",
        createdAt: new Date(Date.now() - minutesAgo * 60_000),
      });
    };

    // The key landed long before this refusal, so the refusal is not answered by it (T-109 retries
    // at once only a bind refused before the key arrived).
    await db.update(llmChange).set({ updatedAt: new Date(Date.now() - 60 * 60_000) }).where(and(eq(llmChange.credentialId, cred.id), ne(llmChange.kind, "bind")));
    await refuse(1);
    assert.equal((await beat(cred.id)).command, null, "not within ten minutes of the refusal");

    await refuse(11);
    const r = await beat(cred.id);
    assert.equal(r.command?.action, "llm.propose");
    assert.equal((await lastChange()).status, "queued");
    await applyOpenChange();
    assert.equal((await db.query.agentLlmBinding.findFirst({ where: mine }))?.state, "active");

    // Applied by the firewall, failed on the box: `/ready` re-pushes that one, the sweep must not.
    await db.update(agentLlmBinding).set({ state: "failed", lastError: "The agent is not running. Start it and try again." }).where(mine);
    assert.equal((await beat(cred.id)).command, null);
    await db.update(agentLlmBinding).set({ state: "active", lastError: null }).where(mine);
  });

  await check("a firewall that already holds the key is left alone", async () => {
    const q = await quota();
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    const before = keys.size;
    const r = await beat(q.credentialId);
    assert.equal(r.command, null);
    assert.equal(keys.size, before);
  });

  // ---- T-109: the firewall went with the last agent, and a new one came up ----

  await check("a firewall deleted with the last agent: the new one gets the included key as an add, and the agent is bound in it", async () => {
    const cred = (await included())!;
    const items = await forgetFirewallHeldSecrets(ORG);
    assert.ok(!items.some((i) => i.id === cred.id), "the included tokens come back by themselves, so they are not on the notice");
    assert.equal((await included())!.state, "removed");
    const view = await runGetIncludedAi(ORG, "owner");
    assert.equal(view.state, "off", "the card stops saying the tokens are on");
    assert.equal(view.canEnable, true, "and offers to turn them on");
    // The new firewall's first beat, holding nothing, minutes after the old key was created.
    const r = await beat(null);
    assert.equal(r.command?.action, "llm.propose");
    assert.equal(r.command!.payload.kind, "add", "not a replace of a key the new firewall never had");
    assert.deepEqual((r.command!.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId), [ocId], "the agent with no model is bound in the same change");
    await applyOpenChange();
    const after = (await included())!;
    assert.equal(after.state, "active");
    assert.equal(after.isDefault, true);
    const b = await db.query.agentLlmBinding.findFirst({ where: and(eq(agentLlmBinding.vmId, ocId), eq(agentLlmBinding.credentialId, cred.id)) });
    assert.equal(b?.state, "active");
    assert.equal(b?.role, "primary");
  });

  await check("a key the database calls active and the firewall does not hold is sent again as an add, to the agents that hold it", async () => {
    const cred = (await included())!;
    await db.update(orgAiQuota).set({ attemptedAt: new Date() }).where(eq(orgAiQuota.organizationId, ORG));
    // The firewall's beat says what it holds, and it is not this.
    const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
    const res = await firewallPOST(request({ proxy: "active", features: ["included_ai"], included_ai: null, inventory: { credentials: [] } }, token));
    const r = (await res.json()) as Beat;
    assert.equal(r.command?.action, "llm.propose", "sent at once, not after the ten-minute throttle");
    assert.equal(r.command!.payload.kind, "add");
    assert.deepEqual((r.command!.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId), [ocId]);
    await applyOpenChange();
    assert.equal((await included())!.id, cred.id, "the same row, so the agent's binding and the quota still point at it");
    assert.equal((await included())!.state, "active");
  });

  await check("agents still holding a key the firewall lost are sent it again, even after that add went missing", async () => {
    const cred = (await included())!;
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
    const lostBeat = async () => (await (await firewallPOST(request({ proxy: "active", features: ["included_ai"], included_ai: null }, token))).json()) as Beat; // no inventory: an older build, or a store it could not read
    const first = await lostBeat();
    assert.equal(first.command?.action, "llm.propose");
    assert.deepEqual((first.command!.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId), [ocId]);
    // Taken, never answered.
    const ago = new Date(Date.now() - 3 * 60_000);
    await db.update(firewallCommand).set({ sentAt: ago, createdAt: ago }).where(eq(firewallCommand.id, first.command!.id));
    const again = await lostBeat();
    assert.equal(again.command?.action, "llm.propose");
    assert.deepEqual((again.command!.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId), [ocId], "the agent bound to it is still sent the key");
    await applyOpenChange();
    assert.equal((await included())!.state, "active");
  });

  await check("an add the firewall took and never answered is sent again at once, but only once", async () => {
    const cred = (await included())!;
    await forgetFirewallHeldSecrets(ORG);
    const first = await beat(null);
    assert.equal(first.command?.action, "llm.propose");
    // It restarted under the command: nothing comes back, and the queue calls it lost.
    const lose = async () => {
      const ago = new Date(Date.now() - 3 * 60_000);
      await db.update(firewallCommand).set({ status: "sent", sentAt: ago, createdAt: ago }).where(and(eq(firewallCommand.mitmVmId, mitmId), eq(firewallCommand.action, "llm.propose"), eq(firewallCommand.status, "sent")));
    };
    await lose();
    const again = await beat(null);
    assert.equal(again.command?.action, "llm.propose", "the lost add is sent again on the next beat");
    assert.equal(again.command!.payload.kind, "add");
    const lostOne = await db.query.llmChange.findFirst({ where: and(eq(llmChange.credentialId, cred.id), eq(llmChange.status, "expired")), orderBy: [desc(llmChange.createdAt)] });
    assert.match(lostOne?.error ?? "", /never reported back/);
    await lose();
    assert.equal((await beat(null)).command, null, "a second loss in a row waits out the ten minutes");
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    assert.equal((await beat(null)).command?.action, "llm.propose");
    await applyOpenChange();
    assert.equal((await included())!.state, "active");
  });

  await check("a first model the firewall refused before the key arrived is asked again as soon as it lands", async () => {
    const cred = (await included())!;
    const mine = and(eq(agentLlmBinding.vmId, ocId), eq(agentLlmBinding.credentialId, cred.id));
    // What happened on production: the bind at /ready was refused, and the key landed after it.
    await db.update(agentLlmBinding).set({ state: "failed", role: "primary", lastError: "This provider is not set up on the firewall. Add it again." }).where(mine);
    await db.delete(llmChange).where(eq(llmChange.vmId, ocId));
    await db.insert(llmChange).values({
      id: cuid(),
      organizationId: ORG,
      vmId: ocId,
      credentialId: cred.id,
      provider: cred.provider,
      kind: "bind",
      summary: "Use Included AI tokens on the agent as the main model",
      status: "failed",
      error: "This provider is not set up on the firewall. Add it again.",
      createdAt: new Date(Date.now() - 2 * 60_000),
    });
    const r = await beat(cred.id);
    assert.equal(r.command?.action, "llm.propose", "not ten minutes later");
    // `set_model` when the refused binding row is still there, as the sweep has always sent it.
    assert.ok(["bind", "set_model"].includes(String(r.command!.payload.kind)));
    assert.deepEqual((r.command!.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId), [ocId]);
    await applyOpenChange();
    assert.equal((await db.query.agentLlmBinding.findFirst({ where: mine }))?.state, "active");
  });

  await check("an older firewall that cannot hold them is never sent a key", async () => {
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    const before = keys.size;
    const r = await beat(null, []);
    assert.equal(r.command, null);
    assert.equal(keys.size, before);
    assert.equal(
      await db.query.orgAiQuota.findFirst({
        where: eq(orgAiQuota.organizationId, ORG),
      }),
      undefined,
    );
  });

  await check("when the plan ends the key is revoked and the firewall is told to drop it", async () => {
    // Put the org back the way it was before the previous case.
    const key = [...keys.keys()][0];
    await db.insert(orgAiQuota).values({
      organizationId: ORG,
      credentialId: (await included())!.id,
      gatewayKeyId: key,
      limitUsd: 30,
      spentUsd: 0,
      state: "active",
    });
    await db.update(subscription).set({ status: "canceled" }).where(eq(subscription.referenceId, ORG));
    await syncIncludedAiPlan(ORG);
    assert.ok(!keys.has(key), "the key is gone from the gateway");
    const q = await quota();
    assert.equal(q.state, "disabled");
    const change = await db.query.llmChange.findFirst({
      where: and(eq(llmChange.organizationId, ORG), eq(llmChange.kind, "remove")),
    });
    assert.ok(change, "the firewall is asked to remove it");
    const v = await runGetIncludedAi(ORG, "owner");
    assert.equal(v.available, false);
  });

  await check("a gateway that refuses to make a key leaves nothing behind and retries later", async () => {
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    // The removal proposed above is still with the firewall; settle it, or nothing else is sent.
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
    await db.update(subscription).set({ status: "active", plan: "starter" }).where(eq(subscription.referenceId, ORG));
    createFails = true;
    const before = keys.size;
    await beat(null);
    createFails = false;
    assert.equal(keys.size, before);
    const q = await quota();
    assert.equal(q.state, "failed");
    assert.ok(q.lastError);
    // Straight away: the retry window has not passed yet.
    await beat(null);
    assert.equal(keys.size, before);
    await db
      .update(orgAiQuota)
      .set({ attemptedAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(orgAiQuota.organizationId, ORG));
    await beat(null);
    assert.equal(keys.size, before + 1, "past the window it tries again");
  });

  await check("an org with its own key: the tokens bind to an agent that has no model, and the card says when none does", async () => {
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.organizationId, ORG));
    await db.delete(agentLlmBinding).where(eq(agentLlmBinding.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
    // The org already runs on its own OpenAI key, which is the default for new agents.
    const own = cuid();
    await db
      .insert(llmCredential)
      .values({ id: own, organizationId: ORG, provider: "openai", kind: "api_key", hint: "…a1b2", placeholder: "sk-cc-openai-x", state: "active", isDefault: true });

    const r = await runEnableIncludedAi(ORG, "owner");
    assert.equal(r.ok, true);
    const change = (await db.query.llmChange.findFirst({ where: and(eq(llmChange.organizationId, ORG), eq(llmChange.status, "queued")) }))!;
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, change.commandId!) }))!;
    const bound = (cmd.payload.agents as Array<{ vmId: string; model: string }>) ?? [];
    assert.deepEqual(
      bound.map((a) => a.vmId),
      [ocId],
      "the agent with no model of its own is bound",
    );
    assert.match(bound[0].model, /^controlclaw\/moonshotai/);
    const cred = (await included())!;
    assert.equal(cred.isDefault, false, "the org's own key stays the default for new agents");
    await applyOpenChange();
    assert.equal((await runGetIncludedAi(ORG, "owner")).agents, 1);

    // With every agent on someone else's key, the card says nothing uses the tokens.
    await db.update(agentLlmBinding).set({ state: "removed", role: null }).where(eq(agentLlmBinding.credentialId, cred.id));
    assert.equal((await runGetIncludedAi(ORG, "owner")).agents, 0);
    await db.delete(llmCredential).where(eq(llmCredential.id, own));
  });

  // ---- what counts as "this organisation already has a provider" ----

  /** Strip the org back to nothing: no quota row, no credential, no open change. */
  async function blankSlate() {
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.organizationId, ORG));
    await db.delete(agentLlmBinding).where(eq(agentLlmBinding.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
  }

  await check("an org whose only key is the firewall's AI-review key still gets the tokens", async () => {
    await blankSlate();
    // `vercel_gateway` is the firewall's own key for AI review. It is never bound to an agent, so
    // as far as the agents are concerned this organisation has no model provider at all.
    await db
      .insert(llmCredential)
      .values({ id: cuid(), organizationId: ORG, provider: "vercel_gateway", kind: "api_key", hint: "…jev1", placeholder: "vck-cc-x", state: "active", isDefault: false });
    const r = await beat(null);
    assert.equal(r.command?.action, "llm.propose");
    assert.equal(r.command?.payload.provider, "controlclaw");
    assert.equal((await quota()).state, "active");
    await applyOpenChange();
  });

  await check("a key the provider refused does not count as a provider either, even holding the default", async () => {
    await blankSlate();
    // A ChatGPT login OpenAI revoked: `onLlmRefreshReport` marks it failed and lets go of the
    // default flag. Were the flag left on it, a real gateway key would be created and then bound
    // to nothing, because both binding paths want a default that is `active`.
    await db
      .insert(llmCredential)
      .values({ id: cuid(), organizationId: ORG, provider: "openai", kind: "api_key", hint: "…dead", placeholder: "sk-cc-openai-x", state: "failed", lastError: "refused", isDefault: false });
    const r = await beat(null);
    assert.equal(r.command?.action, "llm.propose", "an agent on a refused key answers 401 to everything");
    assert.equal(r.command?.payload.provider, "controlclaw");
    await applyOpenChange();
    const cred = (await included())!;
    assert.equal(cred.state, "active");
    assert.equal(cred.isDefault, true, "and the tokens become the default, so agents are actually bound to them");
    assert.equal((await db.query.agentLlmBinding.findMany({ where: and(eq(agentLlmBinding.vmId, ocId), ne(agentLlmBinding.state, "removed")) }))[0]?.state, "active");
  });

  await check("an org with a live key of its own is left alone", async () => {
    await blankSlate();
    await db
      .insert(llmCredential)
      .values({ id: cuid(), organizationId: ORG, provider: "openai", kind: "api_key", hint: "…a1b2", placeholder: "sk-cc-openai-x", state: "active", isDefault: true });
    const before = keys.size;
    const r = await beat(null);
    // Not even to give it search by meaning, although the tokens are what pays for that. A key is
    // proposed through the consent flow, so for an organisation with an approved sender it would
    // arrive as a confirmation code about a change nobody asked for. It presses the button.
    assert.equal(r.command, null);
    assert.equal(keys.size, before, "no key was made");
    assert.equal(await db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, ORG) }), undefined, "and no quota row either");
  });

  await check("the memory line offers the button only where the card actually has one", async () => {
    // What `includedEmbeddingsStatus` says drives the agent's Model page line, and it must agree
    // with the card's own `canEnable` — or the line sends somebody to a card with no button on it.
    await blankSlate();
    await db
      .insert(llmCredential)
      .values({ id: cuid(), organizationId: ORG, provider: "openai", kind: "api_key", hint: "…a1b2", placeholder: "sk-cc-openai-x", state: "active", isDefault: true });

    // Gated out, but on a plan with tokens: the button is there, so the line may point at it.
    const gated = await includedEmbeddingsStatus(ORG);
    assert.equal(gated.pays, null);
    assert.equal(gated.off, "can_enable");
    assert.equal((await runGetIncludedAi(ORG, "owner")).canEnable, true, "the card agrees");

    // No plan: nothing to turn on, and the card shows no button. Offering one would be a lie.
    await db.update(subscription).set({ status: "canceled" }).where(eq(subscription.referenceId, ORG));
    assert.equal((await includedEmbeddingsStatus(ORG)).off, "no_plan");
    assert.equal((await runGetIncludedAi(ORG, "owner")).canEnable, false, "and the card agrees again");
    await db.update(subscription).set({ status: "active", plan: "starter" }).where(eq(subscription.referenceId, ORG));

    // On and paying, once the key is live.
    await runEnableIncludedAi(ORG, "owner");
    await applyOpenChange();
    const on = await includedEmbeddingsStatus(ORG);
    assert.equal(on.off, null);
    assert.equal(on.pays?.credentialId, (await included())!.id);

    // Used up: still on, so the line names the reset rather than a button.
    await db.update(orgAiQuota).set({ state: "exhausted" }).where(eq(orgAiQuota.organizationId, ORG));
    const spent = await includedEmbeddingsStatus(ORG);
    assert.equal(spent.pays, null);
    assert.equal(spent.off, "exhausted");
    assert.equal((await runGetIncludedAi(ORG, "owner")).canEnable, false, "there is nothing to turn on");
    await db.delete(llmCredential).where(and(eq(llmCredential.organizationId, ORG), eq(llmCredential.provider, "openai")));
  });

  await check("…nor one whose own key is still on its way to the firewall", async () => {
    await blankSlate();
    await db
      .insert(llmCredential)
      .values({ id: cuid(), organizationId: ORG, provider: "openai", kind: "api_key", hint: "…a1b2", placeholder: "sk-cc-openai-x", state: "pending", isDefault: true });
    const before = keys.size;
    const r = await beat(null);
    assert.equal(r.command, null);
    assert.equal(keys.size, before);
  });

  await check("a change the firewall never picked up is expired by the beat, not left to block forever", async () => {
    await blankSlate();
    // A `queued` change whose command nobody ever took. Before the beat shared the console's
    // expiry sweep this blocked the included tokens until someone opened a page.
    const stale = new Date(Date.now() - 30 * 60_000);
    const changeId = cuid();
    await db.insert(llmChange).values({
      id: changeId,
      organizationId: ORG,
      provider: "openai",
      kind: "add",
      summary: "Add OpenAI key (…zzzz)",
      status: "queued",
      createdAt: stale,
    });
    const r = await beat(null);
    assert.equal((await db.query.llmChange.findFirst({ where: eq(llmChange.id, changeId) }))!.status, "expired");
    assert.equal(r.command?.action, "llm.propose", "and the tokens are provisioned on that same beat");
    await applyOpenChange();
  });

  await check("an expired or revoked Vercel token is named as such, and the sync stops rather than half-writing", async () => {
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
    authFails = true;
    const before = keys.size;
    await beat(null);
    assert.equal(keys.size, before, "nothing was created");
    const q = await quota();
    assert.equal(q.state, "failed");
    assert.match(q.lastError ?? "", /can’t reach the AI Gateway/);
    await assert.rejects(() => runSyncIncludedAi(), /refused/);
    authFails = false;
  });

  await check("the orphan sweep only touches this environment's own keys", async () => {
    // Production and dev share one Vercel team while holding different databases.
    // Dev databases share one .env too, so each gets its own namespace: `e2e` plus this
    // database's id. Another dev database (`e2e` plus a different id), the bare `e2e` an older
    // process used, and a namespace that merely starts the same are all someone else's.
    const ns = await keyNamespace();
    assert.match(ns, /^e2e[a-z0-9]{8}$/);
    assert.equal(await keyNamespace(), ns, "stable across calls");
    const old = Date.now() - 2 * 60 * 60_000;
    const others = {
      key_prod: "cc-production-some-other-org",
      key_hand: "ControlClawTest",
      key_other_db: "cc-e2ezzzzzzzz-another-dev-database",
      key_legacy: "cc-e2e-a-key-from-before",
      key_longer: `cc-${ns}x-a-longer-namespace`,
    };
    for (const [id, name] of Object.entries(others)) keys.set(id, { id, name, limitAmount: 5, currentSpend: 0, createdAt: old });
    keys.set("key_mine", { id: "key_mine", name: `cc-${ns}-a-deleted-org`, limitAmount: 5, currentSpend: 0, createdAt: old });
    keys.set("key_young", { id: "key_young", name: `cc-${ns}-just-made`, limitAmount: 5, currentSpend: 0, createdAt: Date.now() });
    const r = await runSyncIncludedAi();
    assert.equal(r.orphans, 1);
    for (const id of Object.keys(others)) assert.ok(keys.has(id), `${others[id as keyof typeof others]} is untouched`);
    assert.ok(keys.has("key_young"), "a key younger than an hour is left alone (it may be mid-provision)");
    assert.ok(!keys.has("key_mine"), "only this database's unclaimed key goes");
    for (const id of [...Object.keys(others), "key_young"]) keys.delete(id);
  });

  await check("a rebuilt firewall does not hand out a second allowance the same month", async () => {
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
    await db.update(subscription).set({ status: "active", plan: "starter" }).where(eq(subscription.referenceId, ORG));
    await beat(null);
    await applyOpenChange();
    const first = await quota();
    assert.equal(first.limitUsd, 5);

    // Spend $4 of the $5, then lose the firewall and get a new key.
    keys.get(first.gatewayKeyId!)!.currentSpend = 4;
    await runSyncIncludedAi();
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    await beat(null);
    const second = await quota();
    assert.notEqual(second.gatewayKeyId, first.gatewayKeyId);
    assert.equal(second.carriedUsd, 4, "what the old key spent is carried");
    assert.equal(keys.get(second.gatewayKeyId!)!.limitAmount, 1, "the new key only gets what was left");
    assert.equal((await runGetIncludedAi(ORG, "owner")).usedTokens, 4_000_000, "the card still shows the month's real usage");
    await applyOpenChange();
  });

  await check("a rebuild with nothing left this month gets no key at all", async () => {
    const q = await quota();
    keys.get(q.gatewayKeyId!)!.currentSpend = 1;
    await runSyncIncludedAi();
    await db.update(orgAiQuota).set({ attemptedAt: null }).where(eq(orgAiQuota.organizationId, ORG));
    const before = keys.size;
    await beat(null);
    assert.equal(keys.size, before - 1, "the old key is revoked and no new one is made");
    const after = await quota();
    assert.equal(after.state, "exhausted");
    assert.equal(after.gatewayKeyId, null);
    assert.equal((await runGetIncludedAi(ORG, "owner")).usedTokens, 5_000_000);
  });

  await check("a top-up gives a used-up month a key again, and is credited once per checkout", async () => {
    const paid = { organizationId: ORG, stripeSessionId: `cs_test_${cuid()}`, creditUsd: 10, amountCents: 1000, currency: "usd" };
    assert.deepEqual(await creditTopup(paid), { credited: true });
    assert.deepEqual(await creditTopup(paid), { credited: false }, "a webhook sent again credits nothing");
    const q = await quota();
    assert.equal(q.topupUsd, 10);
    assert.equal(q.gatewayKeyId, null, "no key yet: the heartbeat makes it");
    assert.equal(q.attemptedAt, null, "without the retry wait");
    await beat(null);
    const after = await quota();
    assert.ok(after.gatewayKeyId, "the firewall gets a key on its next beat");
    assert.equal(after.carriedUsd, 5, "the month's spend is still carried");
    assert.equal(keys.get(after.gatewayKeyId!)!.limitAmount, 10, "plan $5 + top-up $10 − $5 already used");
    const v = await runGetIncludedAi(ORG, "owner");
    assert.equal(v.topupTokens, 10_000_000);
    assert.equal(v.usedTokens, 5_000_000);
    await applyOpenChange();
  });

  await check("a top-up raises a used-up key's limit at once and makes it active", async () => {
    const q = await quota();
    keys.get(q.gatewayKeyId!)!.currentSpend = 10;
    await runSyncIncludedAi();
    assert.equal((await quota()).state, "exhausted");
    await creditTopup({ organizationId: ORG, stripeSessionId: `cs_test_${cuid()}`, creditUsd: 25, amountCents: 2500, currency: "usd" });
    const after = await quota();
    assert.equal(after.state, "active", "agents answer again without waiting for the 15-minute read");
    assert.equal(keys.get(after.gatewayKeyId!)!.limitAmount, 35, "plan $5 + top-ups $35 − $5 carried");
    assert.equal(after.alertedPercent, 0, "the emails can come again for the new total");
  });

  await check("on the 1st, a top-up keeps what the last month did not use", async () => {
    // $5 plan, $35 top-ups, $15 used in all: $10 of it came out of the top-ups.
    assert.equal(topupAfterMonth({ topupUsd: 35, carriedUsd: 5, spentUsd: 10, gatewayKeyId: "k" }, 5), 25);
    assert.equal(topupAfterMonth({ topupUsd: 35, carriedUsd: 5, spentUsd: 10, gatewayKeyId: null }, 5), 35, "a row with no key has its spend in carried only");
    assert.equal(topupAfterMonth({ topupUsd: 10, carriedUsd: 0, spentUsd: 3, gatewayKeyId: "k" }, 5), 10, "under the plan, the top-up is untouched");
    assert.equal(topupAfterMonth({ topupUsd: 10, carriedUsd: 0, spentUsd: 30, gatewayKeyId: "k" }, 5), 0);
  });

  await check("the read on the 1st rolls the top-up into the new month once", async () => {
    const q = await quota();
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1));
    // Last month: $5 plan, $35 of top-ups, $5 carried and $10 on this key: $10 came out of the top-ups.
    await db.update(orgAiQuota).set({ periodStart: lastMonth, topupUsd: 35, carriedUsd: 5, spentUsd: 10 }).where(eq(orgAiQuota.organizationId, ORG));
    keys.get(q.gatewayKeyId!)!.currentSpend = 0;
    await runSyncIncludedAi();
    await runSyncIncludedAi();
    const after = await quota();
    assert.equal(after.topupUsd, 25, "taken down once, not on every read");
    assert.equal(after.carriedUsd, 0);
    assert.equal(keys.get(after.gatewayKeyId!)!.limitAmount, 30, "the new month's budget: plan $5 + top-up $25");
    await db.update(orgAiQuota).set({ topupUsd: 35 }).where(eq(orgAiQuota.organizationId, ORG));
  });

  await check("the usage read samples the month for the forecast", async () => {
    await runSyncIncludedAi();
    const rows = await db.select().from(aiQuotaSample).where(eq(aiQuotaSample.organizationId, ORG));
    assert.ok(rows.length >= 1, "one sample an hour");
    assert.equal(rows[rows.length - 1].availableUsd, 40, "plan and top-ups");
    // Back to a plain state for the tests below.
    await db.update(orgAiQuota).set({ topupUsd: 0 }).where(eq(orgAiQuota.organizationId, ORG));
  });

  await check("a canceled subscription next to a live one does not take the key away", async () => {
    // An org that cancelled and subscribed again has two rows for the same org.
    await db
      .insert(subscription)
      .values({ id: cuid(), referenceId: ORG, plan: "starter", status: "canceled", seats: 1, maxTokens: 0, maxCompute: 0, createdAt: new Date(Date.now() - 86_400_000) });
    assert.equal(await planAiTokens(ORG), 5_000_000, "the live plan is the one that counts");
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, ORG));
    await db.update(llmChange).set({ status: "cancelled" }).where(eq(llmChange.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
    await beat(null);
    assert.equal((await quota()).state, "active", "a paying org still gets its key");
    await applyOpenChange();
    await syncIncludedAiPlan(ORG);
    assert.equal((await quota()).state, "active", "and the plan sync does not revoke it");
  });

  await check("one organization's failure does not stop the others", async () => {
    const q = await quota();
    // A row pointing at a key the gateway does not list: it is skipped, the rest still sync.
    await db.insert(orgAiQuota).values({ organizationId: OTHER_ORG, gatewayKeyId: "key_missing", limitUsd: 5, spentUsd: 0, state: "active" });
    keys.get(q.gatewayKeyId!)!.currentSpend = 0.5;
    const r = await runSyncIncludedAi();
    assert.equal(r.failed, 0);
    assert.ok(r.synced >= 1);
    assert.equal((await quota()).spentUsd, 0.5, "the healthy organization still synced");
    await db.delete(orgAiQuota).where(eq(orgAiQuota.organizationId, OTHER_ORG));
  });

  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER_ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
