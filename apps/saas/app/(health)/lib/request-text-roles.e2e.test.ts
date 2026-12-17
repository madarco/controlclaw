/**
 * DB-backed tests: what a person asked an agent is for owners and admins only (owner decision,
 * 2026-10-24). A member gets Doing now without the request, and the timeline, the Agents list and
 * the Overview cards without run titles; through the console's procedures and through the MCP tools.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(health)/lib/request-text-roles.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { createRouterClient } from "@orpc/server";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { user, member } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { router } from "@/lib/orpc.router";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import type { MemberRole } from "@/lib/permissions";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { loadAgentLive } from "@/app/(agents)/lib/agent-live.server";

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

const REQUEST = "Book the cheapest flight to Lisbon for my sister";
const TITLE = "Book the cheapest flight to Lisbon";
const AGENT = cuid();
const USER = `test-reqtext-${cuid().slice(0, 8)}`;
let ORG = "";

// The agent's answer to `GET /activity/now`: working on REQUEST. Nothing else is fetched here.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.endsWith("/activity/now")) return realFetch(input, init);
  const now = Date.now();
  return Response.json({ ok: true, now, run: { startedAt: now - 90_000, channel: "telegram", sender: "Marco", request: REQUEST, steps: [{ name: "browser", status: "started", startedAt: now - 30_000 }] } });
}) as typeof fetch;

const principal = (memberRole: MemberRole) => ({ kind: "user" as const, userId: USER, organizationId: ORG, memberRole, teamIds: [], scopes: ["cc:read"], clientId: "test" });
const client = (memberRole: MemberRole) => createRouterClient(router, { context: { headers: new Headers(), principal: principal(memberRole) } });
async function tool(name: string, input: Record<string, unknown>, memberRole: MemberRole) {
  const found = catalog.find((t) => t.name === name);
  assert.ok(found, `no tool ${name}`);
  return (await callTool(found, client(memberRole), found.input.parse(input), { memberRole, organizationId: ORG })) as Record<string, any>;
}

async function main() {
  ORG = await createThrowawayOrg("reqtext");
  await db.insert(user).values({ id: USER, name: "Reader", email: `${USER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: USER, role: "member", createdAt: new Date() });
  await db.insert(vm).values({
    id: AGENT,
    organizationId: ORG,
    name: `reqtext-${AGENT.slice(0, 6)}`,
    domainSuffix: "vm.controlclaw.com",
    role: "openclaw",
    status: "running",
    saasPrivateKey: generateEd25519Keypair().privateKey,
    provider: "hetzner",
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
  });
  const at = new Date(Date.now() - 10 * 60_000);
  await db.insert(agentActivity).values({
    id: cuid(),
    organizationId: ORG,
    vmId: AGENT,
    source: "agent_run",
    status: "started",
    occurredAt: at,
    startedAt: at,
    summary: "agent_run",
    detail: { runId: "r1", sessionKey: "agent:main:main", trigger: "user", title: TITLE },
    dedupeKey: `run:${cuid()}`,
  });

  console.log("request text: owners and admins only");

  for (const role of ["owner", "admin"] as const) {
    await check(`${role}: Doing now has the request, the timeline and the Agents list the title`, async () => {
      const now = await client(role).agentStats.now({ vmId: AGENT });
      assert.equal(now.state, "working");
      assert.equal(now.state === "working" && now.request, REQUEST);
      const timeline = await client(role).agentStats.timeline({ vmId: AGENT });
      assert.equal(timeline.bars.find((b) => b.kind !== "scheduled")?.title, TITLE);
      const live = await client(role).agents.live();
      assert.equal(live.byVm[AGENT]?.doing?.title, TITLE);
    });
  }

  await check("member: Doing now is working, with steps and times, and no request", async () => {
    const now = await client("member").agentStats.now({ vmId: AGENT });
    assert.equal(now.state, "working");
    if (now.state !== "working") return;
    assert.equal(now.request, null);
    assert.equal(now.channel, "telegram");
    assert.equal(now.steps[0]?.name, "browser");
    assert.ok(now.startedAt);
    assert.ok(!JSON.stringify(now).includes("Lisbon"));
  });

  await check("member: the timeline keeps the run and its kind, without its title", async () => {
    const t = await client("member").agentStats.timeline({ vmId: AGENT });
    assert.equal(t.bars.length, 1);
    assert.equal(t.bars[0]!.title, null);
    assert.ok(!JSON.stringify(t).includes("Lisbon"));
  });

  await check("member: the Agents list and the Overview cards say working, without the title", async () => {
    const live = await client("member").agents.live();
    assert.equal(live.byVm[AGENT]?.doing?.kind, "working");
    assert.equal(live.byVm[AGENT]?.doing?.title, null);
    const overview = await loadAgentLive({ organizationId: ORG, vmIds: [AGENT], memberRole: "member" });
    assert.equal(overview.byVm.get(AGENT)?.doing?.title, null);
    assert.equal((await loadAgentLive({ organizationId: ORG, vmIds: [AGENT], memberRole: "admin" })).byVm.get(AGENT)?.doing?.title, TITLE);
  });

  await check("MCP tools: a member gets no request and no titles, an admin gets the titles", async () => {
    for (const name of ["agent_doing_now", "agent_timeline", "agents_live"]) {
      const input = name === "agents_live" ? {} : { vmId: AGENT };
      const asMember = JSON.stringify(await tool(name, input, "member"));
      assert.ok(!asMember.includes("Lisbon"), `${name} leaked the request to a member`);
    }
    // agent_doing_now never carries the request, for anyone.
    assert.ok(!JSON.stringify(await tool("agent_doing_now", { vmId: AGENT }, "admin")).includes("Lisbon"));
    assert.ok(JSON.stringify(await tool("agent_timeline", { vmId: AGENT }, "admin")).includes(TITLE));
    assert.ok(JSON.stringify(await tool("agents_live", {}, "admin")).includes(TITLE));
  });

  if (fails) throw new Error(`${fails} check(s) failed`);
}

main()
  .then(() => console.log("request text roles e2e: ok"))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    globalThis.fetch = realFetch;
    if (ORG) await deleteThrowawayOrg(ORG);
    await db.delete(user).where((await import("drizzle-orm")).eq(user.id, USER));
    await pool.end();
  });
