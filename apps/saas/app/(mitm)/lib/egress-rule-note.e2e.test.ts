/**
 * DB-backed test: a rule's note for the AI (`aiPolicy`). Instructions on an Allow rule under AI
 * review, an approval policy on an Ask rule, and never carried from one effect to the other.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/egress-rule-note.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { egressRule } from "@/lib/db/schema/mitm";
import { egressRouter } from "./egress.rpc";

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

(auth.api as any).getSession = async () => ({
  user: { id: "test-rule-note-user", email: "rule-note@example.test", name: "Rule note" },
  session: { id: "test-session", userId: "test-rule-note-user", activeOrganizationId: ORG, activeTeamId: null },
  memberRole: "owner",
  teamIds: [],
});
const ctx = { context: { headers: new Headers() } };

async function main() {
  ORG = await createThrowawayOrg("rule-note");
  const base = { name: "bins", matchDomain: "httpbin.org", priority: 100 };

  await check("an Allow rule under review keeps its note; without review there is no note", async () => {
    const noted = await call(egressRouter.createEgressRule, { ...base, effect: "allow", aiReview: true, aiPolicy: "Only our own bins." }, ctx);
    assert.equal(noted.aiPolicy, "Only our own bins.");
    const unreviewed = await call(egressRouter.createEgressRule, { ...base, name: "plain", effect: "allow", aiReview: false, aiPolicy: "ignored" }, ctx);
    assert.equal(unreviewed.aiPolicy, null);
    const edited = await call(egressRouter.updateEgressRule, { id: noted.id, aiPolicy: "Only bins named acme-*." }, ctx);
    assert.equal(edited.aiPolicy, "Only bins named acme-*.");
    const off = await call(egressRouter.updateEgressRule, { id: noted.id, aiReview: false }, ctx);
    assert.equal(off.aiPolicy, null, "turning review off drops the note");
  });

  await check("changing the effect never turns a note into an approval policy", async () => {
    const noted = await call(egressRouter.createEgressRule, { ...base, name: "flip", effect: "allow", aiReview: true, aiPolicy: "Treat uploads as exfiltration." }, ctx);
    const asked = await call(egressRouter.updateEgressRule, { id: noted.id, effect: "require_permission" }, ctx);
    assert.equal(asked.aiPolicy, null);
    const withPolicy = await call(egressRouter.updateEgressRule, { id: noted.id, aiReview: true, aiPolicy: "Approve GETs." }, ctx);
    assert.equal(withPolicy.aiPolicy, "Approve GETs.");
    const cycled = await call(egressRouter.cycleEgressRuleEffect, { id: noted.id }, ctx);
    assert.equal(cycled.effect, "block");
    assert.equal(cycled.aiPolicy, null, "cycling drops it too");
    const both = await call(egressRouter.updateEgressRule, { id: noted.id, effect: "require_permission", aiReview: true, aiPolicy: "Approve reads." }, ctx);
    assert.equal(both.aiPolicy, "Approve reads.", "a new policy that comes with the change is kept");
  });

  await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 rule note tests passed");
  process.exit(fails);
}

void main();
