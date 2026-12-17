/**
 * DB-backed test for what the Open buttons mint (docs/plans/browser-enrollment.md): an open intent
 * signed with the org FIREWALL row's key, never a ticket the box would accept from the control
 * plane. It says which box, who, what they may do there and where to land; the firewall turns it
 * into the box's ticket. A box or firewall that cannot do that is told to update, and a firewall that
 * stopped reporting pauses sign-ins.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/open-agent.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { call, ORPCError } from "@orpc/server";
import { eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import type { MemberRole } from "@/lib/permissions";
import { generateEd25519Keypair, verifyJwt } from "./crypto";
import { vmRouter } from "@/app/(vm)/rpc/vm.rpc";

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

/**
 * Better Auth signs its session cookie, so a test process cannot mint one; the lookup is stubbed.
 * The role it reports is the whole subject here, and the procedure reads it the same way in
 * production.
 */
let acting: MemberRole | null = null;
(auth.api as any).getSession = async () =>
  acting
    ? {
        user: { id: "test-open-agent-user", email: "open@example.test", name: "Open" },
        session: { id: "test-session", userId: "test-open-agent-user", activeOrganizationId: ORG, activeTeamId: null },
        memberRole: acting,
        teamIds: [],
      }
    : null;

const ctx = { context: { headers: new Headers() } };
const agentKeys = generateEd25519Keypair();
const fwKeys = generateEd25519Keypair();
const id = cuid();
const fwId = cuid();

type Proc = "openAgent" | "openAgentFiles" | "openAgentBrowser" | "openAgentLogs" | "openAgentWhatsapp";

/** The intent's claims, read with the public half of the FIREWALL row's key. */
async function intentFor(procedure: Proc, role: MemberRole = "owner") {
  acting = role;
  const { url } = await call(vmRouter[procedure], { id }, ctx);
  const u = new URL(url);
  assert.equal(u.pathname, "/__cc/open", url);
  const token = decodeURIComponent(u.hash.replace(/^#i=/, ""));
  // The agent's own key cannot verify it: nothing the control plane signs with a box's key opens it.
  await assert.rejects(() => verifyJwt(token, agentKeys.publicKey));
  return verifyJwt<Record<string, unknown>>(token, fwKeys.publicKey);
}

async function refused(procedure: Proc, pattern: RegExp, code = "PRECONDITION_FAILED") {
  acting = "owner";
  await assert.rejects(
    () => call(vmRouter[procedure], { id }, ctx),
    (e: unknown) => e instanceof ORPCError && e.code === code && pattern.test(e.message),
  );
}

const ALL = { agent: null, release: null, openclaw: "2026.9.7", features: ["open_v1", "logs_page", "whatsapp_page"] };
const access = (over: Record<string, unknown> = {}) => ({
  at: new Date().toISOString(), open: true, logs: true, whatsapp: true, origin: "https://fw.example", freeWindow: false, pending: null, devices: [], deviceCount: 0, ...over,
});

async function main() {
  ORG = await createThrowawayOrg("open-agent");
  await db.insert(vm).values([
    {
      id, organizationId: ORG, name: `open-${cuid().slice(0, 6)}`, provider: "hetzner", status: "running",
      role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23",
      saasPrivateKey: agentKeys.privateKey, saasPublicKey: agentKeys.publicKey, software: ALL,
    },
    {
      id: fwId, organizationId: ORG, name: `mitm-${cuid().slice(0, 6)}`, provider: "hetzner", status: "running",
      role: "mitm", secured: true, ramGb: 4, zone: "eu", serverType: "cx23",
      saasPrivateKey: fwKeys.privateKey, saasPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: access(),
    },
  ]);

  await check("Open is an intent signed with the firewall row's key, with who, where and what they may do", async () => {
    const claims = await intentFor("openAgent", "admin");
    assert.equal(claims.purpose, "open-intent");
    assert.equal(claims.orgId, ORG);
    assert.equal(claims.vmId, id);
    assert.equal(claims.userId, "test-open-agent-user");
    assert.equal(claims.email, "open@example.test");
    assert.equal(claims.canWrite, true);
    assert.equal(claims.next, "chat");
    assert.ok(typeof claims.jti === "string");
    assert.ok((claims.exp as number) - Date.now() / 1000 <= 61);
  });

  await check("a member's intent says canWrite false; an owner's true", async () => {
    assert.equal((await intentFor("openAgent", "member")).canWrite, false);
    assert.equal((await intentFor("openAgent", "owner")).canWrite, true);
  });

  await check("Files, Screen and Logs say where to land", async () => {
    assert.equal((await intentFor("openAgentFiles")).next, "files");
    assert.equal((await intentFor("openAgentBrowser")).next, "screen");
    assert.equal((await intentFor("openAgentLogs", "member")).next, "logs");
  });

  await check("the WhatsApp code: owners and admins get an intent, a member is refused", async () => {
    assert.equal((await intentFor("openAgentWhatsapp", "admin")).next, "whatsapp");
    acting = "member";
    await assert.rejects(
      () => call(vmRouter.openAgentWhatsapp, { id }, ctx),
      (e: unknown) => e instanceof ORPCError && e.code === "FORBIDDEN",
    );
  });

  await check("an agent that has not said open_v1 is told to update, never given another way in", async () => {
    await db.update(vm).set({ software: { ...ALL, features: ["logs_page"] } }).where(eq(vm.id, id));
    // The box is asked once before the answer (fetch fails here: no such host), then refused.
    await refused("openAgent", /Update this agent/);
    await db.update(vm).set({ software: ALL }).where(eq(vm.id, id));
  });

  await check("a stale record is checked with the box once before anyone is told to update", async () => {
    await db.update(vm).set({ software: { ...ALL, features: [] } }).where(eq(vm.id, id));
    const realFetch = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/__cc/agent/status")) {
        asked++;
        return new Response(JSON.stringify({ active: true, status: "active", software: ALL }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return realFetch(input as never, init);
    }) as typeof globalThis.fetch;
    try {
      assert.equal((await intentFor("openAgent")).next, "chat");
      assert.equal(asked, 1);
      const row = await db.query.vm.findFirst({ where: eq(vm.id, id) });
      assert.deepEqual(row?.software?.features, ALL.features, "and what it said is recorded");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  await check("an agent without the log page is told to update for Logs, and still opens", async () => {
    await db.update(vm).set({ software: { ...ALL, features: ["open_v1"] } }).where(eq(vm.id, id));
    await refused("openAgentLogs", /Update this agent/);
    await refused("openAgentWhatsapp", /Update this agent/);
    assert.equal((await intentFor("openAgent")).next, "chat");
    await db.update(vm).set({ software: ALL }).where(eq(vm.id, id));
  });

  await check("a firewall that does not take Opens, or not Logs or the WhatsApp code yet, is told to update", async () => {
    await db.update(vm).set({ access: access({ open: false }) }).where(eq(vm.id, fwId));
    await refused("openAgent", /Update your firewall/);
    await db.update(vm).set({ access: access({ logs: undefined, whatsapp: undefined }) }).where(eq(vm.id, fwId));
    await refused("openAgentLogs", /Update your firewall/);
    await refused("openAgentWhatsapp", /Update your firewall/);
    assert.equal((await intentFor("openAgent")).next, "chat");
    await db.update(vm).set({ access: access() }).where(eq(vm.id, fwId));
  });

  await check("a firewall that stopped reporting pauses sign-ins", async () => {
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }).where(eq(vm.id, fwId));
    await refused("openAgent", /isn't answering/, "SERVICE_UNAVAILABLE");
    await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, fwId));
  });

  await check("an agent with no firewall cannot be opened at all", async () => {
    await db.update(vm).set({ secured: false }).where(eq(vm.id, id));
    await refused("openAgent", /no firewall/);
    await db.update(vm).set({ secured: true }).where(eq(vm.id, id));
  });

  await check("a session with no role in the organisation gets nothing", async () => {
    acting = null;
    await assert.rejects(
      () => call(vmRouter.openAgent, { id }, ctx),
      (e: unknown) => e instanceof ORPCError && e.code === "UNAUTHORIZED",
    );
  });

  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `💥 ${fails} failed` : "🎉 open-agent tests passed");
  process.exit(fails);
}

void main();
