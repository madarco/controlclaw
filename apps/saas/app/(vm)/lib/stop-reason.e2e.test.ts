/**
 * DB-backed tests for why a box is stopped (docs/features/stop-reasons.md): the reason a Stop notes
 * before the power-off, the Hetzner check for a server nobody stopped, the way back when it is heard
 * from again, and what Problems makes of both.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/stop-reason.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { problem } from "@/lib/db/schema/problems";
import { vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { sweepOrg } from "@/app/(problems)/lib/problems.server";
import { problemKey } from "@/app/(problems)/lib/problem-rules";
import { runPauseVm } from "./pause.server";
import { noticeServerBack, noticeServerOff, SETTLED_MS } from "./stop-reason.server";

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

async function main() {
  const ORG = await createThrowawayOrg("stopreason");
  const userId = `u-${cuid().slice(0, 8)}`;
  await db.insert(user).values({ id: userId, name: "Jordan Lee", email: `${userId}@example.com`, emailVerified: true } as typeof user.$inferInsert);
  const owner = { userId, memberRole: "owner" };
  let server = 9500;
  const make = async (over: Partial<typeof vm.$inferInsert> = {}) => {
    const id = cuid();
    await db.insert(vm).values({ id, organizationId: ORG, name: `sr-${id.slice(0, 6)}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", hetznerServerId: ++server,
      // A disk something can open again (disk-pairing.e2e.test.ts): Power off asks nothing.
      diskRecoveryBlob: { v: 1 } as never, diskUnlockIdentity: "-----BEGIN PUBLIC KEY-----test", createdAt: new Date("2026-09-01T00:00:00Z"), ...over });
    return id;
  };
  const row = async (id: string) => (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;
  const old = new Date(Date.now() - SETTLED_MS - 60_000);

  console.log("stop reasons");

  await check("Power off notes who and the note before the power-off", async () => {
    const id = await make();
    let seen: unknown = undefined;
    await runPauseVm(ORG, owner, { id, note: "  Holidays  " }, { noProbe: true, powerOff: async () => void (seen = (await row(id)).stopReason) });
    assert.equal((seen as { kind?: string } | null)?.kind, "person", "written before Hetzner is asked");
    const r = await row(id);
    assert.equal(r.status, "off");
    assert.deepEqual([r.stopReason?.kind, r.stopReason?.layer, r.stopReason?.by?.name, r.stopReason?.note], ["person", "server", "Jordan Lee", "Holidays"]);

  });

  await check("a Power off Hetzner refuses leaves no reason behind", async () => {
    const id = await make();
    await assert.rejects(runPauseVm(ORG, owner, { id }, { noProbe: true, powerOff: async () => { throw new Error("hetzner says no"); } }), /Failed to pause VM/);
    const r = await row(id);
    assert.equal(r.status, "running");
    assert.equal(r.stopReason, null);
  });

  await check("off at Hetzner with no reason, on a row that stood still: stopped unexpectedly, at Hetzner or from inside", async () => {
    const a = await make({ updatedAt: old });
    const reason = await noticeServerOff(await row(a), new Date(), { status: async () => "off", byProvider: async () => true });
    assert.deepEqual([reason?.kind, reason?.how], ["unexpected", "provider"]);
    assert.deepEqual([(await row(a)).status, (await row(a)).stopReason?.how], ["off", "provider"]);
    const ev = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "vm.stopped_unexpectedly")));
    assert.equal(ev.length, 1);
    const b = await make({ updatedAt: old });
    assert.equal((await noticeServerOff(await row(b), new Date(), { status: async () => "off", byProvider: async () => false }))?.how, "inside");
  });

  await check("not unexpected: a reason already there, a row changed a moment ago, or Hetzner says running", async () => {
    const reasoned = await make({ updatedAt: old, stopReason: { kind: "person", layer: "server", at: new Date().toISOString() } });
    assert.equal(await noticeServerOff(await row(reasoned), new Date(), { status: async () => "off" }), null);
    const fresh = await make();
    assert.equal(await noticeServerOff(await row(fresh), new Date(), { status: async () => "off" }), null);
    const up = await make({ updatedAt: old });
    assert.equal(await noticeServerOff(await row(up), new Date(), { status: async () => "running" }), null);
    assert.equal((await row(up)).status, "running");
  });

  await check("OpenClaw stopped by a person, then the server powered off elsewhere: still unexpected", async () => {
    const id = await make({ updatedAt: old, stopReason: { kind: "person", layer: "openclaw", at: new Date().toISOString() } });
    const reason = await noticeServerOff(await row(id), new Date(), { status: async () => "off", byProvider: async () => true });
    assert.deepEqual([reason?.kind, (await row(id)).stopReason?.layer], ["unexpected", "server"]);
  });

  await check("heard from after it was found off: running again, reason gone; heard from before: still off", async () => {
    const id = await make({ updatedAt: old });
    const reason = (await noticeServerOff(await row(id), new Date(), { status: async () => "off", byProvider: async () => false }))!;
    assert.equal(await noticeServerBack(await row(id), new Date(Date.parse(reason.at) - 1000)), false);
    assert.equal(await noticeServerBack(await row(id), new Date(Date.parse(reason.at) + 1000)), true);
    assert.deepEqual([(await row(id)).status, (await row(id)).stopReason], ["running", null]);
  });

  await check("Problems: a server stopped unexpectedly opens at once; a person's stop does not", async () => {
    const lost = await make({ status: "off", stopReason: { kind: "unexpected", layer: "server", at: new Date().toISOString(), how: "inside" } });
    await make({ status: "off", stopReason: { kind: "person", layer: "server", at: new Date().toISOString() } });
    await sweepOrg(ORG);
    const rows = await db.select().from(problem).where(and(eq(problem.organizationId, ORG), eq(problem.kind, "stopped_unexpectedly")));
    const mine = rows.filter((r) => r.key === problemKey(lost, "stopped_unexpectedly", "server"));
    assert.deepEqual([mine.length, mine[0]?.state, mine[0]?.reason], [1, "open", "inside"]);
    assert.ok(rows.every((r) => r.vmId !== null), "only the unexpected ones: the person's stop has none");
    // Started from the console: the reason goes, and the next sweep closes the problem.
    await db.update(vm).set({ status: "running", stopReason: null }).where(eq(vm.id, lost));
    await sweepOrg(ORG);
    const after = await db.select().from(problem).where(eq(problem.key, problemKey(lost, "stopped_unexpectedly", "server")));
    assert.equal(after[0]!.state, "resolved");
  });

  await check("Problems: OpenClaw stopped with no reason is watched; stopped by a person is not; running clears an OpenClaw reason", async () => {
    const keys = generateEd25519Keypair();
    const id = await make({ vmPublicKey: keys.publicKey });
    const ship = async (openclaw: string) => {
      const token = await signJwt({ vmId: id }, keys.privateKey);
      const records = [{ source: "metric", ts: Date.now(), cpu_pct: 1, mem_pct: 1, disk_pct: 1, disk_volume: "data", load1: 0, openclaw }];
      const res = await activityPOST(new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }));
      assert.equal(res.status, 200);
    };
    const down = async () => (await db.select().from(problem).where(and(eq(problem.key, problemKey(id, "openclaw_down", "")), eq(problem.organizationId, ORG)))).filter((p) => p.state !== "resolved");
    await db.update(vm).set({ stopReason: { kind: "person", layer: "openclaw", at: new Date().toISOString() } }).where(eq(vm.id, id));
    await ship("stopped");
    assert.equal((await down()).length, 0, "a person stopped it");
    await ship("running");
    assert.equal((await row(id)).stopReason, null, "running again: the reason is gone");
    await ship("stopped");
    const watched = await down();
    assert.deepEqual([watched.length, watched[0]?.reason], [1, "stopped"]);
  });

  await deleteThrowawayOrg(ORG);
  await db.delete(user).where(eq(user.id, userId));
  console.log(fails ? `💥 ${fails} failed` : "🎉 stop reason tests passed");
  process.exit(fails ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
