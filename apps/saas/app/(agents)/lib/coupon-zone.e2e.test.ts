/**
 * Where agents and the brain may be created while a coupon offer runs (docs/features/billing.md,
 * "Where the agents can run"): a 3-month offer refuses a US agent, through the real create path,
 * until its `discount_end`; a 1-month offer allows any city; the brain next to a US firewall is
 * refused the same way. No Hetzner: every create here is refused before it, or stops at
 * `resolvePlacement`.
 *
 * Run: node scripts/run-tests.mjs db "app/(agents)/lib/coupon-zone"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { ORPCError } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { subscription } from "@/lib/db/schema/payments";
import { vm } from "@/lib/db/schema/vm";
import { brain } from "@/lib/db/schema/brain";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { allowedFor, PlacementNotAllowed, resolvePlacement } from "./placement.server";
import { runCreateAgent } from "./create-agent.server";
import { runCreateBrain } from "@/app/(brain)/lib/brain.server";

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

const DAY = 86_400_000;
const REFUSAL = /^Your free months cover EU datacenters\. Other datacenters can be picked from \d{1,2} [A-Z][a-z]{2}\.$/;

async function onOffer(org: string, coupon: string, discountEnd: Date) {
  const id = cuid();
  await db.insert(subscription).values({
    id,
    referenceId: org,
    plan: "starter",
    status: "active",
    maxTokens: 0,
    maxCompute: 0,
    discountCouponId: coupon,
    discountCode: "TEST-ZONE",
    discountEnd,
  });
  return id;
}

async function firewallIn(org: string, location: "ash" | "nbg1") {
  const keys = generateEd25519Keypair();
  const id = cuid();
  await db.insert(vm).values({
    id,
    organizationId: org,
    name: `mitm-${id.slice(0, 8)}`,
    provider: "hetzner",
    status: "running",
    role: "mitm",
    secured: true,
    ramGb: 4,
    zone: location === "ash" ? "usa" : "eu",
    internalZone: location,
    serverType: location === "ash" ? "cpx21" : "cx23",
    privateIp: "10.0.0.2",
    hetznerNetworkId: 1,
    saasPublicKey: keys.publicKey,
    saasPrivateKey: keys.privateKey,
  });
}

async function main() {
  const orgs: string[] = [];
  const newOrg = async () => {
    const id = await createThrowawayOrg("coupon-zone");
    orgs.push(id);
    return id;
  };
  try {
    await check("3-month offer running: a US agent is refused through the real create path, before any machine", async () => {
      const org = await newOrg();
      await onOffer(org, "cc_offer_solo_complete_3m", new Date(Date.now() + 90 * DAY));
      const error = await runCreateAgent(
        { userId: "test-user-coupon-zone", organizationId: org, memberRole: "owner" },
        { name: "Zone test", slug: `zone-${cuid().slice(0, 8)}`, template: "blank", channels: [], location: "ash" },
      ).then(
        () => null,
        (e: unknown) => e,
      );
      assert.ok(error instanceof ORPCError, `expected an ORPCError, got ${String(error)}`);
      assert.equal(error.code, "FORBIDDEN");
      assert.match(error.message, REFUSAL);
      assert.equal((await db.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, org))).length, 0, "a box row was written");
    });

    await check("3-month offer running: an EU city is allowed, and no city sent means an EU one", async () => {
      const org = await newOrg();
      await onOffer(org, "cc_offer_solo_3m", new Date(Date.now() + 90 * DAY));
      assert.equal((await resolvePlacement({ organizationId: org, plan: "starter", location: "hel1" })).location, "hel1");
      assert.equal((await resolvePlacement({ organizationId: org, plan: "starter" })).location, "nbg1");
      await assert.rejects(resolvePlacement({ organizationId: org, plan: "starter", location: "sin" }), (e) => e instanceof PlacementNotAllowed && REFUSAL.test(e.message));
      const allowed = await allowedFor(org, "starter");
      assert.deepEqual(allowed.couponZone?.locations, ["nbg1", "fsn1", "hel1"]);
      // Shown, not hidden: the picker greys the other cities out with the reason.
      assert.ok(allowed.planLocations.includes("ash"));
    });

    await check("after discount_end the limit is gone: the same US agent is allowed", async () => {
      const org = await newOrg();
      const sub = await onOffer(org, "cc_offer_solo_complete_3m", new Date(Date.now() + 90 * DAY));
      await assert.rejects(resolvePlacement({ organizationId: org, plan: "starter", location: "ash" }), PlacementNotAllowed);
      await db.update(subscription).set({ discountEnd: new Date(Date.now() - DAY) }).where(eq(subscription.id, sub));
      assert.equal((await resolvePlacement({ organizationId: org, plan: "starter", location: "ash" })).location, "ash");
      assert.equal((await allowedFor(org, "starter")).couponZone, null);
    });

    await check("a 1-month offer allows any city", async () => {
      const org = await newOrg();
      await onOffer(org, "cc_offer_solo_complete_1m", new Date(Date.now() + 30 * DAY));
      assert.equal((await resolvePlacement({ organizationId: org, plan: "starter", location: "sin" })).location, "sin");
    });

    await check("an organization already in the US during a 3-month offer: the default stays there and is refused with the offer's sentence", async () => {
      const org = await newOrg();
      await firewallIn(org, "ash");
      await onOffer(org, "cc_offer_solo_complete_3m", new Date(Date.now() + 90 * DAY));
      await assert.rejects(resolvePlacement({ organizationId: org, plan: "starter" }), (e) => e instanceof PlacementNotAllowed && REFUSAL.test(e.message));
    });

    await check("the brain next to a US firewall is refused during a 3-month offer, before any machine", async () => {
      const org = await newOrg();
      await firewallIn(org, "ash");
      await onOffer(org, "cc_offer_solo_complete_3m", new Date(Date.now() + 90 * DAY));
      let provisioned = false;
      await assert.rejects(
        runCreateBrain(org, { userId: "test-user-coupon-zone", memberRole: "owner" }, { size: "small" }, {
          plan: async () => "starter",
          provision: async () => {
            provisioned = true;
            throw new Error("must not be reached");
          },
        }),
        (e) => e instanceof ORPCError && e.code === "FORBIDDEN" && REFUSAL.test(e.message),
      );
      assert.equal(provisioned, false);
      assert.equal(await db.query.brain.findFirst({ where: eq(brain.organizationId, org) }), undefined, "a brain row was claimed");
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
