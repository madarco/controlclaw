/**
 * DB-backed test for T-109: what the console says about the secrets a firewall held once that
 * firewall is gone. Deleting the last agent without keeping the firewall runs the real teardown
 * (the rows have no Hetzner ids, so nothing leaves this machine); a firewall that turns out not to
 * hold a key is the beat's inventory.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/firewall-forgotten.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { channelConnection } from "@/lib/db/schema/channels";
import { googleAccount } from "@/lib/db/schema/google";
import { agentLlmBinding, llmCredential } from "@/lib/db/schema/llm";
import { firewallForgotten } from "@/lib/db/schema/mitm";
import { vm } from "@/lib/db/schema/vm";
import { webhookRegistration } from "@/lib/db/schema/webhooks";
import { webSearchCredential } from "@/lib/db/schema/web-search";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { teardownOrgMitmBoxIfIdle } from "@/app/(vm)/lib/provisioning";
import { runListProviders } from "@/app/(llm)/lib/llm.server";
import { FIREWALL_GONE_ERROR, FIREWALL_LOST_ERROR } from "./firewall-forgotten";
import { getFirewallForgotten, reconcileLlmInventory, runDismissFirewallForgotten } from "./firewall-forgotten.server";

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

const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;

async function main() {
  const ORG = await createThrowawayOrg("fw-forgotten");
  const mitmId = cuid();
  const openaiId = cuid();
  const includedId = cuid();
  const searchId = cuid();
  const channelId = cuid();
  const googleId = cuid();
  const hookId = cuid();
  // The agent is already gone: this is the teardown that follows deleting the last one.
  await db.insert(vm).values({ id: mitmId, organizationId: ORG, name: `mitm-fg-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), ...box });
  await db.insert(llmCredential).values([
    { id: openaiId, organizationId: ORG, provider: "openai", kind: "api_key", hint: "…abcd", placeholder: "sk-cc-x", state: "active", isDefault: true },
    { id: includedId, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", hint: "Included", placeholder: "vck-cc-x", state: "active" },
  ]);
  await db.insert(webSearchCredential).values({ id: searchId, organizationId: ORG, provider: "tavily", hint: "…wxyz", state: "active" });
  await db.insert(channelConnection).values([
    { id: channelId, organizationId: ORG, type: "telegram", label: "@devbot", state: "active" },
    // Orphaned by an earlier firewall, and told about then: not this teardown's to list.
    { id: cuid(), organizationId: ORG, type: "telegram", label: "@oldbot", state: "orphaned" },
  ]);
  await db.insert(googleAccount).values({ id: googleId, organizationId: ORG, accountLabel: "owner@example.com", state: "active" });
  await db.insert(webhookRegistration).values({ id: hookId, organizationId: ORG, name: "Gmail push", targetPort: 8080, maxBodyBytes: 65536, perMinute: 60, readiness: "ready" });

  console.log("what a deleted firewall took with it (T-109)");

  await check("deleting the last agent without keeping the firewall marks everything it held as gone", async () => {
    const gone = await teardownOrgMitmBoxIfIdle(ORG);
    assert.equal(gone?.vmId, mitmId, "the firewall row went");
    const openai = (await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, openaiId) }))!;
    assert.equal(openai.state, "removed");
    assert.equal(openai.isDefault, false, "a gone key is not the default new agents get");
    assert.equal(openai.lastError, FIREWALL_GONE_ERROR);
    assert.equal((await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, includedId) }))!.state, "removed");
    assert.equal((await db.query.webSearchCredential.findFirst({ where: eq(webSearchCredential.id, searchId) }))!.state, "removed");
    assert.equal((await db.query.googleAccount.findFirst({ where: eq(googleAccount.id, googleId) }))!.state, "removed");
    assert.equal((await db.query.channelConnection.findFirst({ where: eq(channelConnection.id, channelId) }))!.state, "orphaned", "channels keep their own state");
    assert.equal((await db.query.webhookRegistration.findFirst({ where: eq(webhookRegistration.id, hookId) }))!.readiness, "needs_setup");
  });

  await check("the model providers page offers Add again instead of calling the key active", async () => {
    const view = await runListProviders(ORG, "owner");
    const card = view.providers.find((p) => p.provider === "openai")!;
    assert.equal(card.credential, null, "the OpenAI card is back to Add");
  });

  await check("the overview lists what to set up again, once, and not the included tokens", async () => {
    const v = (await getFirewallForgotten(ORG))!;
    assert.deepEqual(
      v.items.map((i) => [i.kind, i.name]).sort(),
      [
        ["channel", "Telegram @devbot"],
        ["google", "Google account owner@example.com"],
        ["llm", "OpenAI"],
        ["search", "Tavily search key"],
        ["webhook", "Webhook Gmail push"],
      ].sort(),
    );
    assert.equal(v.items.find((i) => i.kind === "llm")?.href, "/settings/ai-models");
  });

  await check("an item set up again drops off the list", async () => {
    await db.update(llmCredential).set({ state: "active", isDefault: true, lastError: null }).where(eq(llmCredential.id, openaiId));
    const v = (await getFirewallForgotten(ORG))!;
    assert.ok(!v.items.some((i) => i.kind === "llm"));
    assert.equal(v.items.length, 4);
  });


  await check("a bot connected again drops off too, although it comes back as a new row", async () => {
    await db.insert(channelConnection).values({ id: cuid(), organizationId: ORG, type: "telegram", label: "@devbot", state: "active" });
    const v = (await getFirewallForgotten(ORG))!;
    assert.ok(!v.items.some((i) => i.kind === "channel"));
    assert.equal(v.items.length, 3);
  });

  await check("a member cannot dismiss it; an owner can, and it stays dismissed", async () => {
    await assert.rejects(runDismissFirewallForgotten(ORG, "member"));
    await runDismissFirewallForgotten(ORG, "owner");
    assert.equal(await getFirewallForgotten(ORG), null);
  });

  // ---- the running firewall's own inventory ----
  const newMitm = cuid();
  const ocId = cuid();
  await db.insert(vm).values([
    { id: newMitm, organizationId: ORG, name: `mitm-fg2-${newMitm.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `fg-bot-${ocId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: generateEd25519Keypair().publicKey, ...box },
  ]);
  await db.insert(agentLlmBinding).values({ id: cuid(), organizationId: ORG, vmId: ocId, credentialId: openaiId, model: "openai/gpt-5.4", role: "primary", state: "active" });
  const firewall = (await db.query.vm.findFirst({ where: eq(vm.id, newMitm) }))!;
  const noChange = async () => false;

  await check("a beat that says nothing about what it holds changes nothing", async () => {
    assert.equal(await reconcileLlmInventory(firewall, undefined, noChange), 0);
    assert.equal((await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, openaiId) }))!.state, "active");
  });

  await check("nothing is touched while a model provider change is in flight", async () => {
    assert.equal(await reconcileLlmInventory(firewall, [], async () => true), 0);
    assert.equal((await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, openaiId) }))!.state, "active");
  });

  await check("a key the firewall does not hold is marked gone, with its bindings, and listed again", async () => {
    assert.equal(await reconcileLlmInventory(firewall, [{ id: includedId }], noChange), 1);
    const openai = (await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, openaiId) }))!;
    assert.equal(openai.state, "removed");
    assert.equal(openai.lastError, FIREWALL_LOST_ERROR);
    const b = await db.query.agentLlmBinding.findFirst({ where: and(eq(agentLlmBinding.vmId, ocId), eq(agentLlmBinding.credentialId, openaiId)) });
    assert.equal(b?.state, "removed");
    const v = (await getFirewallForgotten(ORG))!;
    assert.deepEqual(v.items.map((i) => i.name), ["OpenAI"], "a dismissed notice is history; this is a new one");
  });

  await check("a beat from a firewall that is not the organisation's any more is ignored", async () => {
    await db.update(llmCredential).set({ state: "active" }).where(eq(llmCredential.id, openaiId));
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, newMitm));
    assert.equal(await reconcileLlmInventory(firewall, [], noChange), 0);
    assert.equal((await db.query.llmCredential.findFirst({ where: eq(llmCredential.id, openaiId) }))!.state, "active");
  });

  await db.delete(firewallForgotten).where(eq(firewallForgotten.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
