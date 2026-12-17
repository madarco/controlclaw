/**
 * DB-backed test: the site rules ControlClaw adds for model providers and channels come and go with
 * the settings, reach the firewall with `managed`, show on the pages, and cannot be changed.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/managed-egress.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { call, ORPCError } from "@orpc/server";
import { and, eq, ne } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { llmCredential } from "@/lib/db/schema/llm";
import { channelConnection } from "@/lib/db/schema/channels";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import type { MemberRole } from "@/lib/permissions";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET as rulesGET } from "@/app/(vm)/api/vm-agent/egress-rules/route";
import { egressRouter } from "./egress.rpc";
import { loadEgressRules } from "./egress-rules.server";
import { loadManagedEgressRules } from "./managed-egress.server";

let ORG = "";
let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
    if (process.env.TRACE) console.log((e as Error).stack);
  }
}

const acting: MemberRole = "owner";
(auth.api as any).getSession = async () => ({
  user: { id: "test-managed-egress-user", email: "managed-egress@example.test", name: "Managed egress" },
  session: { id: "test-session", userId: "test-managed-egress-user", activeOrganizationId: ORG, activeTeamId: null },
  memberRole: acting,
  teamIds: [],
});
const ctx = { context: { headers: new Headers() } };

const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const agentId = cuid();
const otherAgent = cuid();

async function pullRules(jwt: string): Promise<Array<Record<string, unknown>>> {
  const res = await rulesGET(new Request("http://x/api/vm-agent/egress-rules", { headers: { authorization: `Bearer ${jwt}` } }));
  return ((await res.json()) as { rules: Array<Record<string, unknown>> }).rules;
}

const ids = async () => (await loadManagedEgressRules(ORG)).map((r) => r.id);

async function main() {
  ORG = await createThrowawayOrg("managed-egress");
  const box = { provider: "hetzner", status: "running", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `fw-${mitmId.slice(0, 6)}`, role: "mitm", vmPublicKey: mitmKeys.publicKey, ...box },
    { id: agentId, organizationId: ORG, name: `agent-${agentId.slice(0, 6)}`, role: "openclaw", ...box },
    { id: otherAgent, organizationId: ORG, name: `agent-${otherAgent.slice(0, 6)}`, role: "openclaw", ...box },
  ]);
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);

  await check("nothing set up: no managed rule", async () => {
    assert.deepEqual(await ids(), []);
    assert.deepEqual(await pullRules(token), []);
  });

  const anthropic = cuid();
  await check("a provider adds its host for every agent, while it is set up (a replacement being checked included)", async () => {
    await db.insert(llmCredential).values([
      { id: anthropic, organizationId: ORG, provider: "anthropic", kind: "api_key", hint: "…abcd", placeholder: "sk-ant-cc-x", state: "active", isDefault: true },
      { id: cuid(), organizationId: ORG, provider: "openrouter", kind: "api_key", hint: "…efgh", placeholder: "sk-or-cc-x", state: "pending" },
      { id: cuid(), organizationId: ORG, provider: "openai", kind: "api_key", hint: "…ijkl", placeholder: "sk-cc-x", state: "failed" },
    ] as never);
    assert.deepEqual(await ids(), ["managed:anthropic:api.anthropic.com", "managed:openai:api.openai.com", "managed:openrouter:openrouter.ai"]);
    await db.update(llmCredential).set({ state: "removed" }).where(and(eq(llmCredential.organizationId, ORG), ne(llmCredential.id, anthropic)));
    const rules = await pullRules(token);
    assert.deepEqual(rules, [
      { id: "managed:anthropic:api.anthropic.com", name: "Model provider: Anthropic", match_domain: "api.anthropic.com", effect: "allow", priority: -5, managed: "anthropic" },
    ]);
  });

  const telegram = cuid();
  await check("a channel on an agent adds its hosts for that agent; one with no agent, failed, or an inbox not active, does not", async () => {
    await db.insert(channelConnection).values([
      { id: telegram, organizationId: ORG, vmId: agentId, type: "telegram", label: "@bot", state: "pending" },
      { id: cuid(), organizationId: ORG, vmId: null, type: "slack", label: "Slack", state: "active" },
      { id: cuid(), organizationId: ORG, vmId: otherAgent, type: "slack", label: "Slack", state: "failed" },
    ] as never);
    await db.insert(agentmailInbox).values([
      { id: cuid(), organizationId: ORG, address: "anna@agentmail.to", vmId: otherAgent, status: "active" },
      { id: cuid(), organizationId: ORG, address: "spare@agentmail.to", vmId: null, status: "unassigned" },
      { id: cuid(), organizationId: ORG, address: "gone@agentmail.to", vmId: agentId, status: "failed" },
    ]);
    const account = cuid();
    await db.insert(googleAccount).values({ id: account, organizationId: ORG, services: ["gmail", "calendar"], state: "active" } as never);
    await db.insert(googleAssignment).values({ id: cuid(), organizationId: ORG, accountId: account, vmId: agentId });
    assert.deepEqual(await ids(), [
      `managed:agentmail:api.agentmail.to:${otherAgent}`,
      `managed:agentmail:ws.agentmail.to:${otherAgent}`,
      "managed:anthropic:api.anthropic.com",
      `managed:gmail:gmail.googleapis.com:${agentId}`,
      `managed:telegram:api.telegram.org:${agentId}`,
    ]);
    const tg = (await pullRules(token)).find((r) => r.managed === "telegram");
    assert.deepEqual(tg, {
      id: `managed:telegram:api.telegram.org:${agentId}`,
      name: "Channel: Telegram",
      match_domain: "api.telegram.org",
      vm_id: agentId,
      effect: "allow",
      priority: -5,
      managed: "telegram",
    });
    // Gmail only while the account has it.
    await db.update(googleAccount).set({ services: ["calendar"] }).where(eq(googleAccount.id, account));
    assert.ok(!(await ids()).some((i) => i.startsWith("managed:gmail:")));
  });

  await check("the pages and the MCP list show them, marked, before the owner's rules", async () => {
    await call(egressRouter.createEgressRule, { name: "Block everything else", matchDomain: "*", effect: "block", priority: 0 }, ctx);
    const list = await call(egressRouter.listEgressRules, undefined, ctx);
    assert.deepEqual(list, await loadEgressRules(ORG));
    const tg = list.find((r) => r.id === `managed:telegram:api.telegram.org:${agentId}`)!;
    assert.equal(tg.managed, "telegram");
    assert.equal(tg.vmId, agentId);
    assert.equal(tg.enabled, true);
    assert.ok(list.findIndex((r) => r.managed) < list.findIndex((r) => r.name === "Block everything else"));
    assert.equal(list.find((r) => r.name === "Block everything else")!.managed, undefined);
  });

  const locked = (e: unknown) => e instanceof ORPCError && e.code === "FORBIDDEN" && /model provider or a channel/.test(e.message);
  await check("a managed rule cannot be edited, cycled or deleted", async () => {
    const id = "managed:anthropic:api.anthropic.com";
    await assert.rejects(() => call(egressRouter.updateEgressRule, { id, effect: "block" }, ctx), locked);
    await assert.rejects(() => call(egressRouter.cycleEgressRuleEffect, { id }, ctx), locked);
    await assert.rejects(() => call(egressRouter.deleteEgressRule, { id }, ctx), locked);
  });

  await check("removed with the setting", async () => {
    await db.update(llmCredential).set({ state: "removed" }).where(eq(llmCredential.id, anthropic));
    await db.update(channelConnection).set({ state: "removed" }).where(eq(channelConnection.id, telegram));
    await db.update(agentmailInbox).set({ vmId: null, status: "unassigned" }).where(eq(agentmailInbox.organizationId, ORG));
    assert.deepEqual(await ids(), []);
    assert.ok(!(await pullRules(token)).some((r) => r.managed));
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 managed-egress tests passed");
  process.exit(fails);
}

void main();
