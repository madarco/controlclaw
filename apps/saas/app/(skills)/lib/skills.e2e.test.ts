import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { event } from "@/lib/db/schema/events";
import { BUILTIN_SKILLS } from "./builtin-skills.generated";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { runAgentSkills, runSetSkillEnabled } from "./skills.server";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(skills)/lib/skills.e2e.test.ts" */

const keys = generateEd25519Keypair();
const owner = { userId: cuid(), memberRole: "owner" };
const admin = { userId: cuid(), memberRole: "admin" };
const member = { userId: cuid(), memberRole: "member" };
let org = "";
let other = "";
const realFetch = globalThis.fetch;

const HASH = BUILTIN_SKILLS["apify-scraping"]!;
const REPORT = {
  at: new Date().toISOString(),
  truncated: false,
  skills: [
    { name: "apify-scraping", where: "managed", enabled: true, eligible: true, missing: [], installed: { source: "controlclaw", id: "apify-scraping", version: null, hash: HASH }, currentHash: HASH },
    // Says it is ours, and is not: listed with the agent's own.
    { name: "google-login-helper", where: "managed", enabled: true, eligible: true, missing: [], installed: { source: "controlclaw", id: "google-login-helper", version: null, hash: "b".repeat(64) }, currentHash: "b".repeat(64) },
    { name: "weather", where: "openclaw", enabled: true, eligible: true, missing: [] },
    { name: "<script>alert(1)</script>", where: "openclaw", enabled: true, eligible: true, missing: [] },
  ],
};

async function main() {
  org = await createThrowawayOrg("skills");
  other = await createThrowawayOrg("skills-other");
  const agentId = cuid();
  await db.insert(vm).values({
    id: agentId,
    organizationId: org,
    provider: "hetzner",
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    secured: true,
    name: `skills-agent-${agentId}`,
    role: "openclaw",
    status: "off",
    saasPrivateKey: keys.privateKey,
  });

  // An agent that is not running is not asked.
  const calls: Array<{ url: string; method: string; body: unknown; auth: string }> = [];
  let answer: () => Response = () => Response.json(REPORT);
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null, auth: String((init?.headers as Record<string, string>)?.Authorization ?? "") });
    return answer();
  }) as typeof fetch;

  const off = await runAgentSkills(org, owner, agentId);
  assert.deepEqual([off.status, off.canManage, off.groups.flatMap((g) => g.skills).length, calls.length], ["off", true, 0, 0]);
  await assert.rejects(() => runSetSkillEnabled(org, owner, { vmId: agentId, name: "weather", enabled: false }), /isn’t running/);
  console.log("  ✅ an agent that is off is not asked, and nothing can be switched on it");

  await db.update(vm).set({ status: "running" }).where(eq(vm.id, agentId));
  const view = await runAgentSkills(org, member, agentId);
  assert.equal(view.status, "ok");
  assert.equal(view.canManage, false);
  assert.deepEqual(view.groups.map((g) => [g.id, g.skills.map((s) => s.name)]), [["controlclaw", ["apify-scraping"]], ["organization", []], ["agent", ["google-login-helper"]], ["openclaw", ["weather"]]]);
  assert.equal(view.groups[0]!.skills[0]!.changed, false);
  assert.match(calls[0]!.url, /\/__cc\/agent\/skills$/);
  assert.match(calls[0]!.auth, /^Bearer ey/);
  console.log("  ✅ a member reads the list, with what the agent sent checked");

  // The agent's template carries a skill: listed as the organization's by the hash the console holds.
  const carried = { id: "org-abcdefgh1", description: null, hash: "h", steps: [{ id: "style", kind: "openclaw.skill", title: null, needs: [], skill: { name: "google-login-helper", from: "files/skills/google-login-helper", enabled: true, hash: "b".repeat(64), scripts: [] } }] };
  await db.insert(vmConfig).values({ id: cuid(), vmId: agentId, metadata: { template: carried.id, templateSnapshots: { [carried.id]: { name: "Sales", hash: "h", template: carried } } } });
  const withTemplate = await runAgentSkills(org, member, agentId);
  assert.deepEqual(withTemplate.groups.map((g) => g.skills.map((s) => `${s.name}:${s.changed}`)), [["apify-scraping:false"], ["google-login-helper:false"], [], ["weather:false"]]);
  // A template cannot make a skill of its own count as one of ControlClaw's, or the other way round.
  carried.steps[0]!.skill.name = "apify-scraping";
  await db.update(vmConfig).set({ metadata: { template: carried.id, templateSnapshots: { [carried.id]: { name: "Sales", hash: "h", template: carried } } } }).where(eq(vmConfig.vmId, agentId));
  assert.deepEqual((await runAgentSkills(org, member, agentId)).groups.map((g) => g.skills.map((s) => `${s.name}:${s.changed}`)), [["apify-scraping:false"], [], ["google-login-helper:false"], ["weather:false"]]);
  console.log("  ✅ a skill the agent's template carries is the organization's, by the console's own hash");

  await assert.rejects(() => runAgentSkills(other, owner, agentId), /not found/i);
  await assert.rejects(() => runSetSkillEnabled(other, owner, { vmId: agentId, name: "weather", enabled: false }), /not found/i);
  const before = calls.length;
  await assert.rejects(() => runSetSkillEnabled(org, member, { vmId: agentId, name: "weather", enabled: false }), /owners and admins/);
  assert.equal(calls.length, before);
  console.log("  ✅ scoped to the organization, and a member cannot switch a skill");

  answer = () => Response.json({ ok: true });
  for (const actor of [owner, admin]) assert.deepEqual(await runSetSkillEnabled(org, actor, { vmId: agentId, name: "weather", enabled: false }), { ok: true });
  answer = () => Response.json(REPORT);
  // Who switched is on the console's own record, with the skill and the agent.
  const switched = await db.query.event.findMany({ where: eq(event.organizationId, org) });
  assert.deepEqual(switched.filter((e) => e.type === "skill.switched").map((e) => [e.actorUserId, (e.payload as { skill: string; enabled: boolean }).skill, (e.payload as { enabled: boolean }).enabled]).sort(), [[admin.userId, "weather", false], [owner.userId, "weather", false]].sort());
  const post = calls[calls.length - 1]!;
  assert.deepEqual([post.method, post.body], ["POST", { name: "weather", enabled: false }]);
  assert.match(post.url, /\/__cc\/agent\/skills\/enabled$/);
  console.log("  ✅ an owner or admin switches a skill through the agent");

  // What the agent can answer instead of a report.
  answer = () => new Response("no", { status: 404 });
  assert.equal((await runAgentSkills(org, owner, agentId)).status, "old");
  await assert.rejects(() => runSetSkillEnabled(org, owner, { vmId: agentId, name: "gone", enabled: false }), /no longer has that skill/);
  answer = () => new Response("bad gateway", { status: 502 });
  assert.equal((await runAgentSkills(org, owner, agentId)).status, "unreachable");
  await assert.rejects(() => runSetSkillEnabled(org, owner, { vmId: agentId, name: "weather", enabled: true }), /didn’t apply the change/);
  answer = () => Response.json({ hello: "world" });
  assert.equal((await runAgentSkills(org, owner, agentId)).status, "unreachable");
  console.log("  ✅ an old agent, one that is down, and an answer that is not a report are each said as such");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    globalThis.fetch = realFetch;
    if (org) await deleteThrowawayOrg(org);
    if (other) await deleteThrowawayOrg(other);
    await pool.end();
  });
