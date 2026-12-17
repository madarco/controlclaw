/**
 * DB-backed test for whole-server snapshots: what rows a snapshot writes, who is allowed to do what,
 * the refusals, the per-vm cap, the expiry sweep, the cost total, and the two hooks — including the
 * one that defers a delete until the image is finished. The provider is faked; nothing leaves this
 * machine and no Hetzner token is needed.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/snapshots.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import { unpairedPrompt } from "./disk-pairing";
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { vmSnapshot } from "@/lib/db/schema/vm-snapshot";
import { event } from "@/lib/db/schema/events";
import { customerVisibleEvents, emit } from "@/lib/events";
import { generateEd25519Keypair } from "./crypto";
import { FakeSnapshotProvider } from "./snapshot-provider.fake";
import { SNAPSHOT_TTL_DAYS, snapshotEnvironment } from "./snapshot-provider";
import {
  enforceSnapshotCap,
  findOrphanSnapshots,
  isUniqueViolation,
  listSnapshots,
  pollSnapshot,
  pollStuckSnapshots,
  pruneExpiredSnapshots,
  runCreateSnapshot,
  runDeleteSnapshot,
  runRestoreSnapshot,
  setSnapshotProvider,
  setSnapshotWatcher,
  startSnapshot,
  toSnapshotVm,
} from "./snapshots.server";
import { snapshotBeforeDelete, snapshotBeforeUpdate } from "./snapshot-hooks";
import { finishDeferredTeardown, finishStuckTeardowns } from "./snapshot-teardown.server";

let ORG = "";
let OTHER_ORG = "";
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

const OWNER = { userId: "sysadmin-owner", role: "owner" as const };
const READER = { userId: "sysadmin-admin", role: "admin" as const };
const ENV = snapshotEnvironment();

const fake = new FakeSnapshotProvider();
setSnapshotProvider(fake);
/** The e2e drives the polling itself, so no Inngest dev server is needed. */
const watched: Array<{ name: string; data: Record<string, unknown> }> = [];
setSnapshotWatcher(async (name, data) => {
  watched.push({ name, data });
});

/**
 * The deferred-teardown path runs the real `teardownAgentVm`, which talks to Hetzner. Answer those
 * calls here rather than adding a seam to production code: the fake provider covers the snapshot
 * calls, and this covers the delete of a server and its firewall.
 */
process.env.CONTROLCLAW_HCLOUD_TOKEN = "e2e-token";
const hcloudCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://api.hetzner.cloud/")) {
    hcloudCalls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    // A delete reads the resource back first to check its labels (deleteOwned): answer with one.
    if ((init?.method ?? "GET") === "GET") {
      const kind = new URL(url).pathname.split("/")[2] ?? "";
      const singular = { servers: "server", firewalls: "firewall", networks: "network", volumes: "volume" }[kind] ?? kind;
      return new Response(JSON.stringify({ [singular]: { labels: {} } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(null, { status: 204 });
  }
  return realFetch(input as RequestInfo, init);
}) as typeof fetch;

let serverId = 9000;

/** An agent box in ORG, `running`, with a server id the fake provider will answer for. */
async function makeBox(opts: { org?: string; name?: string; role?: "openclaw" | "mitm"; status?: "running" | "off" } = {}) {
  const keys = generateEd25519Keypair();
  const id = cuid();
  const row = {
    id,
    organizationId: opts.org ?? ORG,
    name: opts.name ?? `box-${id.slice(0, 6)}`,
    provider: "hetzner" as const,
    status: opts.status ?? ("running" as const),
    role: opts.role ?? ("openclaw" as const),
    secured: true, createdAt: new Date("2026-09-01T00:00:00Z"),
    diskRecoveryBlob: { v: 1 } as never, diskUnlockIdentity: "-----BEGIN PUBLIC KEY-----test",
    ramGb: 4,
    zone: "eu" as const,
    serverType: "cx23" as const,
    hetznerServerId: ++serverId,
    vmPublicKey: keys.publicKey,
    saasPublicKey: keys.publicKey,
    saasPrivateKey: keys.privateKey,
  };
  await db.insert(vm).values(row);
  return row;
}

/** Take a snapshot and let the fake provider finish the copy, the way the poller would. */
async function snapshotAndFinish(box: Awaited<ReturnType<typeof makeBox>>, sizeGb = 40) {
  const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
  const row = await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, snapshotId) });
  fake.finish(row!.providerImageId!, sizeGb);
  await pollSnapshot(snapshotId);
  return snapshotId;
}

async function rowOf(snapshotId: string) {
  const row = await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, snapshotId) });
  assert.ok(row, "snapshot row is gone");
  return row!;
}

async function main() {
  ORG = await createThrowawayOrg("snap");
  OTHER_ORG = await createThrowawayOrg("snap-other");
  console.log(`\nSnapshots e2e (env ${ENV}) — org ${ORG}`);

  console.log("\nTaking one");

  await check("a snapshot writes a row, labels the image and hands it to the watcher", async () => {
    const box = await makeBox({ name: "taker" });
    watched.length = 0;
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id, label: "before I break it" });
    const row = await rowOf(snapshotId);
    assert.equal(row.status, "creating");
    assert.equal(row.reason, "manual");
    assert.equal(row.consistency, "live", "a running box is snapshotted live by default");
    assert.equal(row.label, "before I break it");
    assert.equal(row.vmName, "taker");
    assert.equal(row.vmKind, "agent");
    assert.equal(row.environment, ENV);
    assert.equal(row.providerServerId, box.hetznerServerId);
    assert.equal(row.createdBy, OWNER.userId);
    assert.ok(row.providerImageId, "the provider image id is recorded");
    // Expiry is set at creation, so an image is never left without one.
    const ttlDays = Math.round((row.expiresAt!.getTime() - row.createdAt.getTime()) / 86_400_000);
    assert.equal(ttlDays, SNAPSHOT_TTL_DAYS);
    // The image carries the scoping labels.
    const image = fake.images.get(row.providerImageId!)!;
    assert.equal(image.labels["managed-by"], "controlclaw");
    assert.equal(image.labels["cc-org"], ORG);
    assert.equal(image.labels["cc-vm"], box.id);
    assert.equal(image.labels["cc-env"], ENV);
    // Nothing waited on the copy inside the call.
    assert.deepEqual(watched, [{ name: "vm/snapshot.requested", data: { snapshotId } }]);
  });

  await check("polling to the end records the size and says so in the activity feed", async () => {
    const box = await makeBox({ name: "poller" });
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
    const before = await rowOf(snapshotId);
    // Still copying: the row does not move and nothing is deleted on a guess.
    assert.deepEqual(await pollSnapshot(snapshotId), { done: false, status: "creating", sizeGb: null });
    fake.finish(before.providerImageId!, 12.5);
    assert.deepEqual(await pollSnapshot(snapshotId), { done: true, status: "ready", sizeGb: 12.5 });
    const row = await rowOf(snapshotId);
    assert.equal(row.status, "ready");
    assert.equal(Number(row.sizeGb), 12.5);
    assert.ok(row.readyAt, "readyAt is set");
    const events = await db
      .select({ type: event.type })
      .from(event)
      .where(and(eq(event.organizationId, ORG), eq(event.type, "vm.snapshot.ready")));
    assert.ok(events.length >= 1, "a ready event was written");
    // A second poll is a no-op, so an Inngest retry cannot double-count anything.
    assert.deepEqual(await pollSnapshot(snapshotId), { done: true, status: "ready", sizeGb: 12.5 });
  });

  await check("a provider that gives up marks the row failed and keeps the reason", async () => {
    const box = await makeBox();
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
    fake.fail((await rowOf(snapshotId)).providerImageId!);
    assert.equal((await pollSnapshot(snapshotId)).status, "failed");
    const row = await rowOf(snapshotId);
    assert.equal(row.status, "failed");
    assert.match(row.error ?? "", /couldn’t finish/);
  });

  await check("a snapshot of an agent whose disk is not paired is asked about, records that, and its restore is asked about too", async () => {
    const box = await makeBox();
    const asked = (words: RegExp) => (e: unknown) => words.test(unpairedPrompt(e) ?? "");
    await db.update(vm).set({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date() }).where(eq(vm.id, box.id));
    // Live or stop-first: told first, and nothing is taken or powered off.
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id }), asked(/A snapshot taken now holds a disk no other box can open/));
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id, stopFirst: true }), asked(/paired with your firewall.*comes back locked/));
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box.id), columns: { status: true } }))?.status, "running");
    assert.equal((await db.select().from(vmSnapshot).where(eq(vmSnapshot.vmId, box.id))).length, 0);
    // Confirmed: taken, and the row says the disk had no partner.
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id, confirmUnpaired: true });
    assert.equal((await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, snapshotId) }))?.diskPartners, 0);
    // Restoring it brings the agent back locked: told first, also when the agent has paired since.
    await db.update(vmSnapshot).set({ status: "ready" }).where(eq(vmSnapshot.id, snapshotId));
    await db.update(vm).set({ diskPartners: 1 }).where(eq(vm.id, box.id));
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name }), asked(/taken while the agent’s disk was not paired.*comes back locked/));
    // Both warnings follow what could open the disk: the recovery key the box was sealed to, or nothing.
    const sealed = { diskRecoveryBlob: { v: 1 } as never, diskUnlockIdentity: "-----BEGIN PUBLIC KEY-----test" };
    await db.update(vm).set({ diskPartners: 0, ...sealed }).where(eq(vm.id, box.id));
    const key = /only the recovery key you had when this agent was created opens it/;
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id }), asked(key));
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name }), asked(key));
    await db.update(vm).set({ diskRecoveryBlob: null }).where(eq(vm.id, box.id));
    const nothing = (e: unknown) => /comes back locked\. Nothing can open it, and its data is lost/.test(unpairedPrompt(e) ?? "") && !/recovery key/.test(unpairedPrompt(e) ?? "");
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id }), nothing);
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name }), nothing);
    await db.update(vm).set({ diskPartners: 1, ...sealed }).where(eq(vm.id, box.id));
    await runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name, confirmUnpaired: true }).catch((e: Error) => assert.equal(unpairedPrompt(e), null, e.message));
  });

  await check("a snapshot of a paired agent records its partners and neither it nor its restore is asked about; one the system takes is never held up", async () => {
    const box = await makeBox();
    await db.update(vm).set({ diskState: "unlocked", diskPartners: 1, diskSeenAt: new Date() }).where(eq(vm.id, box.id));
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
    assert.equal((await db.query.vmSnapshot.findFirst({ where: eq(vmSnapshot.id, snapshotId) }))?.diskPartners, 1);
    // Before an update, with the disk unpaired: taken without a question, and marked, so that its restore warns.
    const other = await makeBox();
    await db.update(vm).set({ diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date() }).where(eq(vm.id, other.id));
    const row = await db.query.vm.findFirst({ where: eq(vm.id, other.id) });
    const auto = await startSnapshot({ box: toSnapshotVm(row!), reason: "pre_update", createdBy: null });
    assert.equal(auto.diskPartners, 0);
    // A locked agent that never paired, and a new one a person stopped before it had: 0, not "not known".
    for (const over of [{ diskState: "locked" as const, diskPartners: 0 }, { diskState: "none" as const, diskPartners: 0, status: "off" as const }]) {
      const b = await makeBox();
      await db.update(vm).set(over).where(eq(vm.id, b.id));
      const taken = await startSnapshot({ box: toSnapshotVm((await db.query.vm.findFirst({ where: eq(vm.id, b.id) }))!), reason: "pre_update", createdBy: null });
      assert.equal(taken.diskPartners, 0, JSON.stringify(over));
    }
  });

  await check("`stopFirst` powers the box off and starts it again once the image has settled", async () => {
    const box = await makeBox({ name: "stopper" });
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id, stopFirst: true });
    assert.ok(fake.stopped.has(box.hetznerServerId), "the box was stopped before the disk was read");
    const row = await rowOf(snapshotId);
    // The row says which consistency was used, because the two are not the same promise.
    assert.equal(row.consistency, "stopped");
    fake.finish(row.providerImageId!, 40);
    await pollSnapshot(snapshotId);
    assert.ok(!fake.stopped.has(box.hetznerServerId), "and started again afterwards");
  });

  await check("a box the provider refuses leaves a failed row, and a stopped box is started again", async () => {
    const box = await makeBox({ name: "unlucky" });
    fake.createFails = "Hetzner said no";
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id, stopFirst: true }), /Failed to start the snapshot/);
    fake.createFails = null;
    const row = await db.query.vmSnapshot.findFirst({
      where: eq(vmSnapshot.vmId, box.id),
      orderBy: [desc(vmSnapshot.createdAt)],
    });
    assert.equal(row?.status, "failed");
    assert.match(row?.error ?? "", /Hetzner said no/);
    assert.ok(!fake.stopped.has(box.hetznerServerId), "the box was not left powered off");
  });

  console.log("\nWho may do what");

  await check("a system admin reads but cannot take, delete or restore", async () => {
    const box = await makeBox({ name: "readonly" });
    const snapshotId = await snapshotAndFinish(box);
    const list = await listSnapshots(READER.role, { vmId: box.id });
    assert.equal(list.rows.length, 1);
    assert.equal(list.canWrite, false, "the UI hides its buttons behind this");
    await assert.rejects(() => runCreateSnapshot(READER, { vmId: box.id }), /Only a system owner/);
    await assert.rejects(() => runDeleteSnapshot(READER, { id: snapshotId }), /Only a system owner/);
    await assert.rejects(() => runRestoreSnapshot(READER, { id: snapshotId, confirmName: box.name }), /Only a system owner/);
    assert.equal((await listSnapshots(OWNER.role, { vmId: box.id })).canWrite, true);
  });

  console.log("\nScoping");

  await check("a list is scoped to the box, the org and this environment", async () => {
    const mine = await makeBox({ name: "mine" });
    const theirs = await makeBox({ org: OTHER_ORG, name: "theirs" });
    await snapshotAndFinish(mine);
    await snapshotAndFinish(theirs);

    const perBox = await listSnapshots(OWNER.role, { vmId: mine.id });
    assert.deepEqual(perBox.rows.map((r) => r.vmId), [mine.id]);

    const perOrg = await listSnapshots(OWNER.role, { organizationId: OTHER_ORG });
    assert.deepEqual([...new Set(perOrg.rows.map((r) => r.organizationId))], [OTHER_ORG]);
    assert.ok(perOrg.rows.every((r) => r.environment === ENV));

    // A row written by another deployment of the control plane is invisible here.
    await db.insert(vmSnapshot).values({
      id: cuid(),
      organizationId: ORG,
      vmId: mine.id,
      vmName: mine.name,
      vmKind: "agent",
      provider: "hetzner",
      providerImageId: "img-from-prod",
      environment: ENV === "production" ? "development" : "production",
      status: "ready",
      label: "another environment's",
      sizeGb: "999",
    });
    const after = await listSnapshots(OWNER.role, { vmId: mine.id });
    assert.ok(!after.rows.some((r) => r.providerImageId === "img-from-prod"), "another environment's row is not listed");
    assert.ok(after.monthlyCost < 1, "nor counted in the bill");
  });

  await check("deleting refuses an image that is not this environment's for this box", async () => {
    const box = await makeBox({ name: "guarded" });
    const snapshotId = await snapshotAndFinish(box);
    const row = await rowOf(snapshotId);
    // Repoint the row at an image belonging to somebody else, as a tampered id or a bad migration
    // would. The provider re-reads the labels and refuses; the other image survives.
    const victim = await makeBox({ org: OTHER_ORG, name: "victim" });
    fake.plant("img-victim", toSnapshotVm(victim), ENV);
    await db.update(vmSnapshot).set({ providerImageId: "img-victim" }).where(eq(vmSnapshot.id, row.id));
    await assert.rejects(() => runDeleteSnapshot(OWNER, { id: snapshotId }), /would not delete/);
    assert.equal(fake.images.get("img-victim")!.deleted, false, "the other org's image is untouched");
    assert.match((await rowOf(snapshotId)).error ?? "", /refusing to touch it/);
  });

  console.log("\nRetention");

  await check("the cap keeps the newest three and deletes the oldest at the provider", async () => {
    const box = await makeBox({ name: "capped" });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await snapshotAndFinish(box, 10));
    const rows = await db.query.vmSnapshot.findMany({ where: eq(vmSnapshot.vmId, box.id), orderBy: [vmSnapshot.createdAt] });
    assert.equal(rows.length, 5, "every row is kept; only the images go");
    assert.deepEqual(rows.map((r) => r.status), ["deleted", "deleted", "ready", "ready", "ready"]);
    for (const row of rows.slice(0, 2)) {
      assert.equal(fake.images.get(row.providerImageId!)!.deleted, true, "the image is gone at the provider");
      assert.match(row.error ?? "", /this box keeps 3 snapshots/);
    }
    // And the bill only counts what still exists.
    const list = await listSnapshots(OWNER.role, { vmId: box.id });
    assert.equal(list.monthlyCost, Math.round(3 * 10 * 0.0119 * 100) / 100);
    assert.equal(list.rows.filter((r) => r.monthlyCost > 0).length, 3);
  });

  await check("the cap is per box: a busy box never evicts another's snapshots", async () => {
    const a = await makeBox({ name: "cap-a" });
    const b = await makeBox({ name: "cap-b" });
    const keep = await snapshotAndFinish(b, 5);
    for (let i = 0; i < 4; i++) await snapshotAndFinish(a, 5);
    assert.equal((await rowOf(keep)).status, "ready", "the other box's only snapshot is untouched");
    await enforceSnapshotCap(a.id);
    assert.equal((await rowOf(keep)).status, "ready");
  });

  await check("the expiry sweep deletes what is past its date and marks it expired", async () => {
    const box = await makeBox({ name: "expiring" });
    const fresh = await snapshotAndFinish(box, 8);
    const old = await snapshotAndFinish(box, 8);
    await db.update(vmSnapshot).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(vmSnapshot.id, old));
    const result = await pruneExpiredSnapshots();
    assert.ok(result.deleted >= 1);
    assert.equal(result.failed, 0);
    const oldRow = await rowOf(old);
    assert.equal(oldRow.status, "expired");
    assert.ok(oldRow.deletedAt, "the row says when it went");
    assert.match(oldRow.error ?? "", new RegExp(`${SNAPSHOT_TTL_DAYS} days`));
    assert.equal(fake.images.get(oldRow.providerImageId!)!.deleted, true);
    assert.equal((await rowOf(fresh)).status, "ready", "one not yet due is left alone");
  });

  await check("the nightly rescue settles a snapshot nobody was watching", async () => {
    const box = await makeBox({ name: "unwatched" });
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
    fake.finish((await rowOf(snapshotId)).providerImageId!, 33);
    const result = await pollStuckSnapshots();
    assert.ok(result.settled >= 1);
    assert.equal((await rowOf(snapshotId)).status, "ready");
  });

  console.log("\nRefusals");

  await check("two snapshots of one box at a time are refused", async () => {
    const box = await makeBox({ name: "serial" });
    await runCreateSnapshot(OWNER, { vmId: box.id });
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id }), /still being taken/);
  });

  await check("a snapshot is refused while the provider is busy with the box", async () => {
    const box = await makeBox({ name: "busy" });
    fake.busy = "Hetzner is already running an action on this server";
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id }), /already running an action/);
    fake.busy = null;
  });

  await check("a box that has not settled cannot be snapshotted", async () => {
    const box = await makeBox({ name: "settling" });
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, box.id));
    await assert.rejects(() => runCreateSnapshot(OWNER, { vmId: box.id }), /finished settling/);
  });

  console.log("\nRestore in place");

  await check("a restore needs the box's name typed back, and a finished image", async () => {
    const box = await makeBox({ name: "restorable" });
    const { snapshotId: unfinished } = await runCreateSnapshot(OWNER, { vmId: box.id });
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: unfinished, confirmName: box.name }), /Only a finished snapshot/);
    fake.finish((await rowOf(unfinished)).providerImageId!, 40);
    await pollSnapshot(unfinished);
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: unfinished, confirmName: "not-the-name" }), /Type the box’s name/);
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: unfinished, confirmName: "  " }), /Type the box’s name/);
  });

  await check("a restore is refused while something else is running on the box", async () => {
    const box = await makeBox({ name: "contended" });
    const snapshotId = await snapshotAndFinish(box);
    // Another snapshot in flight.
    await runCreateSnapshot(OWNER, { vmId: box.id });
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name }), /still being taken/);
    await db.update(vmSnapshot).set({ status: "failed" }).where(and(eq(vmSnapshot.vmId, box.id), eq(vmSnapshot.status, "creating")));
    // The provider busy with the box.
    fake.busy = "Hetzner is already running an action on this server";
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name }), /already running an action/);
    fake.busy = null;
  });

  await check("a restore rebuilds the same server and lets the box report in again as itself", async () => {
    const box = await makeBox({ name: "reborn" });
    const snapshotId = await snapshotAndFinish(box);
    const before = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    fake.calls.length = 0;
    const result = await runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: box.name });
    assert.equal(result.vmId, box.id);
    // Same server id: the box keeps its IP, its hostname and the identity keys on its disk.
    const imageId = (await rowOf(snapshotId)).providerImageId;
    assert.ok(fake.calls.includes(`restore ${box.id} <- ${imageId}`), "the same server was rebuilt from that image");
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    assert.equal(after.hetznerServerId, before.hetznerServerId, "the same server, rebuilt");
    // Nothing here declares the box healthy: it goes back to `initializing` and its own agent flips
    // it to `running` through /api/vm-agent/ready, exactly as on first boot.
    assert.equal(after.status, "initializing");
    assert.equal(after.errorMessage, null);
    assert.equal(after.vmPublicKey, before.vmPublicKey, "its registered key is untouched");
    assert.equal(after.saasPrivateKey, before.saasPrivateKey);
    const events = await db
      .select({ type: event.type })
      .from(event)
      .where(and(eq(event.organizationId, ORG), eq(event.type, "vm.snapshot.restore.started")));
    assert.ok(events.length >= 1);
    // The admin write is audited (through the swappable local helper).
    const audit = await db.select({ type: event.type }).from(event).where(eq(event.type, "admin.vm.snapshot.restore"));
    assert.ok(audit.length >= 1, "an audit entry was written");
  });

  await check("a box that no longer exists cannot be rebuilt in place", async () => {
    const box = await makeBox({ name: "vanished" });
    const snapshotId = await snapshotAndFinish(box);
    await db.delete(vm).where(eq(vm.id, box.id));
    // The row survives the box, which is the point of a pre-delete snapshot.
    assert.equal((await rowOf(snapshotId)).vmName, "vanished");
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: snapshotId, confirmName: "vanished" }), /no longer exists/);
    const list = await listSnapshots(OWNER.role, { vmId: box.id });
    assert.equal(list.rows[0]?.vmExists, false, "the list says the box is gone");
    assert.equal(list.rows[0]?.vmName, "vanished");
  });

  console.log("\nHooks (off by default)");

  await check("nothing is snapshotted unless the flag is set", async () => {
    const box = await makeBox({ name: "no-hooks" });
    delete process.env.VM_SNAPSHOT_HOOKS;
    assert.equal(await snapshotBeforeUpdate(box.id, OWNER.userId), null);
    assert.equal(await snapshotBeforeDelete((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!, OWNER.userId), null);
    const rows = await db.query.vmSnapshot.findMany({ where: eq(vmSnapshot.vmId, box.id) });
    assert.equal(rows.length, 0);
  });

  await check("with the flag on, an update is preceded by a snapshot of the box", async () => {
    const box = await makeBox({ name: "pre-update" });
    process.env.VM_SNAPSHOT_HOOKS = "pre_update";
    const snapshot = await snapshotBeforeUpdate(box.id, OWNER.userId);
    assert.ok(snapshot, "a snapshot was taken");
    assert.equal(snapshot!.reason, "pre_update");
    assert.equal(snapshot!.createdBy, OWNER.userId);
    // The delete hook is a separate opt-in.
    assert.equal(await snapshotBeforeDelete((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!, null), null);
    delete process.env.VM_SNAPSHOT_HOOKS;
  });

  await check("a failing pre-update snapshot never blocks the update", async () => {
    const box = await makeBox({ name: "hook-fails" });
    process.env.VM_SNAPSHOT_HOOKS = "all";
    fake.createFails = "provider down";
    assert.equal(await snapshotBeforeUpdate(box.id, OWNER.userId), null, "it returns null rather than throwing");
    fake.createFails = null;
    delete process.env.VM_SNAPSHOT_HOOKS;
  });

  await check("the pre-delete hook defers the teardown until the image is finished", async () => {
    const box = await makeBox({ name: "pre-delete" });
    process.env.VM_SNAPSHOT_HOOKS = "pre_delete";
    watched.length = 0;
    // What the deleteVm handler does: mark the row, then ask the hook.
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
    const snapshot = await snapshotBeforeDelete((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!, OWNER.userId);
    assert.ok(snapshot, "a pre-delete snapshot was started");
    assert.equal(snapshot!.reason, "pre_delete");
    assert.deepEqual(watched.map((w) => w.name), ["vm/snapshot.requested", "vm/snapshot.pre-delete"]);
    // The box is still there: deleting it now would fail, because the provider has it locked.
    assert.ok(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }), "the box is not deleted yet");
    // The image finishes, and only then does the teardown run.
    fake.finish(snapshot!.providerImageId!, 40);
    await pollSnapshot(snapshot!.id);
    await finishDeferredTeardown(box.id, OWNER.userId);
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }), undefined, "the box is gone");
    // And the snapshot outlives it, so an operator can still bring the disk back.
    const row = await rowOf(snapshot!.id);
    assert.equal(row.status, "ready");
    assert.equal(row.vmName, "pre-delete");
    assert.ok(row.expiresAt, "and it is still on the retention clock");
    delete process.env.VM_SNAPSHOT_HOOKS;
  });

  await check("a box left `deleting` with a settled snapshot is torn down by the sweep", async () => {
    const box = await makeBox({ name: "stranded" });
    process.env.VM_SNAPSHOT_HOOKS = "pre_delete";
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
    const snapshot = await snapshotBeforeDelete((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!, OWNER.userId);
    fake.finish(snapshot!.providerImageId!, 40);
    await pollSnapshot(snapshot!.id);
    // Too recent: the sweep leaves a delete that may still be in flight alone.
    assert.deepEqual(await finishStuckTeardowns(), { torn: 0 });
    // An hour later, nothing having happened, it finishes the job.
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    assert.deepEqual(await finishStuckTeardowns(later), { torn: 1 });
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }), undefined);
    delete process.env.VM_SNAPSHOT_HOOKS;
  });

  await check("the sweep never touches a box that is not being deleted", async () => {
    const box = await makeBox({ name: "innocent" });
    await snapshotAndFinish(box);
    await db.update(vmSnapshot).set({ reason: "pre_delete" }).where(eq(vmSnapshot.vmId, box.id));
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    await finishStuckTeardowns(later);
    assert.ok(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }), "a running box is left alone");
  });

  await check("the orphan check names images the provider holds that we have no row for", async () => {
    const box = await makeBox({ name: "orphans" });
    await snapshotAndFinish(box);
    assert.deepEqual(await findOrphanSnapshots(OWNER, { vmId: box.id }), { orphans: [] });
    // An image at the provider with our labels but no row — a row deleted by hand, or a control
    // plane that died between the provider call and the update. It costs money and nothing else
    // would notice it.
    fake.plant("img-orphan", toSnapshotVm(box), ENV);
    assert.deepEqual(await findOrphanSnapshots(OWNER, { vmId: box.id }), { orphans: ["img-orphan"] });
    // Another org's image is not this box's orphan.
    const other = await makeBox({ org: OTHER_ORG, name: "not-mine" });
    fake.plant("img-not-mine", toSnapshotVm(other), ENV);
    assert.deepEqual(await findOrphanSnapshots(OWNER, { vmId: box.id }), { orphans: ["img-orphan"] });
    await assert.rejects(() => findOrphanSnapshots(READER, { vmId: box.id }), /Only a system owner/);
  });

  console.log("\nAnother deployment's rows (code review, finding 1)");

  await check("the sweeps and the operator writes never touch another environment's rows", async () => {
    const box = await makeBox({ name: "other-env" });
    // A row written by another deployment sharing this database.
    const theirs = cuid();
    const theirEnv = ENV === "production" ? "preview" : "production";
    fake.plant("img-theirs", toSnapshotVm(box), theirEnv);
    await db.insert(vmSnapshot).values({
      id: theirs,
      organizationId: ORG,
      vmId: box.id,
      vmName: box.name,
      vmKind: "agent",
      provider: "hetzner",
      providerImageId: "img-theirs",
      providerServerId: box.hetznerServerId,
      environment: theirEnv,
      status: "ready",
      label: "another deployment's",
      sizeGb: "40",
      // Long expired and over any cap, so every sweep would take it if it were in scope.
      expiresAt: new Date(Date.now() - 86_400_000),
    });

    await pruneExpiredSnapshots();
    assert.equal((await rowOf(theirs)).status, "ready", "the expiry sweep left it alone");
    for (let i = 0; i < 4; i++) await snapshotAndFinish(box, 5);
    assert.equal((await rowOf(theirs)).status, "ready", "the cap left it alone");
    await pollStuckSnapshots();
    assert.equal(fake.images.get("img-theirs")!.deleted, false, "and its image is still at the provider");

    // An operator on this deployment is told to go and do it on the other one.
    await assert.rejects(() => runDeleteSnapshot(OWNER, { id: theirs }), new RegExp(`belongs to the ${theirEnv} deployment`));
    await assert.rejects(() => runRestoreSnapshot(OWNER, { id: theirs, confirmName: box.name }), /belongs to the/);
    assert.equal(fake.images.get("img-theirs")!.deleted, false);
    // Nor does polling one of their rows reach the provider.
    assert.equal((await pollSnapshot(theirs)).status, "ready");
  });

  console.log("\nPower state (code review, finding 2)");

  await check("`stopFirst` on a box the customer already paused takes no power action at all", async () => {
    const box = await makeBox({ name: "paused", status: "off" });
    fake.calls.length = 0;
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id, stopFirst: true });
    assert.ok(!fake.calls.includes(`stop ${box.id}`), "nothing to stop");
    const row = await rowOf(snapshotId);
    // The image is clean either way — the disk was not being written to.
    assert.equal(row.consistency, "stopped");
    assert.equal(row.restartAfter, false, "we did not stop it, so we do not owe it a start");
    fake.finish(row.providerImageId!, 40);
    await pollSnapshot(snapshotId);
    assert.ok(!fake.calls.includes(`start ${box.id}`), "the box stays paused, as the customer left it");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!.status, "off");
  });

  await check("a `stopFirst` snapshot of a running box keeps vm.status in step", async () => {
    const box = await makeBox({ name: "status-tracked" });
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id, stopFirst: true });
    // The console reads vm.status; it must not show a powered-off box as running.
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!.status, "off");
    assert.equal((await rowOf(snapshotId)).restartAfter, true);
    fake.finish((await rowOf(snapshotId)).providerImageId!, 40);
    await pollSnapshot(snapshotId);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!.status, "running");
    assert.ok(!fake.stopped.has(box.hetznerServerId));
  });

  console.log("\nA failed snapshot's image (code review, finding 3)");

  await check("an image the provider will not vouch for is recorded as such, not as gone", async () => {
    const box = await makeBox({ name: "mislabelled" });
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
    const row = await rowOf(snapshotId);
    // Repoint the row at an image whose labels name somebody else, as a tampered id would.
    const victim = await makeBox({ org: OTHER_ORG, name: "someone-else" });
    fake.plant("img-someone-else", toSnapshotVm(victim), ENV);
    await db.update(vmSnapshot).set({ providerImageId: "img-someone-else" }).where(eq(vmSnapshot.id, row.id));
    assert.equal((await pollSnapshot(snapshotId)).status, "failed");
    const after = await rowOf(snapshotId);
    // The old wording claimed the image was gone. It is not — it exists and it is billing.
    assert.match(after.error ?? "", /refusing to touch it/);
    assert.doesNotMatch(after.error ?? "", /no longer has this image/);
    assert.equal(fake.images.get("img-someone-else")!.deleted, false);
  });

  await check("an operator can delete a failed snapshot whose image is still there", async () => {
    const box = await makeBox({ name: "failed-image" });
    const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id });
    const imageId = (await rowOf(snapshotId)).providerImageId!;
    // Failed row, live image: neither the cap nor the expiry sweep looks at it, so the button is
    // the only way it can ever stop billing.
    await db.update(vmSnapshot).set({ status: "failed", error: "gave up part way" }).where(eq(vmSnapshot.id, snapshotId));
    await pruneExpiredSnapshots();
    await enforceSnapshotCap(box.id, 0);
    assert.equal(fake.images.get(imageId)!.deleted, false, "the sweeps cannot reach it");
    await runDeleteSnapshot(OWNER, { id: snapshotId });
    assert.equal(fake.images.get(imageId)!.deleted, true, "the operator can");
    assert.equal((await rowOf(snapshotId)).status, "deleted");
  });

  await check("a row that says deleted does not vouch for an image that is still there", async () => {
    const box = await makeBox({ name: "zombie" });
    const snapshotId = await snapshotAndFinish(box);
    const imageId = (await rowOf(snapshotId)).providerImageId!;
    // The row says gone, the provider disagrees: that is exactly the leak the check is for.
    await db.update(vmSnapshot).set({ status: "deleted", deletedAt: new Date() }).where(eq(vmSnapshot.id, snapshotId));
    assert.deepEqual(await findOrphanSnapshots(OWNER, { vmId: box.id }), { orphans: [imageId] });
  });

  console.log("\nOperator events stay operator-only (code review, finding 4)");

  await check("a customer reading their own events does not see the operator's", async () => {
    const box = await makeBox({ name: "quiet" });
    const snapshotId = await snapshotAndFinish(box);
    await runDeleteSnapshot(OWNER, { id: snapshotId });
    // What a customer-facing reader asks for.
    const visible = await db
      .select({ type: event.type })
      .from(event)
      .where(and(eq(event.organizationId, ORG), customerVisibleEvents(event.type)));
    const types = new Set(visible.map((r) => r.type));
    for (const hidden of ["vm.snapshot.started", "vm.snapshot.ready", "vm.snapshot.deleted", "admin.vm.snapshot.create", "admin.vm.snapshot.delete"]) {
      assert.ok(!types.has(hidden), `${hidden} must not reach the customer`);
    }
    // And the filter is not simply hiding everything.
    await emit({ type: "vm.delete", organizationId: ORG, payload: {} });
    const after = await db
      .select({ type: event.type })
      .from(event)
      .where(and(eq(event.organizationId, ORG), customerVisibleEvents(event.type)));
    assert.ok(after.some((r) => r.type === "vm.delete"), "ordinary events still come through");
    // The operator's record is still there, with the organization on it, for whoever runs the panel.
    const all = await db.select({ type: event.type }).from(event).where(eq(event.organizationId, ORG));
    assert.ok(all.some((r) => r.type === "admin.vm.snapshot.delete"), "the audit trail is kept");
  });

  console.log("\nA provider that answers immediately (code review, finding 5)");

  await check("a snapshot the provider completes at once still settles properly", async () => {
    const box = await makeBox({ name: "instant" });
    fake.createReturnsReady = true;
    try {
      const { snapshotId } = await runCreateSnapshot(OWNER, { vmId: box.id, stopFirst: true });
      const row = await rowOf(snapshotId);
      assert.equal(row.status, "ready");
      assert.equal(Number(row.sizeGb), 40, "the size was recorded");
      assert.ok(row.readyAt);
      // The three things the old short-circuit skipped.
      assert.ok(!fake.stopped.has(box.hetznerServerId), "the box was started again");
      assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!.status, "running");
      const events = await db
        .select({ type: event.type })
        .from(event)
        .where(and(eq(event.organizationId, ORG), eq(event.type, "vm.snapshot.ready")));
      assert.ok(events.length >= 1, "a ready event was written");
      // And the cap runs: a fourth one evicts the oldest.
      for (let i = 0; i < 3; i++) await runCreateSnapshot(OWNER, { vmId: box.id });
      const rows = await db.query.vmSnapshot.findMany({ where: eq(vmSnapshot.vmId, box.id), orderBy: [vmSnapshot.createdAt] });
      assert.equal(rows.filter((r) => r.status === "ready").length, 3, "the cap ran");
    } finally {
      fake.createReturnsReady = false;
    }
  });

  console.log("\nA locked server is never deleted (code review, findings 6 and 7)");

  await check("a box whose pre-delete snapshot is still copying is left alone by the sweep", async () => {
    const box = await makeBox({ name: "still-copying" });
    process.env.VM_SNAPSHOT_HOOKS = "pre_delete";
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, box.id));
    const snapshot = await snapshotBeforeDelete((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!, OWNER.userId);
    assert.equal(snapshot!.status, "creating");
    // The provider still has the server locked: deleting it now would simply fail.
    const later = new Date(Date.now() + 2 * 60 * 60 * 1000);
    assert.deepEqual(await finishStuckTeardowns(later), { torn: 0 });
    assert.ok(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }), "the box is still there");
    // Once it settles, the same sweep finishes the job.
    fake.finish(snapshot!.providerImageId!, 40);
    await pollSnapshot(snapshot!.id);
    assert.deepEqual(await finishStuckTeardowns(later), { torn: 1 });
    delete process.env.VM_SNAPSHOT_HOOKS;
  });

  await check("the database refuses a second snapshot of one box, not just the read-then-insert check", async () => {
    const box = await makeBox({ name: "raced" });
    await runCreateSnapshot(OWNER, { vmId: box.id });
    // Two requests arriving together both pass `boxBusyReason`; the partial unique index is what
    // actually stops the second from asking the provider for an image it would refuse.
    const racer = db.insert(vmSnapshot).values({
      id: cuid(),
      organizationId: ORG,
      vmId: box.id,
      vmName: box.name,
      vmKind: "agent",
      provider: "hetzner",
      environment: ENV,
      status: "creating",
      label: "the racing one",
    });
    // Drizzle wraps the driver error, so the constraint is on the cause, not the message.
    const failure = await racer.then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(failure, "the second insert must not be allowed");
    const pg = (failure as { cause?: { code?: string; constraint?: string } }).cause ?? (failure as { code?: string; constraint?: string });
    assert.equal(pg.code, "23505", "a unique violation");
    assert.equal(pg.constraint, "vm_snapshot_one_creating_per_vm");
    // And `startSnapshot` turns that into the same words the read-then-insert check uses.
    assert.equal(isUniqueViolation(pg), true);
  });

  console.log("\nThe firewall box");

  await check("the org's firewall box snapshots as kind `firewall`", async () => {
    const fw = await makeBox({ name: "fw", role: "mitm" });
    const { snapshotId } = await startSnapshot({ box: toSnapshotVm(fw), reason: "manual", createdBy: OWNER.userId }).then((r) => ({
      snapshotId: r.id,
    }));
    const row = await rowOf(snapshotId);
    assert.equal(row.vmKind, "firewall");
    assert.equal(fake.images.get(row.providerImageId!)!.labels["cc-vm-kind"], "firewall");
  });

  console.log("\nCost reporting");

  await check("the total is every live image in scope, with the price and the rules named", async () => {
    const box = await makeBox({ name: "billing" });
    await snapshotAndFinish(box, 100);
    const list = await listSnapshots(OWNER.role, { vmId: box.id });
    assert.equal(list.monthlyCost, 1.19, "100 GB at EUR 0.0119/GB/month");
    assert.equal(list.currency, "EUR");
    assert.match(list.priceNote, /0\.0119/);
    assert.equal(list.capPerVm, 3);
    assert.equal(list.ttlDays, SNAPSHOT_TTL_DAYS);
    assert.equal(list.rows[0]!.monthlyCost, 1.19);
  });

  await deleteThrowawayOrg(ORG);
  await deleteThrowawayOrg(OTHER_ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
