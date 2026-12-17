/**
 * DB-backed test: the brain's own site rules cannot be changed through the egress RPCs, while a rule
 * someone scoped to the brain themselves stays theirs.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/brain-rules.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { call, ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { egressRule } from "@/lib/db/schema/mitm";
import type { MemberRole } from "@/lib/permissions";
import { brainEgressRules } from "@/app/(vm)/lib/provisioning";
import { egressRouter } from "./egress.rpc";
import { BRAIN_RULE_PRIORITY_ALLOW } from "./brain-rules";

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

// Better Auth signs its session cookie, so the lookup is stubbed; the procedures read it the same way.
const acting: MemberRole = "owner";
(auth.api as any).getSession = async () => ({
  user: { id: "test-brain-rules-user", email: "brain-rules@example.test", name: "Brain rules" },
  session: { id: "test-session", userId: "test-brain-rules-user", activeOrganizationId: ORG, activeTeamId: null },
  memberRole: acting,
  teamIds: [],
});
const ctx = { context: { headers: new Headers() } };

const brainId = cuid();
const agentId = cuid();

const locked = (e: unknown) => e instanceof ORPCError && e.code === "FORBIDDEN" && /managed by ControlClaw/.test(e.message);

async function main() {
  ORG = await createThrowawayOrg("brain-rules");
  const box = { provider: "hetzner", status: "running", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
  await db.insert(vm).values([
    { id: brainId, organizationId: ORG, name: `brain-${brainId.slice(0, 6)}`, role: "gbrain", ...box },
    { id: agentId, organizationId: ORG, name: `agent-${agentId.slice(0, 6)}`, role: "openclaw", ...box },
  ]);
  const seeded = brainEgressRules(ORG, brainId);
  await db.insert(egressRule).values(seeded);
  const allow = seeded.find((r) => r.effect === "allow")!.id!;
  const block = seeded.find((r) => r.effect === "block")!.id!;

  await check("a brain-managed rule cannot be edited, turned off, cycled or deleted", async () => {
    await assert.rejects(() => call(egressRouter.updateEgressRule, { id: allow, matchDomain: "*" }, ctx), locked);
    await assert.rejects(() => call(egressRouter.updateEgressRule, { id: block, enabled: false }, ctx), locked);
    await assert.rejects(() => call(egressRouter.cycleEgressRuleEffect, { id: block }, ctx), locked);
    await assert.rejects(() => call(egressRouter.deleteEgressRule, { id: block }, ctx), locked);
    const rows = await db.select().from(egressRule).where(eq(egressRule.vmId, brainId));
    assert.equal(rows.length, seeded.length);
    const b = rows.find((r) => r.id === block)!;
    assert.equal(b.enabled, true);
    assert.equal(b.effect, "block");
    assert.equal(rows.find((r) => r.id === allow)!.matchDomain, seeded.find((r) => r.id === allow)!.matchDomain);
  });

  await check("a new rule on the brain at the reserved negative order is refused", async () => {
    await assert.rejects(() =>
      call(egressRouter.createEgressRule, { name: "Sneak", matchDomain: "*", effect: "allow", vmId: brainId, priority: BRAIN_RULE_PRIORITY_ALLOW }, ctx),
    );
    const rows = await db.select().from(egressRule).where(eq(egressRule.vmId, brainId));
    assert.equal(rows.length, seeded.length);
  });

  await check("a rule the owner scoped to the brain at a normal order is theirs to change and delete", async () => {
    const own = await call(egressRouter.createEgressRule, { name: "Brain: no analytics", matchDomain: "*.segment.io", effect: "block", vmId: brainId, priority: 100 }, ctx);
    assert.equal(own.vmId, brainId);
    const off = await call(egressRouter.updateEgressRule, { id: own.id, enabled: false }, ctx);
    assert.equal(off.enabled, false);
    await call(egressRouter.deleteEgressRule, { id: own.id }, ctx);
  });

  await check("a rule at the brain's order on an agent is not locked", async () => {
    // Only reachable through the database (the schema refuses negative orders), but the lock must
    // follow the box, not the number.
    const id = cuid();
    await db.insert(egressRule).values({ id, organizationId: ORG, vmId: agentId, name: "Agent at -20", matchDomain: "example.com", effect: "allow", priority: BRAIN_RULE_PRIORITY_ALLOW });
    const off = await call(egressRouter.updateEgressRule, { id, enabled: false }, ctx);
    assert.equal(off.enabled, false);
    await call(egressRouter.deleteEgressRule, { id }, ctx);
  });

  await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 brain-rules tests passed");
  process.exit(fails);
}

void main();
