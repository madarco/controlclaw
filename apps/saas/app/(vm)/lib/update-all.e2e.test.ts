/**
 * DB-backed test for updating a whole organization in one go (T-100), control-plane side: the plan
 * and every reason a box is skipped, the one-code round trip, the durable run's order, and the gate
 * the agents wait behind.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(vm)/lib/update-all.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { updateBatch, updateBatchItem } from "@/lib/db/schema/update-all";
import { agentKillSwitch } from "@/lib/db/schema/kill-switch";
import { event } from "@/lib/db/schema/events";
import { handoutNextCommand, settleFirewallResult } from "@/app/(mitm)/lib/firewall-commands.server";
import { __clearReleasesCache } from "./releases.server";
import { __clearUpdateAvailableCache } from "./update-available.server";
import {
  BATCH_STALE_MS,
  BATCH_ITEM_QUIET_MS,
  batchMaxMs,
  finishStuckUpdateBatches,
  firewallSettled,
  onUpdateAllCommandResult,
  runCancelUpdateAll,
  runConfirmUpdateAll,
  runGetUpdateBatch,
  runGetUpdatePlan,
  runStartUpdateAll,
  runUpdateBatch,
  settleBatch,
  skipReasonFor,
  newSettleProgress,
  type SettleProbes,
} from "./update-all.server";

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

const ADMIN = { userId: "test-user-ua", memberRole: "admin" };
const MEMBER = { userId: "test-user-ua-ro", memberRole: "member" };

const FW = cuid();
const A1 = cuid();
const A2 = cuid();
const A3 = cuid();

const OLD = "8ae4a29406707fc8510c7027356e374a3b19f1c1";
const NEW = "b1d4e8f30022aa77c1934e8f0b2d5a61c7e40099";
const DAY = 86_400_000;

/**
 * GitHub, stubbed. `updateAvailableFor` asks the commits API for the box's pinned branch; without
 * this the test would either hit the network or get "could not reach GitHub" for every row, which
 * would make every box `unknown_version` and skip the whole plan.
 */
const inngestSends: string[] = [];

function stubNetwork(): void {
  const commits = [
    { sha: NEW, commit: { committer: { date: new Date(Date.now() - 2 * DAY).toISOString() } } },
    { sha: OLD, commit: { committer: { date: new Date(Date.now() - 12 * DAY).toISOString() } } },
  ];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const href = String(url);
    // releases.json at the offered commit: 1.1.0 is the update, and the box's OLD commit is 1.0.0.
    if (href.includes("/contents/releases.json")) {
      const releases = [
        { version: "1.1.0", date: "2026-10-01", changes: ["Phone calls connect faster."] },
        { version: "1.0.0", commit: OLD, date: "2026-09-20", changes: ["First numbered release."] },
      ];
      return new Response(JSON.stringify(releases), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (href.includes("api.github.com")) {
      return new Response(JSON.stringify(commits), { status: 200, headers: { "content-type": "application/json" } });
    }
    // Confirming a batch hands it to Inngest, and the workflow is driven by hand below. Accepting the
    // send keeps that off the failure path AND records it, so "the batch was actually handed over"
    // is a thing this test checks rather than a log line it tolerates.
    if (href.includes("/e/") || href.includes("inngest")) {
      inngestSends.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ ids: ["evt"], status: 200 }), { status: 200, headers: { "content-type": "application/json" } });
    }
    // Everything else is a call this test does not want made: a box being asked for its phase, a
    // firewall being asked for anything. Refusing is what the real code already handles.
    throw new Error("network disabled in this test");
  }) as typeof fetch;
  __clearUpdateAvailableCache();
  __clearReleasesCache();
}

const SOURCE = { repoUrl: "https://github.com/controlclaw/controlclaw-ansible", branch: "main" };

/** A box on `OLD`, so the stubbed `NEW` is an update it would take. */
function software(commit = OLD) {
  return {
    release: { commit, commitDate: new Date(Date.now() - 12 * DAY).toISOString(), installedAt: new Date(Date.now() - 11 * DAY).toISOString() },
  };
}

async function makeBox(id: string, role: "mitm" | "openclaw", name: string, over: Record<string, unknown> = {}) {
  await db.insert(vm).values({
    id,
    organizationId: ORG,
    name,
    provider: "hetzner",
    status: "running",
    role,
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    privateIp: `10.0.0.${id.slice(-1).charCodeAt(0) % 200}`,
    hetznerServerId: Math.floor(Math.random() * 1_000_000),
    lastSeenAt: new Date(),
    ansibleSource: SOURCE as never,
    software: software() as never,
    softwareAt: new Date(),
    diskState: "none",
    ...over,
  } as never);
}

/** The feature flag on the firewall's stored beat, which is what turns the button on. */
async function setUpdateAll(on: boolean, supported = true) {
  await db
    .update(vm)
    .set({ updateState: { supported, updateAll: on, progress: null, at: new Date().toISOString() } as never })
    .where(eq(vm.id, FW));
}

async function plan() {
  __clearUpdateAvailableCache();
  __clearReleasesCache();
  return runGetUpdatePlan(ORG, ADMIN);
}

function rowOf(p: Awaited<ReturnType<typeof plan>>, vmId: string) {
  return p.rows.find((r) => r.vmId === vmId)!;
}

async function items(batchId: string) {
  return db.query.updateBatchItem.findMany({
    where: eq(updateBatchItem.batchId, batchId),
    orderBy: [asc(updateBatchItem.position), asc(updateBatchItem.createdAt)],
  });
}

async function itemOf(batchId: string, vmId: string) {
  return (await db.query.updateBatchItem.findFirst({
    where: and(eq(updateBatchItem.batchId, batchId), eq(updateBatchItem.vmId, vmId)),
  }))!;
}

async function lastCommand(action: string) {
  return db.query.firewallCommand.findFirst({
    where: and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, action)),
    orderBy: [desc(firewallCommand.createdAt)],
  });
}

async function lastEvent(type: string) {
  const rows = await db
    .select()
    .from(event)
    .where(and(eq(event.organizationId, ORG), eq(event.type, type)))
    .orderBy(desc(event.createdAt))
    .limit(1);
  return rows[0];
}

/**
 * Answer the firewall's side of one command, the way a heartbeat result would.
 *
 * It looks the command up by action AND batch id, and settles it with `settleFirewallResult` before
 * calling the handler — the order `firewall.rpc.ts` does it in. Both halves of that matter: the
 * queue keeps rows from earlier cases, and a helper that answered the newest row of a given action
 * would settle an EARLIER batch's change while the test believed it was answering this one.
 */
async function answer(action: string, batchId: string, result: Record<string, unknown>) {
  const rows = await db.query.firewallCommand.findMany({
    where: and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, action)),
    orderBy: [desc(firewallCommand.createdAt)],
  });
  const cmd = rows.find((r) => r.payload.changeId === batchId && (r.status === "queued" || r.status === "sent"));
  assert.ok(cmd, `no open ${action} for ${batchId}`);
  const row = await settleFirewallResult(FW, { command_id: cmd!.id, ok: result.status !== "failed", ...result } as never);
  assert.ok(row, `${action} would not settle`);
  await onUpdateAllCommandResult({ id: FW, organizationId: ORG } as never, {
    action: row!.action,
    payload: row!.payload as Record<string, unknown>,
    result,
  });
  return row!;
}

/** Propose, send a code, confirm it: a batch in `running` with its grant written. */
async function confirmed(): Promise<string> {
  const { batchId } = await runStartUpdateAll(ORG, ADMIN, {});
  await answer("update-all.propose", batchId, {
    status: "awaiting_code",
    data: { changeId: batchId, summary: "Update the software on Your firewall, a1, a2 and a3", sentVia: "telegram:Marco", attemptsLeft: 5 },
  });
  await runConfirmUpdateAll(ORG, ADMIN, batchId, "424242");
  await answer("update-all.confirm", batchId, { status: "applied", data: { changeId: batchId, sentVia: "telegram:Marco", tofu: false } });
  return batchId;
}

/** Steps as plain awaits, exactly what `resize.server.ts`'s test does. */
const stepRun = async <T,>(_name: string, fn: () => Promise<T>) => fn();
const stepSleep = async () => undefined;

/** Probes that answer at once, so the run's waits cost nothing. */
function probes(over: Partial<SettleProbes> = {}): SettleProbes {
  return {
    firewall: async () => ({ done: true, ok: true, why: "" }),
    agent: async () => ({ done: true, ok: true, why: "" }),
    pollMs: 0,
    ...over,
  };
}

/**
 * Back to no batch. Also drains the firewall's command queue, which matters: the queue is FIFO, so
 * a `propose` a case left open is what the NEXT case's `handoutNextCommand` returns, and the
 * assertion about which command carries the code would be reading someone else's.
 */
async function resetBatches() {
  await db.delete(updateBatch).where(eq(updateBatch.organizationId, ORG));
  await db.delete(agentUpdateChange).where(eq(agentUpdateChange.organizationId, ORG));
  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, FW));
}

async function main() {
  stubNetwork();
  ORG = await createThrowawayOrg("update-all");
  console.log(`== setup: a firewall and three agents under ${ORG} ==`);
  await makeBox(FW, "mitm", `mitm-ua-${FW.slice(0, 6)}`);
  await makeBox(A1, "openclaw", `a1-ua-${A1.slice(0, 6)}`);
  await makeBox(A2, "openclaw", `a2-ua-${A2.slice(0, 6)}`);
  await makeBox(A3, "openclaw", `a3-ua-${A3.slice(0, 6)}`);

  console.log("\n== the plan ==");

  await check("a read-only member cannot read the plan or start a batch", async () => {
    await assert.rejects(runGetUpdatePlan(ORG, MEMBER), /permission/);
    await assert.rejects(runStartUpdateAll(ORG, MEMBER, {}), /permission/);
  });

  await check("a firewall that never mentioned update_all cannot hold a batch", async () => {
    const p = await plan();
    assert.equal(p.supported, false);
    assert.match(p.unsupportedReason!, /older than this/);
    assert.equal(p.rows.length, 0);
    await assert.rejects(runStartUpdateAll(ORG, ADMIN, {}), /older than this/);
  });

  await check("the feature flag turns it on, firewall first and then the agents", async () => {
    await setUpdateAll(true);
    const p = await plan();
    assert.equal(p.supported, true);
    assert.equal(p.rows.length, 4);
    assert.equal(p.rows[0]!.role, "mitm", "the firewall is row one");
    assert.equal(p.updatable, 4);
    assert.equal(rowOf(p, A1).available.state, "available");
    assert.equal(rowOf(p, A1).available.shortCommit, NEW.slice(0, 7));
    assert.equal(rowOf(p, A1).installedCommit, OLD.slice(0, 7));
  });

  await check("the plan says first use only for a firewall that has it, with nobody to get codes", async () => {
    const empty = { approved: [], at: new Date().toISOString() };
    const state = (tofu: boolean) => ({ supported: true, updateAll: true, updateTofu: tofu, progress: null, at: new Date().toISOString() });
    await db.update(vm).set({ updateState: state(true) as never, codeRecipients: empty as never }).where(eq(vm.id, FW));
    assert.equal((await plan()).firstUse, true);
    await db.update(vm).set({ updateState: state(false) as never }).where(eq(vm.id, FW));
    assert.equal((await plan()).firstUse, false, "an older firewall still asks for a code (and refuses)");
    await db.update(vm).set({ updateState: state(true) as never, codeRecipients: null }).where(eq(vm.id, FW));
    assert.equal((await plan()).firstUse, false, "a list never reported reads as somebody gets codes");
    await setUpdateAll(true);
  });

  await check("a box already on the newest installable commit is current, not updatable", async () => {
    await db.update(vm).set({ software: software(NEW) as never }).where(eq(vm.id, A3));
    const p = await plan();
    assert.equal(rowOf(p, A3).available.state, "current");
    assert.equal(rowOf(p, A3).skip, null, "current is not the same as skipped");
    assert.equal(p.updatable, 3);
    await db.update(vm).set({ software: software() as never }).where(eq(vm.id, A3));
  });

  await check("every skip reason is decided the same way, and the disk wins over the rest", async () => {
    const base = { killed: false, supported: true, busy: false };
    assert.equal(skipReasonFor({ status: "running", diskState: "locked", role: "openclaw" }, base), "locked");
    assert.equal(skipReasonFor({ status: "running", diskState: "unlocked", role: "openclaw" }, { ...base, killed: true }), "killed");
    assert.equal(skipReasonFor({ status: "resizing", diskState: "none", role: "openclaw" }, base), "resizing");
    assert.equal(skipReasonFor({ status: "off", diskState: "none", role: "openclaw" }, base), "stopped");
    assert.equal(skipReasonFor({ status: "running", diskState: "none", role: "openclaw" }, { ...base, busy: true }), "busy");
    assert.equal(skipReasonFor({ status: "running", diskState: "none", role: "openclaw" }, { ...base, supported: false }), "unsupported");
    assert.equal(skipReasonFor({ status: "running", diskState: "none", role: "openclaw" }, base), null);
    // A locked box that is ALSO stopped reads as locked: it cannot be asked anything at all.
    assert.equal(skipReasonFor({ status: "off", diskState: "locked", role: "openclaw" }, { ...base, killed: true }), "locked");
  });

  await check("a locked, stopped or kill-switched box is listed with its reason, not left out", async () => {
    await db.update(vm).set({ diskState: "locked" }).where(eq(vm.id, A1));
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, A2));
    await db.insert(agentKillSwitch).values({ id: cuid(), organizationId: ORG, vmId: A3, state: "on", source: "agent" });
    const p = await plan();
    assert.equal(p.rows.length, 4, "every box is still in the list");
    assert.equal(rowOf(p, A1).skip, "locked");
    assert.match(rowOf(p, A1).skipText!, /disk is locked/);
    assert.equal(rowOf(p, A2).skip, "stopped");
    assert.equal(rowOf(p, A3).skip, "killed");
    assert.equal(p.updatable, 1, "only the firewall would be updated");
  });

  await check("a box with its own update in flight is skipped as busy, not started twice", async () => {
    await db.update(vm).set({ diskState: "none" }).where(eq(vm.id, A1));
    const own = cuid();
    await db.insert(agentUpdateChange).values({
      id: own,
      organizationId: ORG,
      vmId: A1,
      summary: "Update the software on a1",
      status: "awaiting_code",
    });
    assert.equal(rowOf(await plan(), A1).skip, "busy");
    await db.delete(agentUpdateChange).where(eq(agentUpdateChange.id, own));
    assert.equal(rowOf(await plan(), A1).skip, null);
  });

  await check("back to a clean org: four boxes, all updatable", async () => {
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, A2));
    await db.delete(agentKillSwitch).where(eq(agentKillSwitch.organizationId, ORG));
    assert.equal((await plan()).updatable, 4);
  });

  await check("a box the console cannot check is offered, not skipped", async () => {
    // Stricter than the per-box Update button is the one thing these two controls must not be: that
    // button works on a box we cannot check, so the batch has to as well. It is also what a
    // dev-secured pair looks like — its repo is not on GitHub at all.
    await db.update(vm).set({ ansibleSource: { repoUrl: "https://example.invalid/x", branch: "main" } as never }).where(eq(vm.id, A1));
    const p = await plan();
    const row = rowOf(p, A1);
    assert.equal(row.available.state, "unknown");
    assert.equal(row.skip, null, "not skipped");
    assert.ok(row.available.reason, "but it says why it cannot say what would be installed");
    assert.equal(p.updatable, 4, "and it counts towards Update all");
    // It can be put in a batch, and is named to the firewall like any other box.
    await resetBatches();
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, { vmIds: [A1] });
    assert.equal((await itemOf(id, A1)).state, "queued");
    await db.update(vm).set({ ansibleSource: SOURCE as never }).where(eq(vm.id, A1));
    await resetBatches();
  });

  await check("but a box that IS current is still not updatable", async () => {
    await db.update(vm).set({ software: software(NEW) as never }).where(eq(vm.id, A3));
    const p = await plan();
    assert.equal(rowOf(p, A3).available.state, "current");
    assert.equal(p.updatable, 3);
    await db.update(vm).set({ software: software() as never }).where(eq(vm.id, A3));
  });

  console.log("\n== one code for the batch ==");

  let batchId = "";
  await check("starting queues update-all.propose, naming the boxes and no repo or ref", async () => {
    const started = await runStartUpdateAll(ORG, ADMIN, {});
    batchId = started.batchId;
    const cmd = (await lastCommand("update-all.propose"))!;
    assert.equal(cmd.payload.changeId, batchId);
    const boxes = cmd.payload.boxes as Array<Record<string, string>>;
    assert.equal(boxes.length, 4);
    assert.equal(boxes[0]!.role, "mitm", "the firewall is first in the payload too");
    assert.deepEqual(Object.keys(boxes[1]!).sort(), ["hostname", "name", "role", "vmId"]);
    const json = JSON.stringify(cmd.payload);
    assert.ok(!json.includes("github.com"), "the payload must not carry a repo");
    assert.ok(!json.includes(NEW), "the payload must not carry a ref");
    assert.ok(await lastEvent("org.update.proposed"));
  });

  await check("one item per box, the firewall at position 0 and the agents at 1", async () => {
    const rows = await items(batchId);
    assert.equal(rows.length, 4);
    assert.equal(rows[0]!.role, "mitm");
    assert.equal(rows[0]!.position, 0);
    assert.ok(rows.slice(1).every((r) => r.position === 1));
    assert.ok(rows.every((r) => r.state === "queued"));
    assert.equal(rows[1]!.fromCommit, OLD.slice(0, 7));
    assert.equal(rows[1]!.toCommit, NEW.slice(0, 7));
    // What people read: versions, from the releases file at the offered commit.
    assert.equal(rows[1]!.fromVersion, "1.0.0");
    assert.equal(rows[1]!.toVersion, "1.1.0");
    const view = await runGetUpdateBatch(ORG, ADMIN, batchId);
    assert.equal(view.items[1]!.fromVersion, "1.0.0");
    assert.equal(view.items[1]!.toVersion, "1.1.0");
  });

  await check("a second batch is refused while the first is open", async () => {
    await assert.rejects(runStartUpdateAll(ORG, ADMIN, {}), /already has an update in progress/);
  });

  await check("the firewall's own summary replaces the placeholder — ours never reaches the person", async () => {
    const before = (await runGetUpdateBatch(ORG, ADMIN, batchId)).summary;
    assert.match(before, /4 boxes/, "the placeholder is a count, and is not what is confirmed");
    await answer("update-all.propose", batchId, {
      status: "awaiting_code",
      data: {
        changeId: batchId,
        summary: "Update the software on Your firewall, a1, a2 and a3",
        sentVia: "telegram:Marco",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        attemptsLeft: 5,
      },
    });
    const v = await runGetUpdateBatch(ORG, ADMIN, batchId);
    assert.equal(v.status, "awaiting_code");
    assert.equal(v.sentVia, "telegram:Marco");
    assert.match(v.summary, /Your firewall, a1, a2 and a3/, "the firewall's list is what is stored");
  });

  await check("confirming queues the code as a secret, never in the plain payload", async () => {
    await runConfirmUpdateAll(ORG, ADMIN, batchId, "424242");
    const cmd = (await lastCommand("update-all.confirm"))!;
    assert.deepEqual(cmd.payload, { changeId: batchId });
    assert.ok(cmd.payloadCiphertext, "the code must not be stored in the clear");
    const handed = await handoutNextCommand(FW, new Date());
    assert.equal(handed!.action, "update-all.confirm");
    assert.equal(handed!.payload.code, "424242", "the code is merged in only at hand-out");
  });

  await check("a second confirm while one is in flight is refused rather than burning a try", async () => {
    // The one above is still open on the queue, which is exactly the state this guards.
    await assert.rejects(runConfirmUpdateAll(ORG, ADMIN, batchId, "424242"), /already being checked/);
  });

  await check("a wrong code counts down, and the last one fails the batch", async () => {
    await answer("update-all.confirm", batchId, { status: "invalid_code", message: "Wrong code.", data: { changeId: batchId, attemptsLeft: 2 } });
    assert.equal((await runGetUpdateBatch(ORG, ADMIN, batchId)).attemptsLeft, 2);
    await runConfirmUpdateAll(ORG, ADMIN, batchId, "000000");
    await answer("update-all.confirm", batchId, { status: "invalid_code", message: "Wrong code.", data: { changeId: batchId, attemptsLeft: 0 } });
    const v = await runGetUpdateBatch(ORG, ADMIN, batchId);
    assert.equal(v.status, "failed");
    assert.match(v.error!, /Too many wrong codes/);
  });

  await check("an expired code expires the batch on the next read", async () => {
    await resetBatches();
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, {});
    await db
      .update(updateBatch)
      .set({ status: "awaiting_code", expiresAt: new Date(Date.now() - 1000) })
      .where(eq(updateBatch.id, id));
    const v = await runGetUpdateBatch(ORG, ADMIN, id);
    assert.equal(v.status, "expired");
    assert.equal(v.error, "The code expired");
  });

  console.log("\n== the durable run ==");

  await check("a confirmed batch goes to running, records who confirmed it, and says so", async () => {
    await resetBatches();
    batchId = await confirmed();
    const v = await runGetUpdateBatch(ORG, ADMIN, batchId);
    assert.equal(v.status, "running");
    assert.equal(v.tofu, false);
    assert.equal(v.sentVia, "telegram:Marco");
    assert.ok(v.startedAt, "the run has a start time");
    // And it was actually handed to Inngest, which is the only thing that starts the run in prod.
    assert.ok(inngestSends.some((b) => b.includes("org/update.requested") && b.includes(batchId)), "the batch reached Inngest");
    const ev = await lastEvent("org.update.started");
    assert.ok(ev);
    assert.equal((ev!.payload as Record<string, unknown>).boxes, 4);
  });

  await check("the run does the firewall first, then every agent, and ends done", async () => {
    const order: string[] = [];
    const out = await runUpdateBatch(
      batchId,
      async (name, fn) => {
        order.push(name);
        return fn();
      },
      stepSleep,
      probes(),
    );
    assert.deepEqual(out, { done: 4, failed: 0, skipped: 0 });
    // The firewall is started AND waited for before the first agent is started at all. The wait is
    // several steps now (`pollUntilSettled` runs one per poll, so the invocation is never held open
    // for half an hour), so this looks at the last of them.
    const firstAgentStart = order.findIndex((n) => n.startsWith("start-") && n !== "start-firewall");
    const lastFirewallWait = order.map((n, i) => (n.startsWith("wait-firewall") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    assert.ok(lastFirewallWait > 0, "the firewall was waited for");
    assert.ok(order.indexOf("start-firewall") < lastFirewallWait, "started before waited for");
    assert.ok(lastFirewallWait < firstAgentStart, "no agent starts until the firewall is settled");
    assert.equal((await runGetUpdateBatch(ORG, ADMIN, batchId)).status, "done");
  });

  await check("each box got a per-box change row, so every existing page reads its run", async () => {
    const rows = await db.query.agentUpdateChange.findMany({ where: eq(agentUpdateChange.organizationId, ORG) });
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.status === "applied"), "applied from the start: the batch's code already confirmed them");
    assert.ok(rows.every((r) => r.sentVia === "telegram:Marco"), "the batch's channel is carried onto each row");
    assert.ok(rows.every((r) => r.tofu === false));
    for (const item of await items(batchId)) assert.ok(item.changeId, "every item points at its change row");
  });

  await check("and the per-box Activity lines exist alongside the batch's own", async () => {
    assert.ok(await lastEvent("firewall.update.started"), "the firewall's own line");
    assert.ok(await lastEvent("agent.update.started"), "an agent's own line");
    const fin = await lastEvent("org.update.finished");
    assert.ok(fin);
    assert.equal((fin!.payload as Record<string, unknown>).done, 4);
  });

  await check("the firewall asks its grant to be spent per box, one command each", async () => {
    const applies = await db.query.firewallCommand.findMany({
      where: and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, "update-all.apply")),
    });
    assert.equal(applies.length, 4);
    const forFirewall = applies.find((c) => c.payload.vmId === FW)!;
    assert.equal(forFirewall.payload.role, "mitm");
    assert.equal(forFirewall.payload.hostname, "", "the firewall applies to itself; there is no hostname");
    const forAgent = applies.find((c) => c.payload.vmId === A1)!;
    assert.ok(String(forAgent.payload.hostname).length > 0, "an agent has to be reachable by name");
  });

  await check("one agent failing does not stop the others", async () => {
    await resetBatches();
    const id = await confirmed();
    const out = await runUpdateBatch(
      id,
      stepRun,
      stepSleep,
      probes({
        agent: async (vmId) =>
          vmId === A2 ? { done: true, ok: false, why: "no commit on main is at least 24h old yet" } : { done: true, ok: true, why: "" },
      }),
    );
    assert.deepEqual(out, { done: 3, failed: 1, skipped: 0 });
    assert.equal((await itemOf(id, A2)).state, "failed");
    assert.match((await itemOf(id, A2)).error!, /24h old/);
    assert.equal((await itemOf(id, A1)).state, "done");
    assert.equal((await itemOf(id, A3)).state, "done");
    // Still `done`, not `failed`: the batch did what it could, and the row says which did not.
    assert.equal((await runGetUpdateBatch(ORG, ADMIN, id)).status, "done");
  });

  await check("the firewall failing takes the agents' rows to skipped, with the reason", async () => {
    await resetBatches();
    const id = await confirmed();
    const order: string[] = [];
    const out = await runUpdateBatch(
      id,
      async (name, fn) => {
        order.push(name);
        return fn();
      },
      stepSleep,
      probes({ firewall: async () => ({ done: true, ok: false, why: "your firewall's update stopped" }) }),
    );
    assert.deepEqual(out, { done: 0, failed: 1, skipped: 3 });
    assert.equal((await itemOf(id, FW)).state, "failed");
    for (const a of [A1, A2, A3]) {
      const row = await itemOf(id, a);
      assert.equal(row.state, "skipped");
      assert.match(row.skipReason!, /your firewall’s own update did not finish/);
    }
    // Nothing was even started: an agent's first download would have gone nowhere.
    assert.ok(!order.some((n) => n.startsWith("start-") && n !== "start-firewall"), "no agent was started");
    // Nothing updated at all, so the batch itself failed.
    assert.equal((await runGetUpdateBatch(ORG, ADMIN, id)).status, "failed");
  });

  console.log("\n== the gate the agents wait behind (T-97) ==");

  /** Put the firewall in a given reported state, all timestamps relative to a run's start. */
  async function beat(runStart: Date, phase: string | null, opts: { atOffsetMs?: number; seenOffsetMs?: number } = {}) {
    await db
      .update(vm)
      .set({
        lastSeenAt: new Date(runStart.getTime() + (opts.seenOffsetMs ?? 1000)),
        updateState: {
          supported: true,
          updateAll: true,
          progress: phase ? { phase, detail: "ansible-pull", ref: null, at: null } : null,
          at: new Date(runStart.getTime() + (opts.atOffsetMs ?? 1000)).toISOString(),
        } as never,
      })
      .where(eq(vm.id, FW));
  }

  await check("a firewall that has not reported since the run began is not settled", async () => {
    const runStart = new Date();
    await db.update(vm).set({ lastSeenAt: new Date(runStart.getTime() - 60_000) }).where(eq(vm.id, FW));
    const s = await firewallSettled(ORG, runStart, newSettleProgress());
    assert.equal(s.done, false);
    assert.match(s.why, /report in again/);
  });

  await check("a beat from before the run began is not this run's first report", async () => {
    const runStart = new Date();
    await beat(runStart, "done", { atOffsetMs: -5000 });
    const s = await firewallSettled(ORG, runStart, newSettleProgress());
    assert.equal(s.done, false);
    assert.match(s.why, /first report/);
  });

  await check("a `done` this run never started is NOT enough — the run has to be seen running", async () => {
    // The bug this guards, and the reason the whole feature could have shipped broken: `runStartedAt`
    // is when the control plane QUEUED the apply, and the firewall polls every five seconds — so
    // there is a window in which an ordinary beat carries the PREVIOUS run's `done` from a state
    // file this run has not touched yet. Opening the gate there starts every agent against a
    // firewall that has not begun installing.
    const runStart = new Date();
    await beat(runStart, "done");
    const s = await firewallSettled(ORG, runStart, newSettleProgress());
    assert.equal(s.done, false, "a stale done must not open the gate");
    assert.match(s.why, /start installing/);
  });

  await check("once the run has been seen running, `done` settles it", async () => {
    const runStart = new Date();
    const seen = newSettleProgress();
    await beat(runStart, "installing");
    let s = await firewallSettled(ORG, runStart, seen);
    assert.equal(s.done, false);
    assert.equal(seen.sawRunning, true, "the poll remembers it saw the run");
    await beat(runStart, "done");
    s = await firewallSettled(ORG, runStart, seen);
    assert.equal(s.done, true);
    assert.equal(s.ok, true);
  });

  await check("a reported failure is settled and not ok, once the run was seen", async () => {
    const runStart = new Date();
    const seen = newSettleProgress();
    await beat(runStart, "installing");
    await firewallSettled(ORG, runStart, seen);
    await beat(runStart, "failed");
    const s = await firewallSettled(ORG, runStart, seen);
    assert.equal(s.done, true);
    assert.equal(s.ok, false);
  });

  await check("an encrypted firewall whose tang has not answered since the run is NOT settled", async () => {
    const runStart = new Date();
    const seen = newSettleProgress();
    await beat(runStart, "installing");
    await firewallSettled(ORG, runStart, seen);
    // The T-97 shape exactly: the run finished, the box looks healthy everywhere, and the only
    // thing wrong is that its tang has not served a thumbprint since.
    await db.update(vm).set({ diskState: "unlocked", diskTangAt: new Date(runStart.getTime() - 60_000) }).where(eq(vm.id, FW));
    await beat(runStart, "done");
    const s = await firewallSettled(ORG, runStart, seen);
    assert.equal(s.done, false, "an agent behind this firewall would be locked at its next boot");
    assert.match(s.why, /disk service to answer/);
  });

  await check("once tang answers again, the gate opens", async () => {
    const runStart = new Date(Date.now() - 10_000);
    const seen = newSettleProgress();
    await beat(runStart, "installing");
    await firewallSettled(ORG, runStart, seen);
    await db.update(vm).set({ diskTangAt: new Date() }).where(eq(vm.id, FW));
    await beat(runStart, "done");
    const s = await firewallSettled(ORG, runStart, seen);
    assert.equal(s.done, true);
    assert.equal(s.ok, true);
  });

  await check("an unencrypted firewall is not waited on for a tang it does not have", async () => {
    const runStart = new Date(Date.now() - 10_000);
    const seen = newSettleProgress();
    await db.update(vm).set({ diskState: "none", diskTangAt: null }).where(eq(vm.id, FW));
    await beat(runStart, "installing");
    await firewallSettled(ORG, runStart, seen);
    await beat(runStart, "done");
    const s = await firewallSettled(ORG, runStart, seen);
    assert.equal(s.done, true);
    assert.equal(s.ok, true);
  });

  console.log("\n== a firewall that finishes between polls (prod, 2026-09-30) ==");

  // The batch item's commits, as `runStartUpdateAll` writes them: short, from the plan.
  const TARGET = { fromCommit: OLD.slice(0, 7), toCommit: NEW.slice(0, 7) };

  await check("a `done` on the target commit settles it, though no beat ever carried a running phase", async () => {
    // The prod shape: the base image fast path finishes in under two minutes and the firewall does
    // not beat while it runs, so the first beat after the run already says `done`, on the new commit.
    const runStart = new Date(Date.now() - 10_000);
    await db.update(vm).set({ diskState: "none", diskTangAt: null, software: software(NEW) as never }).where(eq(vm.id, FW));
    await beat(runStart, "done");
    const seen = newSettleProgress();
    const s = await firewallSettled(ORG, runStart, seen, TARGET);
    assert.equal(s.done, true, s.why);
    assert.equal(s.ok, true);
    assert.equal(seen.sawRunning, false, "it settled on the commit, not on having seen the run");
  });

  await check("a `done` on the OLD commit, never seen running, is a leftover and keeps waiting", async () => {
    const runStart = new Date(Date.now() - 10_000);
    await db.update(vm).set({ software: software(OLD) as never }).where(eq(vm.id, FW));
    await beat(runStart, "done");
    const s = await firewallSettled(ORG, runStart, newSettleProgress(), TARGET);
    assert.equal(s.done, false, "the previous run's done must not open the gate");
    assert.match(s.why, /start installing/);
  });

  await check("without a known target commit it falls back to waiting to see the run", async () => {
    const runStart = new Date(Date.now() - 10_000);
    await db.update(vm).set({ software: software(NEW) as never }).where(eq(vm.id, FW));
    await beat(runStart, "done");
    for (const target of [
      { fromCommit: TARGET.fromCommit, toCommit: null },
      { fromCommit: null, toCommit: TARGET.toCommit },
      { fromCommit: TARGET.toCommit, toCommit: TARGET.toCommit },
    ]) {
      const s = await firewallSettled(ORG, runStart, newSettleProgress(), target);
      assert.equal(s.done, false, JSON.stringify(target));
      assert.match(s.why, /start installing/);
    }
  });

  await check("the target commit does not skip the tang check", async () => {
    const runStart = new Date(Date.now() - 10_000);
    await db.update(vm).set({ software: software(NEW) as never, diskState: "unlocked", diskTangAt: new Date(runStart.getTime() - 60_000) }).where(eq(vm.id, FW));
    await beat(runStart, "done");
    const s = await firewallSettled(ORG, runStart, newSettleProgress(), TARGET);
    assert.equal(s.done, false);
    assert.match(s.why, /disk service to answer/);
  });

  await check("nor the check that the firewall has reported since the run was queued", async () => {
    const runStart = new Date(Date.now() - 10_000);
    await db.update(vm).set({ diskState: "none", diskTangAt: null, software: software(NEW) as never }).where(eq(vm.id, FW));
    await beat(runStart, "done", { atOffsetMs: -5000 });
    const s = await firewallSettled(ORG, runStart, newSettleProgress(), TARGET);
    assert.equal(s.done, false);
    assert.match(s.why, /first report/);
  });
  await db.update(vm).set({ software: software(OLD) as never, diskState: "none", diskTangAt: null }).where(eq(vm.id, FW));

  await check("the workflow hands each probe its item's from and to commits", async () => {
    await resetBatches();
    const id = await confirmed();
    const seenTargets = new Map<string, unknown>();
    const out = await runUpdateBatch(
      id,
      stepRun,
      stepSleep,
      probes({
        firewall: async (_org, _at, _seen, target) => {
          seenTargets.set(FW, target);
          return { done: true, ok: true, why: "" };
        },
        agent: async (vmId, _at, _seen, target) => {
          seenTargets.set(vmId, target);
          return { done: true, ok: true, why: "" };
        },
      }),
    );
    assert.equal(out.done, 4);
    for (const box of [FW, A1, A2, A3]) {
      const t = seenTargets.get(box) as { fromCommit: string; toCommit: string };
      assert.equal(t.fromCommit, OLD.slice(0, 7), "fromCommit");
      assert.equal(t.toCommit, NEW.slice(0, 7), "toCommit");
    }
  });

  await check("under Inngest's replay, a run seen installing in one poll still settles on `done` in a later one", async () => {
    // Every poll after a `step.sleep` is a new invocation that replays the earlier polls from their
    // memoised results without running them. `seen` set inside an earlier poll's callback used to be
    // lost there, so "seen running, then done" in two polls could never open the gate.
    await resetBatches();
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, { vmIds: [FW] });
    await answer("update-all.propose", id, {
      status: "awaiting_code",
      data: { changeId: id, summary: "Update the software on Your firewall", sentVia: "telegram:Marco", attemptsLeft: 5 },
    });
    await runConfirmUpdateAll(ORG, ADMIN, id, "424242");
    await answer("update-all.confirm", id, { status: "applied", data: { changeId: id, sentVia: "telegram:Marco", tofu: false } });

    const memo = new Map<string, unknown>();
    const NEXT = Symbol("next invocation");
    // One new step per invocation, then the request ends: what Inngest does.
    const replayRun = async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
      if (memo.has(name)) return memo.get(name) as T;
      // Serialised, as Inngest stores it: only what the step returned comes back on replay.
      const v = await fn();
      memo.set(name, v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
      throw NEXT;
    };
    const replaySleep = async (name: string) => {
      if (memo.has(name)) return;
      memo.set(name, null);
      throw NEXT;
    };
    let calls = 0;
    const replayProbes: SettleProbes = {
      pollMs: 1,
      agent: async () => ({ done: true, ok: true, why: "" }),
      // First poll: installing. Every poll after: `done`, which a fresh `seen` would not trust
      // (the fake reports no commit, so only `sawRunning` can settle it).
      firewall: async (_org, _at, seen) => {
        calls++;
        if (calls === 1) {
          seen.sawRunning = true;
          return { done: false, ok: false, why: "installing" };
        }
        return seen.sawRunning ? { done: true, ok: true, why: "" } : { done: false, ok: false, why: "waiting for your firewall to start installing" };
      },
    };
    let out: Awaited<ReturnType<typeof runUpdateBatch>> | null = null;
    for (let i = 0; i < 50 && !out; i++) {
      try {
        out = await runUpdateBatch(id, replayRun, replaySleep, replayProbes);
      } catch (e) {
        if (e !== NEXT) throw e;
      }
    }
    assert.ok(out, "the run finished within 50 invocations");
    assert.equal(calls, 2, "settled on the second poll, not after the budget");
    assert.equal((await itemOf(id, FW)).state, "done");
  });

  await check("an agent whose run finished while it was not answering settles on the commit it reports", async () => {
    // The agent goes quiet part way through every run (it restarts its own daemon). A run that
    // finishes in that gap is never seen running; the `ref` its `done` carries proves it.
    const { generateEd25519Keypair } = await import("./crypto");
    const { agentSettled } = await import("./update-all.server");
    const keys = generateEd25519Keypair();
    await db.update(vm).set({ saasPrivateKey: keys.privateKey, saasPublicKey: keys.publicKey } as never).where(eq(vm.id, A1));
    const before = globalThis.fetch;
    let ref = NEW;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      if (new URL(String(url)).pathname === "/__cc/agent/update") {
        return new Response(JSON.stringify({ pinned: true, phase: "done", detail: "updated", ref, at: new Date().toISOString() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return before(url as RequestInfo, init);
    }) as typeof fetch;
    try {
      const runStart = new Date(Date.now() - 10_000);
      let s = await agentSettled(A1, runStart, newSettleProgress(), TARGET);
      assert.equal(s.done, true, s.why);
      assert.equal(s.ok, true);
      // The previous run's `done` names the commit it installed, the old one: keep waiting.
      ref = OLD;
      s = await agentSettled(A1, runStart, newSettleProgress(), TARGET);
      assert.equal(s.done, false, "a leftover done must not settle an agent");
      assert.match(s.why, /start installing/);
      // Unchanged: once seen running, `done` settles it whatever the commit.
      const seen = newSettleProgress();
      seen.sawRunning = true;
      s = await agentSettled(A1, runStart, seen, TARGET);
      assert.equal(s.done, true);
    } finally {
      globalThis.fetch = before;
    }
  });

  await check("the brain keeps its role in the plan, proposal, stored item and batch view", async () => {
    await resetBatches();
    await db.update(vm).set({ role: "gbrain" }).where(eq(vm.id, A3));
    try {
      assert.equal(rowOf(await plan(), A3).role, "gbrain");
      const { batchId } = await runStartUpdateAll(ORG, ADMIN, {});
      assert.equal((await itemOf(batchId, A3)).role, "gbrain");
      const view = await runGetUpdateBatch(ORG, ADMIN, batchId);
      assert.equal(view.items.find((i) => i.vmId === A3)?.role, "gbrain");
      const boxes = (await lastCommand("update-all.propose"))!.payload.boxes as Array<{ vmId: string; role: string }>;
      assert.equal(boxes.find((b) => b.vmId === A3)?.role, "gbrain");
    } finally {
      await db.update(vm).set({ role: "openclaw" }).where(eq(vm.id, A3));
      await resetBatches();
    }
  });

  for (const fails of [false, true]) {
    await check(`a brain batch ${fails ? "fails with the reported error" : "settles on its new release"}`, async () => {
      await resetBatches();
      const { generateEd25519Keypair } = await import("./crypto");
      const { agentSettled } = await import("./update-all.server");
      const keys = generateEd25519Keypair();
      await db.update(vm).set({ role: "gbrain", saasPrivateKey: keys.privateKey, saasPublicKey: keys.publicKey }).where(eq(vm.id, A3));
      const before = globalThis.fetch;
      let polls = 0;
      let statusReads = 0;
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        if (new URL(String(url)).pathname === "/__cc/agent/update") {
          polls++;
          const phase = fails ? (polls === 1 ? "running" : "failed") : "done";
          return Response.json({ pinned: true, phase, ref: "dev-branch", detail: fails ? "ansible-pull exited 2 at: Install GBrain" : "updated", at: new Date().toISOString() });
        }
        if (new URL(String(url)).pathname === "/__cc/agent/status") {
          statusReads++;
          return Response.json({ active: true, status: "active", software: software(NEW) });
        }
        return before(url as RequestInfo, init);
      }) as typeof fetch;
      try {
        const id = await confirmed();
        const out = await runUpdateBatch(id, stepRun, stepSleep, probes({
          agent: (vmId, started, seen, target) => vmId === A3
            ? agentSettled(vmId, started, seen, target)
            : Promise.resolve({ done: true, ok: true, why: "" }),
        }));
        assert.equal(out.done, fails ? 3 : 4);
        assert.equal(out.failed, fails ? 1 : 0);
        const item = await itemOf(id, A3);
        assert.equal(item.role, "gbrain");
        assert.equal(item.state, fails ? "failed" : "done");
        if (fails) assert.match(item.error!, /Install GBrain/);
        const apply = (await db.query.firewallCommand.findMany({ where: eq(firewallCommand.action, "update-all.apply") }))
          .find((c) => c.payload.changeId === id && c.payload.vmId === A3);
        assert.equal(apply?.payload.role, "gbrain");
        assert.ok(apply?.payload.hostname);
        assert.equal("ref" in apply!.payload, false, "the box chooses its own pinned ref");
        assert.equal(polls, fails ? 2 : 1, "no timeout or leftover done is needed");
        assert.equal(statusReads, fails ? 0 : 1);
        const brain = await db.query.vm.findFirst({ where: eq(vm.id, A3) });
        assert.equal(brain?.software?.release?.commit, fails ? OLD : NEW, "refresh the release left stale by the startup report");
        await resetBatches();
        await db.update(vm).set({ diskState: "locked" }).where(eq(vm.id, A3));
        const skipped = rowOf(await plan(), A3);
        assert.equal(skipped.role, "gbrain");
        assert.equal(skipped.skip, "locked");
        const { batchId } = await runStartUpdateAll(ORG, ADMIN, {});
        assert.equal((await itemOf(batchId, A3)).state, "skipped");
        assert.equal((await itemOf(batchId, A3)).role, "gbrain");
      } finally {
        globalThis.fetch = before;
        await db.update(vm).set({ role: "openclaw", diskState: "none", software: software() as never }).where(eq(vm.id, A3));
        await resetBatches();
      }
    });
  }

  console.log("\n== narrowing, cancelling, and the sweep ==");

  await check("naming one box puts only that box in the batch, and lists the rest as skipped", async () => {
    await resetBatches();
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, { vmIds: [A1] });
    const rows = await items(id);
    assert.equal(rows.length, 4, "every box is still listed");
    assert.equal((await itemOf(id, A1)).state, "queued");
    for (const other of [FW, A2, A3]) {
      const row = await itemOf(id, other);
      // NOT `current`. These boxes all have an update waiting; they were simply not asked for.
      // Calling them up to date would be an affirmative claim that they are on the newest version,
      // which is worse than leaving them out of the list.
      assert.equal(row.state, "skipped", `${row.name} must not be called up to date`);
      assert.match(row.skipReason!, /Not part of this update/);
    }
    const boxes = (await lastCommand("update-all.propose"))!.payload.boxes as Array<Record<string, string>>;
    assert.equal(boxes.length, 1, "and only the one box is named to the firewall");
    assert.equal(boxes[0]!.vmId, A1);
  });

  await check("a box that cannot be updated is dropped before the firewall is asked", async () => {
    await resetBatches();
    await db.update(vm).set({ diskState: "locked" }).where(eq(vm.id, A2));
    await assert.rejects(runStartUpdateAll(ORG, ADMIN, { vmIds: [A2] }), /nothing to update/);
    await db.update(vm).set({ diskState: "none" }).where(eq(vm.id, A2));
  });

  await check("cancelling stops what has not started and leaves what has", async () => {
    await resetBatches();
    const id = await confirmed();
    await db.update(updateBatchItem).set({ state: "updating" }).where(and(eq(updateBatchItem.batchId, id), eq(updateBatchItem.vmId, FW)));
    await runCancelUpdateAll(ORG, ADMIN, id);
    const v = await runGetUpdateBatch(ORG, ADMIN, id);
    assert.equal(v.status, "cancelled");
    // The box carries on installing — there is no stopping an Ansible run — but its ROW is settled,
    // because nothing would settle it later. The two reasons say which happened.
    assert.equal((await itemOf(id, FW)).state, "skipped");
    assert.match((await itemOf(id, FW)).skipReason!, /Already installing/);
    assert.equal((await itemOf(id, A1)).state, "skipped");
    assert.match((await itemOf(id, A1)).skipReason!, /cancelled before this box started/);
    assert.ok(await lastCommand("update-all.cancel"), "the firewall is told to drop its grant");
    assert.ok(await lastEvent("org.update.cancelled"));
  });

  await check("a cancelled batch does not block the next one", async () => {
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, {});
    assert.ok(id);
    await resetBatches();
  });

  await check("the workflow refuses a batch that is not running, so a retry starts nothing", async () => {
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, {});
    const out = await runUpdateBatch(id, stepRun, stepSleep, probes());
    assert.deepEqual(out, { done: 0, failed: 0, skipped: 0 });
    assert.equal((await itemOf(id, FW)).state, "queued", "nothing was started on a batch still waiting for its code");
  });

  await check("a box already up to date IS called up to date, and only that one", async () => {
    await resetBatches();
    await db.update(vm).set({ software: software(NEW) as never }).where(eq(vm.id, A3));
    const { batchId: id } = await runStartUpdateAll(ORG, ADMIN, { vmIds: [A1] });
    assert.equal((await itemOf(id, A3)).state, "current");
    assert.equal((await itemOf(id, A2)).state, "skipped");
    await db.update(vm).set({ software: software() as never }).where(eq(vm.id, A3));
  });

  await check("a box whose own confirmed update is still running is skipped, not started twice", async () => {
    await resetBatches();
    // `applied` is the status a CONFIRMED single-box update sits at while the box installs, which is
    // exactly the box a batch must not start a second Ansible run on.
    const own = cuid();
    await db.insert(agentUpdateChange).values({
      id: own,
      organizationId: ORG,
      vmId: A1,
      summary: "Update the software on a1",
      status: "applied",
    });
    assert.equal(rowOf(await plan(), A1).skip, "busy");
    // And an ancient one does not block the box for ever.
    await db.update(agentUpdateChange).set({ createdAt: new Date(Date.now() - 48 * 3600_000) }).where(eq(agentUpdateChange.id, own));
    assert.equal(rowOf(await plan(), A1).skip, null);
    await db.delete(agentUpdateChange).where(eq(agentUpdateChange.id, own));
  });

  await check("a box whose own update FINISHED earlier today is offered again, not busy (T-108)", async () => {
    // The production state of 2026-09-30: the firewall and the one agent were each updated on their
    // own that morning, both runs finished, and a newer release landed. `applied` is where a
    // confirmed change stays for good, so a plan that read every `applied` row of the last 24 hours
    // as "a run in flight" skipped both boxes, `updatable` was 0, and "Update everything" was
    // nowhere, while both pages said "Update available".
    await resetBatches();
    await db.update(vm).set({ status: "off" }).where(inArray(vm.id, [A2, A3]));
    const threeHoursAgo = new Date(Date.now() - 3 * 3600_000);
    const fwRun = cuid();
    const agentRun = cuid();
    await db.insert(agentUpdateChange).values([
      { id: fwRun, organizationId: ORG, vmId: FW, summary: "Update the software on your firewall", status: "applied", createdAt: threeHoursAgo, updatedAt: threeHoursAgo },
      { id: agentRun, organizationId: ORG, vmId: A1, summary: "Update the software on a1", status: "applied", createdAt: threeHoursAgo, updatedAt: threeHoursAgo },
    ]);
    // The firewall's beat since then says its run is `done`. The agent has no `update_state` at all
    // (that column is the firewall's), and cannot be asked right now: neither may count against it.
    await db
      .update(vm)
      .set({
        updateState: {
          supported: true,
          updateAll: true,
          progress: { phase: "done", detail: "updated to main", ref: "main", at: threeHoursAgo.toISOString() },
          at: new Date().toISOString(),
        } as never,
      })
      .where(eq(vm.id, FW));
    await db.update(vm).set({ updateState: null }).where(eq(vm.id, A1));

    try {
      const p = await plan();
      assert.equal(rowOf(p, FW).skip, null, "the firewall's finished run is not in flight");
      assert.equal(rowOf(p, A1).skip, null, "the agent's finished run is not in flight");
      assert.equal(rowOf(p, FW).available.state, "available");
      assert.equal(rowOf(p, A1).available.state, "available");
      assert.equal(p.updatable, 2, "two boxes behind: the button is offered");

      // A firewall that is still installing stays busy, and one box behind is not enough for the button.
      await db
        .update(vm)
        .set({
          updateState: {
            supported: true,
            updateAll: true,
            progress: { phase: "installing", detail: "installing", ref: "main", at: new Date().toISOString() },
            at: new Date().toISOString(),
          } as never,
        })
        .where(eq(vm.id, FW));
      const q = await plan();
      assert.equal(rowOf(q, FW).skip, "busy", "a run that reports installing is in flight");
      assert.equal(q.updatable, 1);
    } finally {
      await db.delete(agentUpdateChange).where(inArray(agentUpdateChange.id, [fwRun, agentRun]));
      await db.update(vm).set({ status: "running" }).where(inArray(vm.id, [A2, A3]));
      await setUpdateAll(true);
    }
  });

  await check("cancelling settles the rows that were installing, so nothing spins for ever", async () => {
    await resetBatches();
    const id = await confirmed();
    await db.update(updateBatchItem).set({ state: "updating" }).where(and(eq(updateBatchItem.batchId, id), eq(updateBatchItem.vmId, FW)));
    await db.update(updateBatchItem).set({ state: "backing_up" }).where(and(eq(updateBatchItem.batchId, id), eq(updateBatchItem.vmId, A1)));
    await runCancelUpdateAll(ORG, ADMIN, id);
    // Nothing settles these later: the workflow returns early on a batch that is not `running`, and
    // the sweep only looks at `running` batches. So they have to be settled here.
    for (const box of [FW, A1]) {
      const row = await itemOf(id, box);
      assert.equal(row.state, "skipped");
      assert.match(row.skipReason!, /Already installing/);
      assert.ok(row.finishedAt, "and it has an end time");
    }
  });

  await check("a cancelled batch gets no `finished` line on top of its `cancelled` one", async () => {
    await resetBatches();
    const id = await confirmed();
    await runCancelUpdateAll(ORG, ADMIN, id);
    const before = await lastEvent("org.update.finished");
    // The workflow still runs its last step on a batch that was cancelled under it.
    await settleBatch(id);
    const after = await lastEvent("org.update.finished");
    assert.equal(after?.id, before?.id, "settleBatch must say nothing about a batch it did not close");
    assert.equal((await runGetUpdateBatch(ORG, ADMIN, id)).status, "cancelled", "and must not overwrite the status");
  });

  await check("a row the firewall already refused keeps its reason, and the wait stops at once", async () => {
    await resetBatches();
    const id = await confirmed();
    // `update-all.apply` answers on the heartbeat, so a refusal ("that box was not in the batch you
    // confirmed", a grant that ran out, a box that would not start) settles the row within seconds.
    // Without the short-circuit the wait polled that box for its whole 45-minute budget and then
    // wrote "it did not finish in time" over the reason the firewall actually gave.
    let agentPolls = 0;
    const out = await runUpdateBatch(
      id,
      stepRun,
      stepSleep,
      probes({
        firewall: async () => ({ done: true, ok: true, why: "" }),
        agent: async (vmId) => {
          agentPolls++;
          // Stand in for the heartbeat landing between the apply and the first poll.
          await db
            .update(updateBatchItem)
            .set({ state: "failed", error: "Your firewall would not start this box.", finishedAt: new Date() })
            .where(and(eq(updateBatchItem.batchId, id), eq(updateBatchItem.vmId, vmId)));
          return { done: false, ok: false, why: "installing" };
        },
      }),
    );
    assert.equal(out.failed, 3, "every agent settled");
    assert.equal(out.done, 1, "and the firewall still finished");
    for (const a of [A1, A2, A3]) {
      assert.match((await itemOf(id, a)).error!, /would not start this box/, "the firewall's own reason survives");
    }
    assert.ok(agentPolls <= 6, `the wait gave up at once, not after the budget (${agentPolls} polls)`);
  });

  await check("a per-box Update is refused while a batch is already running that box", async () => {
    await resetBatches();
    const id = await confirmed();
    await db.update(updateBatchItem).set({ state: "updating" }).where(and(eq(updateBatchItem.batchId, id), eq(updateBatchItem.vmId, A1)));
    // The mirror of the `busy` skip. A batch's per-box rows are `applied`, so `openChange` sees
    // nothing open and the per-box button would start a SECOND Ansible run on a box mid-install.
    const { runStartUpdate } = await import("@/app/(agents)/lib/agent-update.server");
    await assert.rejects(runStartUpdate(ORG, ADMIN, A1), /whole organization that is already in progress/);
    // A box the batch is not running is unaffected. The batch has done the firewall by then.
    await db
      .update(updateBatchItem)
      .set({ state: "skipped", skipReason: "not this one" })
      .where(and(eq(updateBatchItem.batchId, id), eq(updateBatchItem.vmId, A2)));
    await db.update(vm).set({ software: software(NEW) as never }).where(eq(vm.id, FW));
    __clearUpdateAvailableCache();
    try {
      await assert.doesNotReject(runStartUpdate(ORG, ADMIN, A2));
    } finally {
      await db.update(vm).set({ software: software() as never }).where(eq(vm.id, FW));
      await db.delete(agentUpdateChange).where(and(eq(agentUpdateChange.organizationId, ORG), eq(agentUpdateChange.vmId, A2)));
    }
  });

  await check("a per-box Update is refused while the firewall has newer software waiting", async () => {
    await resetBatches();
    const { runStartUpdate } = await import("@/app/(agents)/lib/agent-update.server");
    // The firewall is on OLD and NEW is waiting: the agent's run would install a role that needs the
    // firewall's own update first (T-updfail: its update hosts live on the firewall).
    __clearUpdateAvailableCache();
    await assert.rejects(runStartUpdate(ORG, ADMIN, A2), /Update your firewall first/);
    assert.equal(
      (await db.query.agentUpdateChange.findMany({ where: and(eq(agentUpdateChange.organizationId, ORG), eq(agentUpdateChange.vmId, A2)) })).length,
      0,
      "nothing was proposed",
    );
    // Once the firewall is current, the same button works.
    await db.update(vm).set({ software: software(NEW) as never }).where(eq(vm.id, FW));
    __clearUpdateAvailableCache();
    try {
      await assert.doesNotReject(runStartUpdate(ORG, ADMIN, A2));
    } finally {
      await db.update(vm).set({ software: software() as never }).where(eq(vm.id, FW));
      await db.delete(agentUpdateChange).where(and(eq(agentUpdateChange.organizationId, ORG), eq(agentUpdateChange.vmId, A2)));
    }
    // A firewall the console could not check is not a reason to refuse: that is every box in a
    // GitHub outage.
    const saved = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("GitHub is down");
    }) as typeof fetch;
    __clearUpdateAvailableCache();
    try {
      await assert.doesNotReject(runStartUpdate(ORG, ADMIN, A2));
    } finally {
      globalThis.fetch = saved;
      __clearUpdateAvailableCache();
      await db.delete(agentUpdateChange).where(and(eq(agentUpdateChange.organizationId, ORG), eq(agentUpdateChange.vmId, A2)));
    }
  });

  await check("the sweep settles a run nobody finished, and leaves a fresh one alone", async () => {
    await resetBatches();
    const id = await confirmed();
    // Fresh: left alone, so a slow batch is never raced.
    assert.equal(await finishStuckUpdateBatches(), 0);
    assert.equal((await runGetUpdateBatch(ORG, ADMIN, id)).status, "running");
    await db.update(updateBatch).set({ startedAt: new Date(Date.now() - BATCH_STALE_MS - 60_000) }).where(eq(updateBatch.id, id));
    // Past the threshold, but a row was touched a minute ago: the workflow is waiting on an agent
    // whose migration still reports progress (T-oc114). Left alone.
    await db.update(updateBatchItem).set({ updatedAt: new Date(Date.now() - 60_000) }).where(eq(updateBatchItem.batchId, id));
    assert.equal(await finishStuckUpdateBatches(), 0);
    // Quiet for longer than BATCH_ITEM_QUIET_MS: nobody is waiting on it any more.
    await db.update(updateBatchItem).set({ updatedAt: new Date(Date.now() - BATCH_ITEM_QUIET_MS - 60_000) }).where(eq(updateBatchItem.batchId, id));
    assert.equal(await finishStuckUpdateBatches(), 1);
    const v = await runGetUpdateBatch(ORG, ADMIN, id);
    assert.equal(v.status, "failed");
    assert.match((await itemOf(id, FW)).error!, /Nobody finished this update/);
  });

  await check("the sweep settles a batch past the longest migration even while a row is touched", async () => {
    await resetBatches();
    const id = await confirmed();
    await db.update(updateBatch).set({ startedAt: new Date(Date.now() - batchMaxMs((await items(id)).filter((i) => i.role !== "mitm").length) - 60_000) }).where(eq(updateBatch.id, id));
    await db.update(updateBatchItem).set({ updatedAt: new Date() }).where(eq(updateBatchItem.batchId, id));
    assert.equal(await finishStuckUpdateBatches(), 1);
  });

  console.log("\n== teardown ==");
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
