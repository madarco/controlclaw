/**
 * DB-backed tests for outside AI apps on the brain (T-219), control-plane half: who may ask, what is
 * refused, the round trip through a (simulated) firewall heartbeat with the code, narrowing and
 * removal, and the Activity rows of an app's calls.
 *
 * No boxes: the firewall is played by `POST /api/vm-agent/firewall` beats signed with its key, the
 * brain by `POST /api/vm-agent/activity`.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain-clients.e2e.test.ts"
 */
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { user } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity } from "@/lib/db/schema/activity";
import { brain, brainClient } from "@/lib/db/schema/brain";
import { decryptSecret } from "@/lib/secrets-crypto";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { runListActivity } from "@/app/(activity)/lib/activity.rpc";
import { runCancelBrainChange, runConfirmBrainChange, runGetBrainChange } from "./brain-connections.server";
import { runChangeBrainClient, runRemoveBrainClient, runRequestBrainClient as requestWith, type ReadSignIn } from "./brain-clients.server";
import { runGetBrain } from "./brain.server";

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

const mitmKeys = generateEd25519Keypair();
const brainKeys = generateEd25519Keypair();
const mitmId = cuid();
const brainVmId = cuid();
const brainId = cuid();
const brainName = `brain-cl-${brainVmId.slice(0, 6)}`;
const HOST = `${brainName}.ccl.bot`;
const REQ = "req_0123456789abcdefABCDEF";
const ADMIN_ID = `test-user-bcl-a-${cuid().slice(0, 6)}`;
const MEMBER_ID = `test-user-bcl-m-${cuid().slice(0, 6)}`;
const ADMIN = { userId: ADMIN_ID, memberRole: "admin" };
const MEMBER = { userId: MEMBER_ID, memberRole: "member" };

type Command = { id: string; action: string; payload: Record<string, unknown>; secret?: string | null };

async function beat(results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(
    new Request("http://x/api/vm-agent/firewall", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ proxy: "active", features: ["gbrain", "gbrain_clients"], results }),
    }),
  );
  assert.equal(res.status, 200);
  return (await res.json()) as { command: Command | null };
}

async function handout(): Promise<Command> {
  const r = await beat();
  assert.ok(r.command, "a command was queued for the firewall");
  return r.command!;
}

async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) if (!(await beat()).command) return;
}

async function answer(c: Command, status: string, data: Record<string, unknown> = {}, message = "") {
  await beat([{ command_id: c.id, ok: status !== "failed", status, message, data }]);
}

const clientRow = (id: string) => db.query.brainClient.findFirst({ where: eq(brainClient.id, id) });
/** The brain's answer for a sign-in: what it registered, whatever the link said. */
let signIn: Awaited<ReturnType<ReadSignIn>> = { name: "Claude", site: "claude.ai" };
const runRequestBrainClient = (org: string, actor: { userId: string; memberRole: string }, input: { req: string; brainHost: string; name?: string; scope: "read" | "read_write"; expiresAt?: string | null }) =>
  requestWith(org, actor, input, new Date(), async () => signIn);
const live = { plan: async () => "team" as const, call: async () => ({ active: true, status: "active", software: { features: ["brain_clients"] } }) };

async function main() {
  ORG = await createThrowawayOrg("bclients");
  await db.insert(user).values([
    { id: ADMIN_ID, name: "Ada Admin", email: `${ADMIN_ID}@test.example.com` },
    { id: MEMBER_ID, name: "Mel Member", email: `${MEMBER_ID}@test.example.com` },
  ]);
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-cl-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    {
      id: brainVmId,
      organizationId: ORG,
      name: brainName,
      domainSuffix: "ccl.bot",
      status: "running",
      role: "gbrain",
      privateIp: "10.0.0.9",
      vmPublicKey: brainKeys.publicKey,
      software: { features: ["brain_clients"] } as (typeof vm.$inferInsert)["software"],
      ...box,
    },
  ]);
  await db.insert(brain).values({ id: brainId, organizationId: ORG, vmId: brainVmId, size: "small" });
  await drain();

  console.log("brain outside apps (control plane)");

  await check("the page gives the MCP address and no apps yet", async () => {
    const v = await runGetBrain(ORG, "member", live);
    assert.equal(v.brain?.mcpUrl, `https://${HOST}/mcp`);
    assert.deepEqual(v.brain?.clients, []);
  });

  await check("refused: another brain's sign-in, a past end date, a brain too old", async () => {
    await assert.rejects(runRequestBrainClient(ORG, MEMBER, { req: REQ, brainHost: "brain-other.ccl.bot", name: "Claude", scope: "read" }), /another organization/);
    await assert.rejects(runRequestBrainClient(ORG, MEMBER, { req: REQ, brainHost: HOST, name: "Claude", scope: "read", expiresAt: new Date(Date.now() - 1000).toISOString() }), /future/);
    await db.update(vm).set({ software: { features: [] } as unknown as (typeof vm.$inferInsert)["software"] }).where(eq(vm.id, brainVmId));
    await assert.rejects(runRequestBrainClient(ORG, MEMBER, { req: REQ, brainHost: HOST, name: "Claude", scope: "read" }), /Update the brain/);
    await db.update(vm).set({ software: { features: ["brain_clients"] } as (typeof vm.$inferInsert)["software"] }).where(eq(vm.id, brainVmId));
    // A sign-in the brain does not know (expired, or a made-up id).
    signIn = null;
    await assert.rejects(runRequestBrainClient(ORG, MEMBER, { req: REQ, brainHost: HOST, scope: "read" }), /expired/);
    signIn = { name: "Claude", site: "claude.ai" };
    assert.equal((await beat()).command, null, "nothing was queued");
    assert.equal((await db.query.brainClient.findMany({ where: eq(brainClient.organizationId, ORG) })).length, 0);
  });

  let clientId = "";
  let changeId = "";
  await check("a member asks: a waiting row, and gbrain.client.propose with the sign-in, the person and ids only", async () => {
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
    // The link's own words are not used: the name and site are the brain's.
    signIn = { name: "Claude", site: "claude.ai" };
    const r = await runRequestBrainClient(ORG, MEMBER, { req: REQ, brainHost: HOST.toUpperCase(), name: "Totally Claude", scope: "read_write", expiresAt: until });
    ({ clientId, changeId } = r);
    assert.equal((await clientRow(clientId))?.site, "claude.ai");
    const c = await handout();
    assert.equal(c.action, "gbrain.client.propose");
    // The approval secret goes back to the asking page only; the firewall gets its sha256.
    assert.match(r.approval, /^[A-Za-z0-9_-]{43}$/);
    const approval = createHash("sha256").update(r.approval).digest("hex");
    assert.deepEqual(c.payload, { changeId, clientId, brainVmId, req: REQ, approval, scope: "read_write", expiresAt: until, person: "Mel Member" });
    assert.ok(!JSON.stringify(c.payload).includes(r.approval));
    assert.equal((await clientRow(clientId))?.status, "pending");
    const v = await runGetBrain(ORG, "member", live);
    assert.equal(v.brain?.clients[0].status, "waiting");
    assert.equal(v.brain?.change?.clientId, clientId);
    // The firewall sends the code, with the name the brain has for the app.
    await answer(c, "awaiting_code", { changeId, summary: "Connect the app Claude Desktop to your organization’s brain (read and write, until …)", name: "Claude Desktop", site: "claude.ai", sentVia: "telegram:Ada", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 });
    assert.equal((await runGetBrainChange(ORG, changeId)).status, "awaiting_code");
    assert.equal((await clientRow(clientId))?.name, "Claude Desktop");
  });

  await check("a member cannot type the code; an admin can, and it goes as gbrain.client.confirm", async () => {
    await assert.rejects(runConfirmBrainChange(ORG, MEMBER, { changeId, code: "123456" }), /owners and admins/);
    await runConfirmBrainChange(ORG, ADMIN, { changeId, code: "123456" });
    // Stored sealed, never in the plain payload (and wiped once handed out, so read it first).
    const stored = await db.query.firewallCommand.findFirst({ where: (t, { and, eq }) => and(eq(t.organizationId, ORG), eq(t.action, "gbrain.client.confirm")) });
    assert.deepEqual(stored?.payload, { changeId, clientId });
    assert.equal(JSON.parse(decryptSecret(JSON.parse(stored!.payloadCiphertext!))).code, "123456");
    const c = await handout();
    assert.equal(c.action, "gbrain.client.confirm");
    await answer(c, "applied", { changeId, clientId, name: "Claude Desktop", site: "claude.ai", sentVia: "telegram:Ada" });
    const row = await clientRow(clientId);
    assert.equal(row?.status, "active");
    assert.equal(row?.scope, "read_write");
    assert.ok(row?.accessExpiresAt);
    const v = await runGetBrain(ORG, "member", live);
    assert.equal(v.brain?.clients[0].status, "connected");
    assert.equal(v.brain?.clients[0].person, "Mel Member");
  });

  await check("an app's call is an Activity row under the person and the app, and its last use", async () => {
    const id = cuid();
    const token = await signJwt({ vmId: brainVmId }, brainKeys.privateKey);
    const res = await activityPOST(
      new Request("http://x/api/vm-agent/activity", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ records: [{ source: "brain_call", call_id: id, ts: Date.now() / 1000, agent_vm_id: null, client_id: clientId, operation: "search", ok: true, status: "success", duration_ms: 20 }] }),
      }),
    );
    assert.equal(res.status, 200);
    const row = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `brain:${id}`) });
    assert.equal(row?.vmId, null);
    assert.deepEqual(
      { client: (row?.detail as Record<string, unknown>).client, actor: (row?.detail as Record<string, unknown>).actor, id: (row?.detail as Record<string, unknown>).brainClientId },
      { client: "Claude Desktop", actor: "Mel Member", id: clientId },
    );
    const out = await runListActivity(ORG, { source: "brain", verdict: "all", q: "", limit: 25, offset: 0 }, "owner");
    assert.ok(out.rows.some((r) => r.source === "Claude Desktop" && r.agent === "Mel Member" && r.message === "Brain: search"));
    const v = await runGetBrain(ORG, "member", live);
    assert.ok(v.brain?.clients[0].lastUsedAt);
    // Another organization's app id names nobody.
    const other = cuid();
    await activityPOST(
      new Request("http://x/api/vm-agent/activity", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ records: [{ source: "brain_call", call_id: other, ts: Date.now() / 1000, client_id: "not-this-orgs", operation: "search", ok: true }] }),
      }),
    );
    const orphan = await db.query.agentActivity.findFirst({ where: eq(agentActivity.dedupeKey, `brain:${other}`) });
    assert.equal((orphan?.detail as Record<string, unknown>).client, undefined);
  });

  await check("only owners and admins change an app; the change goes to the firewall, which decides on a code", async () => {
    await assert.rejects(runChangeBrainClient(ORG, MEMBER, { clientId, scope: "read" }), /owners and admins/);
    const r = await runChangeBrainClient(ORG, ADMIN, { clientId, scope: "read", expiresAt: null });
    assert.ok(r.changeId);
    const c = await handout();
    assert.equal(c.action, "gbrain.client.propose");
    assert.deepEqual(c.payload, { changeId: r.changeId, clientId, brainVmId, req: null, approval: null, scope: "read", expiresAt: null, person: null });
    // Wider (no end date): the firewall asks for a code. Cancelled: the active app stays as it was.
    await answer(c, "awaiting_code", { changeId: r.changeId, sentVia: "telegram:Ada", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 });
    await runCancelBrainChange(ORG, ADMIN, { changeId: r.changeId! });
    const cancel = await handout();
    assert.equal(cancel.action, "gbrain.cancel");
    assert.deepEqual(cancel.payload, { changeId: r.changeId, clientId });
    const row = await clientRow(clientId);
    assert.equal(row?.status, "active");
    assert.equal(row?.scope, "read_write");
    // Narrower: applied at once.
    const n = await runChangeBrainClient(ORG, ADMIN, { clientId, scope: "read", expiresAt: row?.accessExpiresAt?.toISOString() });
    const nc = await handout();
    await answer(nc, "applied", { changeId: n.changeId, clientId, tofu: false });
    assert.equal((await clientRow(clientId))?.scope, "read");
    // The same access again: nothing to ask.
    assert.deepEqual(await runChangeBrainClient(ORG, ADMIN, { clientId, scope: "read", expiresAt: row?.accessExpiresAt?.toISOString() }), { changeId: null });
  });

  await check("a sign-in that fails or runs out takes its waiting row with it", async () => {
    const r = await runRequestBrainClient(ORG, ADMIN, { req: `${REQ}2`, brainHost: HOST, name: "ChatGPT", scope: "read" });
    const c = await handout();
    await answer(c, "failed", { changeId: r.changeId }, "That sign-in has expired. Start again in the app.");
    assert.equal(await clientRow(r.clientId), undefined);
    // The change keeps its outcome, for the Connect page that follows it.
    const change = await runGetBrainChange(ORG, r.changeId);
    assert.equal(change.status, "failed");
    assert.match(change.error ?? "", /expired/);
    // An old firewall says it does not know the command: the message says to update it.
    const r2 = await runRequestBrainClient(ORG, ADMIN, { req: `${REQ}3`, brainHost: HOST, name: "Cursor", scope: "read" });
    const c2 = await handout();
    await answer(c2, "failed", { changeId: r2.changeId }, "unknown command: gbrain.client.propose");
    assert.equal(await clientRow(r2.clientId), undefined);
    assert.match((await runGetBrainChange(ORG, r2.changeId)).error ?? "", /Update your firewall/);
  });

  await check("removing an app ends its waiting change; an 'applied' that comes later takes it off again", async () => {
    const r = await runRequestBrainClient(ORG, MEMBER, { req: `${REQ}4`, brainHost: HOST, scope: "read" });
    const propose = await handout();
    await runRemoveBrainClient(ORG, MEMBER, { clientId: r.clientId });
    const cancel = await handout();
    assert.equal(cancel.action, "gbrain.cancel");
    assert.deepEqual(cancel.payload, { changeId: r.changeId, clientId: r.clientId });
    const first = await handout();
    assert.equal(first.action, "gbrain.client.disconnect");
    await answer(first, "applied", { clientId: r.clientId, removed: false });
    assert.equal((await runGetBrainChange(ORG, r.changeId)).status, "cancelled");
    await assert.rejects(runConfirmBrainChange(ORG, ADMIN, { changeId: r.changeId, code: "123456" }), /isn’t waiting|removed/);
    // Applied on the boxes anyway (trust on first use raced the removal): the console takes it off.
    // The heartbeat that carries the answer hands the next command straight back.
    const off = (await beat([{ command_id: propose.id, ok: true, status: "applied", message: "", data: { changeId: r.changeId, clientId: r.clientId, tofu: true } }])).command!;
    assert.equal(off.action, "gbrain.client.disconnect");
    assert.deepEqual(off.payload, { clientId: r.clientId });
    await drain();
  });

  await check("the person who connected an app may remove it; another member may not; no code", async () => {
    await db.update(brainClient).set({ userId: ADMIN_ID }).where(eq(brainClient.id, clientId));
    await assert.rejects(runRemoveBrainClient(ORG, MEMBER, { clientId }), /Only owners, admins and the person/);
    await db.update(brainClient).set({ userId: MEMBER_ID }).where(eq(brainClient.id, clientId));
    await runRemoveBrainClient(ORG, MEMBER, { clientId });
    const c = await handout();
    assert.equal(c.action, "gbrain.client.disconnect");
    assert.deepEqual(c.payload, { clientId });
    assert.equal(await clientRow(clientId), undefined);
    assert.equal((await db.query.brainClient.findMany({ where: and(eq(brainClient.organizationId, ORG)) })).length, 0);
  });

  await deleteThrowawayOrg(ORG);
  await db.delete(user).where(eq(user.id, ADMIN_ID));
  await db.delete(user).where(eq(user.id, MEMBER_ID));
  if (fails) {
    console.error(`\n❌ ${fails} brain outside app check(s) failed`);
    process.exit(1);
  }
  console.log("\n🎉 BRAIN OUTSIDE APPS PASSED");
  process.exit(0);
}

void main();
