/**
 * DB-backed tests for the Brain page's server half (docs/plans/gbrain.md §7): who may create one,
 * what refuses and why, that a failed create leaves nothing behind, and what the page is told about
 * a box that is up, down, locked or unreachable.
 *
 * No Hetzner and no box: `provision`, `teardown` and `call` are stubbed, except where the real
 * `provisionGbrainBox` is the thing under test and refuses before it would spend anything.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(brain)/lib/brain.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { brain } from "@/lib/db/schema/brain";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { provisionOpenclawVm } from "@/app/(vm)/lib/provisioning";
import { runBrainCommand, runCreateBrain, runDeleteBrain, runFinishBrainDelete, runGetBrain, runOpenBrain, runOpenBrainPages, type BrainDeps } from "./brain.server";
import { backup } from "@/lib/db/schema/backups";
import { decodeJwt } from "jose";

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

const OWNER = { userId: "test-user-brain", memberRole: "owner" };
const MEMBER = { userId: "test-user-brain-m", memberRole: "member" };
const team: BrainDeps["plan"] = async () => "team";
const starter: BrainDeps["plan"] = async () => "starter";

async function makeBox(org: string, role: "mitm" | "gbrain", status: "running" | "initializing" = "running") {
  const id = cuid();
  const keys = generateEd25519Keypair();
  await db.insert(vm).values({
    id,
    organizationId: org,
    name: `${role === "mitm" ? "mitm" : "brain"}-${id.slice(0, 8)}`,
    provider: "hetzner",
    status,
    role,
    secured: true,
    ramGb: 4,
    zone: "eu",
    internalZone: "nbg1",
    serverType: "cx23",
    privateIp: role === "mitm" ? "10.0.0.2" : "10.0.0.4",
    hetznerNetworkId: 1,
    saasPublicKey: keys.publicKey,
    saasPrivateKey: keys.privateKey,
  });
  return (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;
}

async function main() {
  const ORG = await createThrowawayOrg("brain");
  let brainBox: typeof vm.$inferSelect | null = null;
  // Stands in for provisionGbrainBox, including the part that matters here: it links the brain row
  // to its box itself, inside its own claim.
  const provision: BrainDeps["provision"] = async ({ brainId }) => {
    brainBox = await makeBox(ORG, "gbrain", "initializing");
    await db.update(brain).set({ vmId: brainBox.id }).where(eq(brain.id, brainId));
    return brainBox;
  };

  console.log("brain — who may create one");

  await check("no plan: the brain is not included, and cannot be created (it is a paid extra on Solo and Team)", async () => {
    const noPlan = async () => null;
    const v = await runGetBrain(ORG, "owner", { plan: noPlan });
    assert.equal(v.entitled, false);
    assert.equal(v.brain, null);
    await assert.rejects(runCreateBrain(ORG, OWNER, { size: "small" }, { plan: noPlan, provision }), /isn’t available on your plan/);
    assert.equal(await db.query.brain.findFirst({ where: eq(brain.organizationId, ORG) }), undefined);
  });

  await check("a member can look but not create", async () => {
    const v = await runGetBrain(ORG, "member", { plan: team });
    assert.equal(v.canManage, false);
    await assert.rejects(runCreateBrain(ORG, MEMBER, { size: "small" }, { plan: team, provision }), /Only owners and admins/);
  });

  await check("without a firewall the real provisioning refuses, and the claim is taken back", async () => {
    // provisionGbrainBox itself, not a stub: it refuses before it spends anything.
    await assert.rejects(runCreateBrain(ORG, OWNER, { size: "small" }, { plan: team }), /Create an agent first/);
    assert.equal(await db.query.brain.findFirst({ where: eq(brain.organizationId, ORG) }), undefined, "a failed create left a brain row");
    assert.equal((await runGetBrain(ORG, "owner", { plan: team })).hasFirewall, false);
  });

  const firewall = await makeBox(ORG, "mitm");

  await check("an owner creates it: one brain row pointing at its box, and an event", async () => {
    const res = await runCreateBrain(ORG, OWNER, { size: "small" }, { plan: team, provision });
    const row = (await db.query.brain.findFirst({ where: eq(brain.organizationId, ORG) }))!;
    assert.equal(row.vmId, res.vmId);
    assert.equal(row.size, "small");
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "brain.create")) });
    assert.ok(ev, "no brain.create event");
  });

  await check("a second one is refused, and does not touch the first", async () => {
    let called = false;
    await assert.rejects(
      runCreateBrain(ORG, OWNER, { size: "small" }, { plan: team, provision: async () => ((called = true), brainBox!) }),
      /already has a brain/,
    );
    assert.equal(called, false, "the second create reached Hetzner");
  });

  console.log("\nbrain — what the page is told");

  await check("while it is being set up the page gets the setup, and nobody is asked live", async () => {
    let asked = false;
    const v = await runGetBrain(ORG, "owner", { plan: team, call: async () => ((asked = true), {}) });
    assert.equal(v.brain?.box?.status, "initializing");
    assert.equal(asked, false);
  });

  await check("a running brain is asked how GBrain is doing", async () => {
    await db.update(vm).set({ status: "running", diskState: "unlocked" }).where(eq(vm.id, brainBox!.id));
    const v = await runGetBrain(ORG, "owner", {
      plan: team,
      call: async (_box, path) => {
        assert.equal(path, "/status");
        return { ok: true, action: "status", active: true, status: "active", message: "" };
      },
    });
    assert.deepEqual(v.brain?.box?.service, { active: true, status: "active" });
  });

  await check("a brain that does not answer reads as unreachable, not as an error page", async () => {
    const v = await runGetBrain(ORG, "owner", { plan: team, call: async () => { throw new Error("fetch failed"); } });
    assert.equal(v.brain?.box?.service, null);
    assert.equal(v.brain?.box?.status, "running");
  });

  await check("a locked disk is the whole answer: there is no vm-agent to ask", async () => {
    await db.update(vm).set({ diskState: "locked" }).where(eq(vm.id, brainBox!.id));
    let asked = false;
    const v = await runGetBrain(ORG, "owner", { plan: team, call: async () => ((asked = true), {}) });
    assert.equal(asked, false);
    assert.equal(v.brain?.box?.disk, "locked");
    await db.update(vm).set({ diskState: "unlocked" }).where(eq(vm.id, brainBox!.id));
  });

  console.log("\nbrain — start, stop, restart");

  await check("a restart goes to the box's vm-agent and says what it found", async () => {
    let path = "";
    const res = await runBrainCommand(ORG, OWNER, "restart", {
      call: async (_box, p, method) => {
        path = `${method} ${p}`;
        return { ok: true, action: "restart", active: true, status: "active", message: "" };
      },
    });
    assert.equal(path, "POST /restart");
    assert.equal(res.active, true);
  });

  await check("a member cannot, and a box that is not up is refused before it is called", async () => {
    await assert.rejects(runBrainCommand(ORG, MEMBER, "stop", { call: async () => ({}) }), /Only owners and admins/);
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(runBrainCommand(ORG, OWNER, "stop", { call: async () => assert.fail("called") }), /still being set up/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, brainBox!.id));
  });

  await check("a box that does not answer is a sentence, not a stack trace", async () => {
    await assert.rejects(runBrainCommand(ORG, OWNER, "restart", { call: async () => { throw new Error("ECONNRESET 10.0.0.4"); } }), /did not answer/);
  });

  console.log("\nbrain — open");

  await check("an owner gets an Open through the firewall for the brain; a member gets nothing", async () => {
    // The brain opens like an agent (docs/plans/browser-enrollment.md): an intent signed with the
    // FIREWALL row's key, which the firewall turns into the ticket. It needs a brain and a firewall
    // that can do that, as their last reports say.
    await db.update(vm).set({ software: { agent: null, release: null, openclaw: null, features: ["open_v1"] } }).where(eq(vm.id, brainBox!.id));
    await db
      .update(vm)
      .set({ lastSeenAt: new Date(), access: { at: new Date().toISOString(), open: true, logs: true, whatsapp: true, origin: "https://fw.example", freeWindow: false, pending: null, devices: [], deviceCount: 0 } })
      .where(and(eq(vm.organizationId, ORG), eq(vm.role, "mitm")));
    await assert.rejects(runOpenBrain(ORG, MEMBER), /Only owners and admins/);
    const { url } = await runOpenBrain(ORG, { ...OWNER, email: "owner@example.test" });
    const m = /^https:\/\/([^/]+)\/__cc\/open#i=(.+)$/.exec(url);
    assert.ok(m, url);
    assert.ok(m![1].startsWith(`${brainBox!.name}.`));
    const claims = decodeJwt(decodeURIComponent(m![2]));
    assert.equal(claims.vmId, brainBox!.id);
    assert.equal(claims.purpose, "open-intent");
    assert.equal(claims.orgId, ORG);
    assert.equal(claims.canWrite, true);
    assert.equal(claims.next, "chat");
    assert.equal(claims.email, "owner@example.test");
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "brain.open")) });
    assert.ok(ev, "no brain.open event");
  });

  await check("Pages opens the brain's own pages with the files destination, only on a brain that has them", async () => {
    // The brain's software from the check above has no `brain_pages`; the box itself does not answer here.
    await assert.rejects(runOpenBrainPages(ORG, { ...OWNER, email: "owner@example.test" }), /Update the brain/);
    await db.update(vm).set({ software: { agent: null, release: null, openclaw: null, features: ["open_v1", "brain_pages"] } }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(runOpenBrainPages(ORG, MEMBER), /Only owners and admins/);
    const { url } = await runOpenBrainPages(ORG, { ...OWNER, email: "owner@example.test" });
    const m = /^https:\/\/([^/]+)\/__cc\/open#i=(.+)$/.exec(url);
    assert.ok(m, url);
    assert.ok(m![1].startsWith(`${brainBox!.name}.`));
    const claims = decodeJwt(decodeURIComponent(m![2]));
    assert.equal(claims.vmId, brainBox!.id);
    assert.equal(claims.next, "files");
    assert.equal(claims.canWrite, true);
    const opened = await db.query.event.findMany({ where: and(eq(event.organizationId, ORG), eq(event.type, "brain.open")) });
    assert.ok(opened.some((e) => (e.payload as Record<string, unknown>).page === "pages"), "no brain.open for the pages");
    const view = await runGetBrain(ORG, "owner", { plan: team, call: async () => ({}) });
    assert.equal(view.brain?.box?.pages, true);
  });

  await check("a brain that is not up, or has a locked disk, is not opened", async () => {
    await db.update(vm).set({ diskState: "locked" }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(runOpenBrain(ORG, OWNER), /isn’t running/);
    await db.update(vm).set({ diskState: "unlocked", status: "off" }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(runOpenBrain(ORG, OWNER), /isn’t running/);
    await assert.rejects(runOpenBrainPages(ORG, OWNER), /isn’t running/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, brainBox!.id));
  });

  console.log("\nbrain — delete");

  await check("a brain whose machine is still being created cannot be deleted under the create", async () => {
    await db.update(vm).set({ status: "creating" }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(
      runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, { teardown: async () => assert.fail("tore down") }),
      /still being created/,
    );
    // Unless the create has plainly been abandoned: then the owner must be able to clear it.
    await db.update(vm).set({ createdAt: new Date(Date.now() - 11 * 60_000) }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(runDeleteBrain(ORG, OWNER, { confirmName: "nope" }, { teardown: async () => assert.fail("tore down") }), /Type “Organization brain”/);
    await db.update(vm).set({ status: "running", createdAt: new Date() }).where(eq(vm.id, brainBox!.id));
  });

  await check("the name has to be typed", async () => {
    await assert.rejects(runDeleteBrain(ORG, OWNER, { confirmName: "nope" }, { teardown: async () => assert.fail("tore down") }), /Type “Organization brain”/);
  });

  await check("a failed teardown keeps the brain row, so it can be deleted again", async () => {
    await assert.rejects(runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain", withoutBackup: true }, { teardown: async () => { throw new Error("hetzner 503"); } }), /could not be deleted/);
    assert.ok(await db.query.brain.findFirst({ where: eq(brain.organizationId, ORG) }));
  });

  await check("backups off: the delete refuses with the reason, and says how to delete anyway", async () => {
    await assert.rejects(
      runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, { teardown: async () => assert.fail("tore down") }),
      /without a backup/,
    );
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, brainBox!.id) }))?.status, "running");
  });

  await check("with a final backup: the box shows deleting and the rest waits for the backup", async () => {
    let later: [string, string] | null = null;
    const r = await runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, {
      teardown: async () => assert.fail("tore down before the backup"),
      finalBackup: async (box) => {
        const id = cuid();
        await db.insert(backup).values({ id, organizationId: ORG, vmId: box.id, sourceVmId: box.id, vmName: box.name, kind: "agent", status: "running", trigger: "pre_delete", archives: [], startedAt: new Date() });
        return id;
      },
      finishLater: async (brainId, backupId) => {
        later = [brainId, backupId];
      },
    });
    assert.equal(r.deleted, false);
    assert.ok(r.backupId);
    assert.ok(later, "the finishing job was asked for");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, brainBox!.id) }))?.status, "deleting");
    await assert.rejects(runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }), /already being deleted/);

    // The backup fails: the brain is kept, running again, and the owner is told.
    await db.update(backup).set({ status: "failed" }).where(eq(backup.id, r.backupId!));
    const step = { run: <T,>(_n: string, fn: () => Promise<T>) => fn(), sleep: async () => undefined };
    assert.equal(await runFinishBrainDelete(later![0], later![1], step, { teardown: async () => assert.fail("tore down") }), "kept");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, brainBox!.id) }))?.status, "running");
    assert.ok(await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "brain.delete.failed")) }));
  });

  await check("a delete that cannot be handed over puts the brain back; a finishing step that throws keeps it", async () => {
    const finalBackup = async (box: typeof vm.$inferSelect) => {
      const id = cuid();
      await db.insert(backup).values({ id, organizationId: ORG, vmId: box.id, sourceVmId: box.id, vmName: box.name, kind: "agent", status: "complete", trigger: "pre_delete", archives: [], startedAt: new Date() });
      return id;
    };
    await assert.rejects(
      runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, { finalBackup, finishLater: async () => { throw new Error("inngest down"); } }),
      /running as before/,
    );
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, brainBox!.id) }))?.status, "running");

    let later: [string, string] | null = null;
    await runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, { finalBackup, finishLater: async (b, k) => void (later = [b, k]) });
    const step = { run: <T,>(_n: string, fn: () => Promise<T>) => fn(), sleep: async () => undefined };
    assert.equal(await runFinishBrainDelete(later![0], later![1], step, { teardown: async () => { throw new Error("hetzner 503"); } }), "kept");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, brainBox!.id) }))?.status, "running");
    // And "deleting" is not a trap: without a backup still works (checked here without tearing down).
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, brainBox!.id));
    await assert.rejects(runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, { teardown: async () => assert.fail("x") }), /already being deleted/);
    await assert.rejects(runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain", withoutBackup: true }, { teardown: async () => { throw new Error("stop here"); } }), /could not be deleted/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, brainBox!.id));
  });

  await check("with a final backup that completes: the brain is deleted, and the event names the backup", async () => {
    let later: [string, string] | null = null;
    let backupId = "";
    await runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain" }, {
      finalBackup: async (box) => {
        backupId = cuid();
        await db.insert(backup).values({ id: backupId, organizationId: ORG, vmId: box.id, sourceVmId: box.id, vmName: box.name, kind: "agent", status: "running", trigger: "pre_delete", archives: [], startedAt: new Date() });
        return backupId;
      },
      finishLater: async (brainId, id) => {
        later = [brainId, id];
      },
    });
    // Still running on the first look, complete on the second.
    let looks = 0;
    const step = {
      run: <T,>(_n: string, fn: () => Promise<T>) => fn(),
      sleep: async () => {
        if (++looks === 1) await db.update(backup).set({ status: "complete" }).where(eq(backup.id, backupId));
      },
    };
    let torn = "";
    const out = await runFinishBrainDelete(later![0], later![1], step, {
      teardown: async (box) => {
        torn = box.id;
        await db.delete(vm).where(eq(vm.id, box.id));
      },
    });
    assert.equal(out, "deleted");
    assert.equal(torn, brainBox!.id);
    assert.equal(await db.query.brain.findFirst({ where: eq(brain.organizationId, ORG) }), undefined);
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "brain.delete")) });
    assert.equal((ev?.payload as Record<string, unknown>).backupId, backupId);
    // The final backup outlives the box: its row stays, with no vm, for the next brain to restore.
    const kept = await db.query.backup.findFirst({ where: eq(backup.id, backupId) });
    assert.equal(kept?.vmId, null);
    assert.equal(kept?.sourceVmId, torn);
  });

  await check("a delete tears the box down and removes the brain", async () => {
    // A second brain for this org, deleted without a backup.
    const id = cuid();
    await db.insert(brain).values({ id, organizationId: ORG, size: "small" });
    brainBox = await makeBox(ORG, "gbrain");
    await db.update(brain).set({ vmId: brainBox.id }).where(eq(brain.id, id));
    let torn = "";
    await runDeleteBrain(ORG, OWNER, { confirmName: "Organization brain", withoutBackup: true }, {
      teardown: async (box) => {
        torn = box.id;
        await db.delete(vm).where(eq(vm.id, box.id));
      },
    });
    assert.equal(torn, brainBox!.id);
    assert.equal(await db.query.brain.findFirst({ where: eq(brain.organizationId, ORG) }), undefined);
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "brain.delete")) });
    assert.ok(ev, "no brain.delete event");
  });

  console.log("\nagent names");

  await check("no agent may take a brain's or a firewall's hostname, whichever path creates it", async () => {
    // provisionOpenclawVm refuses before it writes a row or calls Hetzner.
    for (const name of ["brain-abc12345", "mitm-abc12345"]) {
      await assert.rejects(provisionOpenclawVm({ organizationId: ORG, name }), /are reserved/);
    }
    const rows = await db.query.vm.findMany({ where: eq(vm.organizationId, ORG) });
    assert.deepEqual(rows.map((r) => r.id), [firewall.id]);
  });

  await db.delete(event).where(eq(event.organizationId, ORG));
  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails === 0 ? "\n✨ all passed" : `\n💥 ${fails} failed`);
  process.exit(fails ? 1 : 0);
}

void main();
