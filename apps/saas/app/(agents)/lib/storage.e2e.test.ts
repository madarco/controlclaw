import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { vmResize } from "@/lib/db/schema/vm-resize";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { runGetStorage, runGrowStorage } from "./storage.server";

/** Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(agents)/lib/storage.e2e.test.ts" */

const keys = generateEd25519Keypair();
const owner = { userId: cuid(), memberRole: "owner" };
const admin = { userId: cuid(), memberRole: "admin" };
const member = { userId: cuid(), memberRole: "member" };
let org = "";
let other = "";
const realFetch = globalThis.fetch;

const size = (over: Record<string, unknown> = {}) => ({
  present: true, mounted: true, sizeGb: 20, maxGb: 53, reserveGb: 10, diskBytes: 80279486464, systemUsedBytes: 11.9e9, imageBytes: 5e8, fsBytes: 20.9e9, usedBytes: 17.8e9, freeBytes: 2e9, pending: false, ...over,
});
const NEW = { agent: null, release: null, openclaw: null, features: ["logs_page", "storage_grow"] };

async function main() {
  org = await createThrowawayOrg("storage");
  other = await createThrowawayOrg("storage-other");
  const agentId = cuid();
  const firewallId = cuid();
  const row = { organizationId: org, provider: "hetzner" as const, ramGb: 8, zone: "eu" as const, serverType: "cx33" as const, secured: true, saasPrivateKey: keys.privateKey };
  await db.insert(vm).values([
    { ...row, id: agentId, name: `storage-agent-${agentId}`, role: "openclaw" as const, status: "off" as const, diskState: "none" as const },
    { ...row, id: firewallId, name: `storage-fw-${firewallId}`, role: "mitm" as const, status: "running" as const, diskState: "unlocked" as const, software: NEW },
  ]);

  const calls: Array<{ url: string; method: string; body: unknown; auth: string }> = [];
  let answer: (call: { url: string; method: string }) => Response = () => Response.json(size());
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null, auth: String((init?.headers as Record<string, string>)?.Authorization ?? "") };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  const set = (values: Partial<typeof vm.$inferInsert>) => db.update(vm).set(values).where(eq(vm.id, agentId));

  // What is known without asking the agent, in the order a person would fix it.
  assert.equal((await runGetStorage(org, owner, agentId)).state, "none");
  await set({ diskState: "unlocked" });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "off");
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /is off/);
  await set({ status: "running", diskState: "locked" });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "locked");
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /disk is locked/);
  await set({ diskState: "unlocked" });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "old");
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /Update this agent/);
  assert.equal(calls.length, 0);
  console.log("  ✅ no storage, off, locked and older software are each said as such, and the agent is not asked");

  await set({ software: NEW });
  const view = await runGetStorage(org, member, agentId);
  assert.deepEqual(view, { vmId: agentId, canManage: false, state: "ok", sizeGb: 20, maxGb: 53, usedBytes: 17.8e9, diskBytes: 80279486464, choices: [30, 40, 53], pending: false, busy: null });
  assert.match(calls[0]!.url, /\/__cc\/agent\/storage$/);
  assert.match(calls[0]!.auth, /^Bearer ey/);
  console.log("  ✅ a member reads the sizes and the choices, with the console's own key");

  await assert.rejects(() => runGetStorage(other, owner, agentId), /not found/i);
  await assert.rejects(() => runGrowStorage(other, owner, { vmId: agentId, targetGb: 30 }), /not found/i);
  await assert.rejects(() => runGetStorage(org, owner, firewallId), /not found/i);
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: firewallId, targetGb: 30 }), /not found/i);
  let before = calls.length;
  await assert.rejects(() => runGrowStorage(org, member, { vmId: agentId, targetGb: 30 }), /owners and admins/);
  assert.equal(calls.length, before);
  console.log("  ✅ scoped to the organization and to agents, and a member cannot grow");

  // The grow: read, then one POST with the number, then the Activity line.
  answer = (c) => Response.json(c.method === "POST" ? size({ sizeGb: 40, fsBytes: 42e9 }) : size());
  for (const actor of [owner, admin]) {
    const grown = await runGrowStorage(org, actor, { vmId: agentId, targetGb: 40 });
    assert.deepEqual([grown.state, grown.state === "ok" ? grown.sizeGb : null, grown.state === "ok" ? grown.choices : null], ["ok", 40, [50, 53]]);
  }
  const post = calls[calls.length - 1]!;
  assert.deepEqual([post.method, post.body], ["POST", { targetGb: 40 }]);
  assert.match(post.url, /\/__cc\/agent\/storage\/grow$/);
  const events = (await db.query.event.findMany({ where: eq(event.organizationId, org) })).filter((e) => e.type === "storage.grown");
  assert.deepEqual(events.map((e) => [e.actorUserId, (e.payload as { fromGb: number }).fromGb, (e.payload as { toGb: number }).toGb, (e.payload as { vmId: string }).vmId]).sort(), [[admin.userId, 20, 40, agentId], [owner.userId, 20, 40, agentId]].sort());
  console.log("  ✅ an owner or admin grows it through the agent, and Activity records who and both sizes");

  // The last size the box allows leaves nothing to choose.
  answer = () => Response.json(size({ sizeGb: 53 }));
  const full = await runGetStorage(org, owner, agentId);
  assert.deepEqual([full.state, full.state === "no-room" ? full.choices : null], ["no-room", []]);
  // An interrupted grow is finished by asking for the current size.
  answer = () => Response.json(size({ sizeGb: 30, pending: true }));
  const pending = await runGetStorage(org, owner, agentId);
  assert.deepEqual([pending.state, pending.state === "ok" ? pending.choices : null, pending.state === "ok" ? pending.pending : null], ["ok", [30], true]);
  answer = (c) => Response.json(c.method === "POST" ? size({ sizeGb: 30 }) : size({ sizeGb: 30, pending: true }));
  await runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 });
  const finished = (await db.query.event.findMany({ where: eq(event.organizationId, org) })).filter((e) => e.type === "storage.grown" && (e.payload as { finished?: boolean }).finished);
  assert.deepEqual(finished.map((e) => e.payload), [{ vmId: agentId, name: `storage-agent-${agentId}`, toGb: 30, finished: true }]);
  console.log("  ✅ no room and an interrupted grow each have their own view");

  // Refused while something else is using the disk, before the agent is asked to change anything.
  const resizeId = cuid();
  await db.insert(vmResize).values({ id: resizeId, vmId: agentId, organizationId: org, fromSize: "standard", toSize: "large", fromServerType: "cx33", fromRamGb: 8, status: "running" });
  answer = () => Response.json(size());
  const busy = await runGetStorage(org, owner, agentId);
  assert.equal(busy.state === "ok" ? busy.busy : null, "This agent is already being resized.");
  before = calls.filter((c) => c.method === "POST").length;
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /already being resized/);
  assert.equal(calls.filter((c) => c.method === "POST").length, before);
  await db.delete(vmResize).where(eq(vmResize.id, resizeId));
  console.log("  ✅ refused while a resize, update, restore or snapshot is running");

  // What the agent can answer instead.
  answer = (c) => (c.method === "POST" ? Response.json({ error: "No room: this server's disk allows at most 53 GiB.", code: "refused" }, { status: 422 }) : Response.json(size()));
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 60 }), /No room: this server's disk allows at most 53 GiB\./);
  answer = (c) => (c.method === "POST" ? Response.json({ error: "The storage is already being made larger.", code: "busy" }, { status: 409 }) : Response.json(size()));
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /already being made larger/);
  answer = () => Response.json({ error: "This agent was built before storage could be added.", code: "unsupported" }, { status: 409 });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "old");
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /Update this agent/);
  // A 404 is an agent from before the route. A 401 is the agent refusing the console's key, and
  // must not send anybody to Update.
  answer = () => new Response("no", { status: 404 });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "old");
  answer = () => new Response("no", { status: 401 });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "unreachable");
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), (e: Error) => /did not accept the request/.test(e.message) && !/Update/.test(e.message));
  answer = (c) => (c.method === "POST" ? new Response("no", { status: 401 }) : Response.json(size()));
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), (e: Error) => /did not accept the request/.test(e.message) && !/Update/.test(e.message));
  // The grow call gets no answer, yet the box did grow: the read afterwards finds it and Activity has its line.
  let grewOnBox = false;
  const countGrown = async () => (await db.query.event.findMany({ where: eq(event.organizationId, org) })).filter((e) => e.type === "storage.grown").length;
  const grownBefore = await countGrown();
  answer = (c) => {
    if (c.method === "POST") {
      grewOnBox = true;
      throw new TypeError("fetch failed");
    }
    return Response.json(grewOnBox ? size({ sizeGb: 30 }) : size());
  };
  const late = await runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 });
  assert.deepEqual([late.state, late.state === "ok" ? late.sizeGb : null, await countGrown()], ["ok", 30, grownBefore + 1]);
  // No answer and no growth: it failed, and nothing is recorded.
  answer = (c) => {
    if (c.method === "POST") throw new TypeError("fetch failed");
    return Response.json(size());
  };
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /could not be made larger/);
  assert.equal(await countGrown(), grownBefore + 1);
  answer = () => new Response("bad gateway", { status: 502 });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "unreachable");
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /didn’t answer/);
  answer = () => Response.json({ hello: "world" });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "unreachable");
  answer = () => Response.json({ present: false });
  assert.equal((await runGetStorage(org, owner, agentId)).state, "none");
  answer = () => Response.json(size({ mounted: false }));
  assert.equal((await runGetStorage(org, owner, agentId)).state, "locked");
  // A failure with no reason from the box says nothing about its system.
  answer = (c) => (c.method === "POST" ? Response.json({ error: "<script>x</script>".repeat(40), code: "failed" }, { status: 500 }) : Response.json(size()));
  await assert.rejects(() => runGrowStorage(org, owner, { vmId: agentId, targetGb: 30 }), /could not be made larger\. Nothing was lost/);
  assert.equal((await db.query.event.findMany({ where: eq(event.organizationId, org) })).filter((e) => e.type === "storage.grown").length, 4);
  console.log("  ✅ the box's refusal, an older box, one that is down and a bad answer are each said as such, with no Activity line");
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
