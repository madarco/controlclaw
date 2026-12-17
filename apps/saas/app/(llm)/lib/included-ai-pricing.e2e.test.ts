/**
 * Included AI under the November 2026 prices: who keeps the old monthly allowance, who gets the new
 * one, Solo's $5 given once (also across the gateway's monthly reset), and the key's budget kept in
 * line with the allowance on every sync. The gateway is a fake that holds keys in memory.
 *
 * Run: node scripts/run-tests.mjs db "app/(llm)/lib/included-ai-pricing"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { orgAiQuota } from "@/lib/db/schema/llm";
import { orgBilling, subscription } from "@/lib/db/schema/payments";
import { setGatewayFetch } from "./ai-gateway-keys.server";
import { planAiOnce, planOnlyAiTokens } from "./included-ai-plan.server";
import { creditTopup, runSyncIncludedAi } from "./included-ai.server";

process.env.AI_GATEWAY_ADMIN_TOKEN = "test-token";
process.env.AI_GATEWAY_TEAM_ID = "team_test";
process.env.AI_GATEWAY_KEY_NAMESPACE = "e2e-pricing";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).stack}`);
  }
}

type Key = { id: string; name: string; limitAmount: number; currentSpend: number; createdAt: number };
const keys = new Map<string, Key>();
setGatewayFetch((async (url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  const method = init?.method ?? "GET";
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (u.pathname === "/v1/api-keys" && method === "GET") {
    return json(200, { apiKeys: [...keys.values()].map((k) => ({ id: k.id, name: k.name, createdAt: k.createdAt, quota: { limitAmount: k.limitAmount, currentSpend: k.currentSpend } })) });
  }
  const id = u.pathname.split("/")[3];
  if (u.pathname.endsWith("/quota") && method === "PATCH") {
    keys.get(id)!.limitAmount = (JSON.parse(String(init?.body)) as { limitAmount: number }).limitAmount;
    return json(200, {});
  }
  if (method === "DELETE") {
    keys.delete(id);
    return json(200, {});
  }
  return json(404, {});
}) as unknown as typeof fetch);

const NOV = new Date("2026-11-20T12:00:00Z");
const DEC = new Date("2026-12-02T12:00:00Z");
const JAN = new Date("2027-01-02T12:00:00Z");

async function addKey(organizationId: string, limitUsd: number, spent: number, periodStart: Date, carriedUsd = 0) {
  const id = `key_${cuid()}`;
  keys.set(id, { id, name: `cc-e2e-pricing-${organizationId}`, limitAmount: limitUsd, currentSpend: spent, createdAt: Date.now() - 86_400_000 });
  await db.insert(orgAiQuota).values({ organizationId, gatewayKeyId: id, limitUsd, spentUsd: spent, carriedUsd, state: "active", periodStart });
  return id;
}
const quota = async (org: string) => (await db.query.orgAiQuota.findFirst({ where: eq(orgAiQuota.organizationId, org) }))!;

async function main() {
  const orgs: string[] = [];
  const org = async (sub?: Partial<typeof subscription.$inferInsert>, grant?: Partial<typeof orgBilling.$inferInsert>) => {
    const id = await createThrowawayOrg("aiprice");
    orgs.push(id);
    if (sub) await db.insert(subscription).values({ id: cuid(), referenceId: id, plan: "starter", status: "active", maxTokens: 0, maxCompute: 0, ...sub });
    if (grant) await db.insert(orgBilling).values({ organizationId: id, ...grant });
    return id;
  };
  const stripeSub = () => ({ stripeSubscriptionId: `sub_${cuid()}`, stripeCustomerId: `cus_${cuid()}`, livemode: false });
  try {
    console.log("who gets which allowance");
    await check("a local Team plan keeps 30M a month; a local Starter 5M a month", async () => {
      const team = await org({ plan: "team" });
      assert.equal(await planOnlyAiTokens(team), 30_000_000);
      assert.equal(await planAiOnce(team), false);
      const starter = await org({ plan: "starter" });
      assert.equal(await planOnlyAiTokens(starter), 5_000_000);
      assert.equal(await planAiOnce(starter), false);
    });

    // A subscription on a legacy Stripe price: app/(payments)/lib/included-ai-legacy-price.e2e.test.ts
    // (the price ids are the payments code's).

    await check("free months keep the old allowance", async () => {
      const id = await org(undefined, { complimentaryUntil: new Date(Date.now() + 90 * 86_400_000), complimentaryPlan: "team" });
      assert.equal(await planOnlyAiTokens(id), 30_000_000);
    });

    await check("a new-price Team gets $10 a month; a new-price Solo gets $5 once", async () => {
      const team = await org({ plan: "team", ...stripeSub() });
      assert.equal(await planOnlyAiTokens(team), 10_000_000);
      assert.equal(await planAiOnce(team), false);
      const solo = await org({ plan: "starter", ...stripeSub() });
      assert.equal(await planOnlyAiTokens(solo), 5_000_000);
      assert.equal(await planAiOnce(solo), true);
    });

    console.log("the key follows the allowance");
    await check("a key left at a bigger budget is brought down, and the state agrees with it", async () => {
      const id = await org({ plan: "team", ...stripeSub() }); // new Team: $10
      const key = await addKey(id, 30, 12, new Date("2026-11-01T00:00:00Z"));
      await runSyncIncludedAi(NOV);
      const q = await quota(id);
      assert.equal(q.limitUsd, 10);
      assert.equal(keys.get(key)!.limitAmount, 10);
      assert.equal(q.state, "exhausted", "12 spent of 10: used up, and the key says the same");
    });

    await check("Solo's $5 once: the gateway's monthly reset does not give it back", async () => {
      const id = await org({ plan: "starter", ...stripeSub() });
      const key = await addKey(id, 5, 3, new Date("2026-11-01T00:00:00Z"));
      await runSyncIncludedAi(NOV);
      assert.equal((await quota(id)).spentUsd, 3);
      // The 1st: the gateway forgets the key's spend.
      keys.get(key)!.currentSpend = 0;
      await runSyncIncludedAi(DEC);
      let q = await quota(id);
      assert.equal(q.carriedUsd, 3, "November's spend is carried");
      assert.equal(q.limitUsd, 2, "the key has what is left");
      assert.equal(keys.get(key)!.limitAmount, 2);
      assert.equal(q.state, "active");
      // Spends the rest in December, then January comes.
      keys.get(key)!.currentSpend = 2;
      await runSyncIncludedAi(DEC);
      assert.equal((await quota(id)).state, "exhausted");
      keys.get(key)!.currentSpend = 0;
      await runSyncIncludedAi(JAN);
      q = await quota(id);
      assert.equal(q.carriedUsd, 5);
      assert.equal(q.state, "exhausted", "still used up in January");
      assert.equal(q.gatewayKeyId, null, "a used-up key is deleted, not left at the gateway's minimum");
      assert.equal(keys.has(key), false);
    });

    await check("Solo with a top-up: the top-up is not rolled on the 1st, and the key goes only when both are used", async () => {
      const id = await org({ plan: "starter", ...stripeSub() });
      const key = await addKey(id, 5, 3, new Date("2026-11-01T00:00:00Z"));
      await db.update(orgAiQuota).set({ topupUsd: 10 }).where(eq(orgAiQuota.organizationId, id));
      await runSyncIncludedAi(NOV);
      let q = await quota(id);
      assert.equal(q.limitUsd, 15, "$5 once and the $10 top-up");
      assert.equal(keys.get(key)!.limitAmount, 15);
      // The gateway's reset on the 1st: Solo has no months, so the top-up is not taken down.
      keys.get(key)!.currentSpend = 0;
      await runSyncIncludedAi(DEC);
      q = await quota(id);
      assert.equal(q.topupUsd, 10, "no month to roll");
      assert.equal(q.carriedUsd, 3);
      assert.equal(q.limitUsd, 12, "what is left of both");
      assert.equal(q.state, "active");
      // Uses the $5 and part of the top-up: still a key, still on.
      keys.get(key)!.currentSpend = 8;
      await runSyncIncludedAi(DEC);
      assert.equal((await quota(id)).state, "active", "$11 of $15");
      keys.get(key)!.currentSpend = 12;
      await runSyncIncludedAi(DEC);
      assert.equal((await quota(id)).state, "exhausted");
      keys.get(key)!.currentSpend = 0;
      await runSyncIncludedAi(JAN);
      q = await quota(id);
      assert.equal(q.gatewayKeyId, null, "both used: the key is deleted");
      // A top-up now: credited, and with no key the next heartbeat makes one (no retry wait).
      assert.deepEqual(await creditTopup({ organizationId: id, stripeSessionId: `cs_test_${cuid()}`, creditUsd: 10, amountCents: 1000, currency: "usd", now: JAN }), { credited: true });
      q = await quota(id);
      assert.equal(q.topupUsd, 20);
      assert.equal(q.attemptedAt, null);
    });

    await check("a monthly allowance starts over on the 1st", async () => {
      const id = await org({ plan: "team" }); // local Team: 30M a month
      const key = await addKey(id, 30, 30, new Date("2026-11-01T00:00:00Z"));
      await runSyncIncludedAi(NOV);
      assert.equal((await quota(id)).state, "exhausted");
      keys.get(key)!.currentSpend = 0;
      await runSyncIncludedAi(DEC);
      const q = await quota(id);
      assert.equal(q.state, "active");
      assert.equal(q.carriedUsd, 0);
      assert.equal(q.limitUsd, 30);
    });
  } finally {
    for (const id of orgs) await deleteThrowawayOrg(id).catch(() => undefined);
  }
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

main();
