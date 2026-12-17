/**
 * DB-backed tests: Activity search and run titles. A run's title is the first line of what a person
 * asked an agent, for owners and admins only (viewAgentRequestText). A member's search must not find
 * a run by a word that is only in its title; an owner's or admin's does. The rows never carry it.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(activity)/lib/activity-search-roles.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { createRouterClient } from "@orpc/server";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { agentActivity } from "@/lib/db/schema/activity";
import { user, member } from "@/lib/db/schema/auth";
import { eq } from "drizzle-orm";
import { router } from "@/lib/orpc.router";
import type { MemberRole } from "@/lib/permissions";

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

const TITLE = "Book the cheapest flight to Lisbon";
const USER = `test-actsearch-${cuid().slice(0, 8)}`;
let ORG = "";

const client = (memberRole: MemberRole) =>
  createRouterClient(router, {
    context: {
      headers: new Headers(),
      principal: { kind: "user" as const, userId: USER, organizationId: ORG, memberRole, teamIds: [], scopes: ["cc:read"], clientId: "test" },
    },
  });
const search = (memberRole: MemberRole, q: string) => client(memberRole).activity.listActivity({ source: "runs", verdict: "all", q, limit: 25, offset: 0 });

async function main() {
  ORG = await createThrowawayOrg("actsearch");
  await db.insert(user).values({ id: USER, name: "Reader", email: `${USER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: USER, role: "member", createdAt: new Date() });
  const at = new Date(Date.now() - 10 * 60_000);
  await db.insert(agentActivity).values({
    id: cuid(),
    organizationId: ORG,
    vmId: null,
    source: "agent_run",
    status: "succeeded",
    occurredAt: at,
    startedAt: at,
    summary: "run · main",
    detail: { runId: "r1", sessionKey: "agent:main:telegram", trigger: "user", title: TITLE, agentId: "main" },
    dedupeKey: `run:${cuid()}`,
  });

  console.log("activity search: run titles for owners and admins only");

  for (const role of ["owner", "admin"] as const) {
    await check(`${role}: a word only in the title finds the run`, async () => {
      const res = await search(role, "lisbon");
      assert.equal(res.total, 1);
      assert.equal(res.rows.length, 1);
    });
  }

  await check("member: a word only in the title finds nothing, and the counts say so", async () => {
    const res = await search("member", "lisbon");
    assert.equal(res.total, 0);
    assert.equal(res.rows.length, 0);
    assert.equal(res.counts.all, 0);
  });

  await check("member: the rest of the detail is still searched", async () => {
    const res = await search("member", "telegram");
    assert.equal(res.total, 1);
  });

  await check("no role gets the title in the rows", async () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const res = await search(role, "");
      assert.equal(res.rows.length, 1);
      assert.ok(!JSON.stringify(res.rows).includes("Lisbon"), `${role} got the title`);
    }
  });

  if (fails) throw new Error(`${fails} check(s) failed`);
}

main()
  .then(() => console.log("activity search roles e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (ORG) await deleteThrowawayOrg(ORG);
    await db.delete(user).where(eq(user.id, USER));
    await pool.end();
  });
