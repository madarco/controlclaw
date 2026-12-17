/**
 * DB-backed test for the firewall updating itself, control-plane side: the consent round trip,
 * what the heartbeat records, and the one guard that decides whether the console may reboot a box
 * that is quiet because it is re-provisioning itself.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/firewall-update.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { handoutNextCommand, queueFirewallCommand } from "./firewall-commands.server";
import { recoveryFor, runGetFirewall } from "./firewall.rpc";
import {
  firewallRunState,
  runCancelFirewallUpdate,
  runConfirmFirewallUpdate,
  runGetFirewallUpdate,
  runGetFirewallUpdateChange,
  runStartFirewallUpdate,
} from "./firewall-update.server";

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

const keys = generateEd25519Keypair();
const boxId = cuid();
const ADMIN = { userId: "test-user-fwu", memberRole: "admin" };
const MEMBER = { userId: "test-user-fwu-ro", memberRole: "member" };

type Progress = { phase: string; detail: string | null; ref: string | null; at: string | null };

function req(body: unknown, token: string): Request {
  return new Request("http://x/api/vm-agent/firewall", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function box() {
  return (await db.query.vm.findFirst({ where: eq(vm.id, boxId) }))!;
}

/** The box beats; `lastSeenAt` is bumped, so call `goQuiet` afterwards when that matters. */
async function beat(token: string, extra: Record<string, unknown> = {}) {
  const res = await firewallPOST(req({ proxy: "active", uptime_s: 30, ...extra }, token));
  assert.equal(res.status, 200, `heartbeat rejected: ${res.status}`);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

async function goQuiet(minutesAgo = 5) {
  await db.update(vm).set({ lastSeenAt: new Date(Date.now() - minutesAgo * 60_000) }).where(eq(vm.id, boxId));
}

/** The console refuses to start an update on a box that is not reporting, so wake it first. */
async function wake() {
  await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, boxId));
}

const upServer = { status: "running", checkedAt: new Date().toISOString() };

/** `at` is the control-plane stamp (when a beat carrying this landed), which is what the guard reads. */
async function setProgress(progress: Progress | null, supported = true, atMsAgo = 0) {
  const at = new Date(Date.now() - atMsAgo).toISOString();
  await db.update(vm).set({ updateState: { supported, progress: progress as never, at } }).where(eq(vm.id, boxId));
}

/** Rewind an applied change so the guard sees a run that started a while ago. */
async function ageAppliedChange(changeId: string, minutesAgo: number) {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  await db.update(agentUpdateChange).set({ createdAt: at, updatedAt: at }).where(eq(agentUpdateChange.id, changeId));
}

async function latestChange() {
  return (await db.query.agentUpdateChange.findFirst({
    where: eq(agentUpdateChange.vmId, boxId),
    orderBy: [desc(agentUpdateChange.createdAt)],
  }))!;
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
 * Take commands off the queue the way beats do until the expected one comes up, and answer it.
 * The queue is FIFO and cancels from earlier tests are still in it, so taking just one would
 * settle the wrong command.
 */
async function takeAndAnswer(token: string, action: string, result: (id: string) => Record<string, unknown>) {
  for (let i = 0; i < 10; i++) {
    const handed = await handoutNextCommand(boxId, new Date());
    assert.ok(handed, `nothing queued for the box while waiting for ${action}`);
    if (handed.action !== action) continue;
    await beat(token, { results: [result(handed.id)] });
    return handed;
  }
  throw new Error(`${action} was never queued`);
}

async function main() {
  ORG = await createThrowawayOrg("fw-update");
  console.log(`== setup: a running firewall box under ${ORG} ==`);
  await db.insert(vm).values({
    id: boxId,
    organizationId: ORG,
    name: `mitm-upd-${boxId.slice(0, 6)}`,
    provider: "hetzner",
    status: "running",
    role: "mitm",
    secured: true,
    ramGb: 4,
    zone: "eu",
    serverType: "cx23",
    privateIp: "10.0.0.2",
    hetznerServerId: 424243,
    vmPublicKey: keys.publicKey,
    lastSeenAt: new Date(),
  });
  const token = await signJwt({ vmId: boxId }, keys.privateKey);

  await check("a box that never mentions self-update is not offered the button", async () => {
    await beat(token);
    const v = await runGetFirewallUpdate(ORG, ADMIN);
    assert.equal(v.supported, false);
    assert.equal(v.progress, null);
  });

  await check("the heartbeat's feature flag is what turns the button on", async () => {
    await beat(token, { features: ["self_update"], update: { phase: "idle", detail: null, ref: null, at: null } });
    assert.equal((await runGetFirewallUpdate(ORG, ADMIN)).supported, true);
    // An older build that says nothing must not wipe what the box last told us.
    await beat(token);
    assert.equal((await runGetFirewallUpdate(ORG, ADMIN)).supported, true);
  });

  await check("a read-only member cannot read the update, where the code was sent, or its progress", async () => {
    await assert.rejects(runGetFirewallUpdate(ORG, MEMBER), /permission/);
    await assert.rejects(runStartFirewallUpdate(ORG, MEMBER), /permission/);
  });

  let changeId = "";
  await check("starting queues firewall-update.propose, naming nothing but the change", async () => {
    const started = await runStartFirewallUpdate(ORG, ADMIN);
    changeId = started.changeId;
    const queued = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.mitmVmId, boxId), orderBy: [desc(firewallCommand.createdAt)] }))!;
    assert.equal(queued.action, "firewall-update.propose");
    assert.deepEqual(queued.payload, { changeId });
    assert.equal((await latestChange()).summary, "Update the software on your firewall");
    assert.ok(await lastEvent("firewall.update.proposed"));
  });

  await check("a second update is refused while the first is open", async () => {
    await assert.rejects(runStartFirewallUpdate(ORG, ADMIN), /already has an update in progress/);
  });

  await check("the box asking for a code moves the change to awaiting_code", async () => {
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({
      command_id: id,
      ok: true,
      status: "awaiting_code",
      message: "",
      data: { changeId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 },
    }));
    const v = await runGetFirewallUpdateChange(ORG, ADMIN, changeId);
    assert.equal(v.status, "awaiting_code");
    assert.equal(v.sentVia, "telegram:Marco");
  });

  await check("confirming queues the code as a secret, never in the plain payload", async () => {
    await runConfirmFirewallUpdate(ORG, ADMIN, changeId, "424242");
    const row = (await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.mitmVmId, boxId), eq(firewallCommand.action, "firewall-update.confirm")),
      orderBy: [desc(firewallCommand.createdAt)],
    }))!;
    assert.deepEqual(row.payload, { changeId });
    assert.ok(row.payloadCiphertext, "the code must not be stored in the clear");
    const handed = await handoutNextCommand(boxId, new Date());
    assert.equal(handed!.payload.code, "424242", "the code is merged in only at hand-out");
    // The same beat carries the confirm result AND the box's first progress, so the order the two
    // are written in decides whether that first report looks like it belongs to this run.
    await beat(token, {
      results: [{ command_id: handed!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, sentVia: "telegram:Marco", phase: "resolving" } }],
      features: ["self_update"],
      update: { phase: "resolving", detail: "Starting…", ref: null, at: new Date().toISOString() },
    });
    assert.equal((await runGetFirewallUpdateChange(ORG, ADMIN, changeId)).status, "applied");
    const settled = (await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))!;
    const stampedAt = Date.parse((await box()).updateState!.at);
    assert.ok(
      stampedAt >= (settled.updatedAt ?? settled.createdAt).getTime(),
      "the beat's update state must be stamped after the result it arrived with, or the run's first report reads as the previous run's",
    );
    const live = await runGetFirewallUpdate(ORG, ADMIN);
    assert.equal(live.updating, true);
    assert.equal(live.progress!.phase, "resolving", "the progress line must appear on the first beat, not the second");
  });

  await check("the activity feed says firewall, not agent", async () => {
    const started = await lastEvent("firewall.update.started");
    assert.ok(started, "a firewall update must not be filed as an agent update");
    assert.equal((started!.payload as { summary?: string }).summary, "Update the software on your firewall");
  });

  // ---- the guard that keeps the console from rebooting a box mid-run ----

  await check("while the box reports a run, no recovery is offered", async () => {
    await setProgress({ phase: "running", detail: "ansible-pull abc123", ref: "abc123", at: new Date().toISOString() });
    await goQuiet();
    const state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, true);
    // `runGetFirewall` cannot be used for this assertion here: probing Hetzner needs a token this
    // box does not have, so the answer would be "unknown" whatever the guard said.
    assert.equal(recoveryFor(upServer, null, { inFlight: true, stalled: false }).action, null, "a reboot here kills the Ansible run half way through");
    assert.equal((await runGetFirewall(ORG, "admin")).reachable, false);
  });

  await check("a run that has gone quiet since before the last beat still counts", async () => {
    // No progress reported yet at all: the first beat carrying a phase has not landed.
    await setProgress(null);
    await goQuiet();
    assert.equal((await firewallRunState(await box(), new Date())).updating, true);
  });

  await check("a run that stopped reporting long ago releases the guard", async () => {
    // The box died mid-run. Without an age-out this row says `running` forever and the console
    // refuses every recovery action, including the rebuild that is the only way back.
    await ageAppliedChange(changeId, 90);
    await setProgress({ phase: "running", detail: "ansible-pull abc123", ref: "abc123", at: new Date(Date.now() - 60 * 60_000).toISOString() }, true, 60 * 60_000);
    await goQuiet();
    assert.equal((await firewallRunState(await box(), new Date())).updating, false);
    assert.equal(recoveryFor(upServer, null, { inFlight: false, stalled: false }).action, "reboot");
  });

  await check("an applied run that never reported anything releases the guard after a few minutes", async () => {
    await setProgress(null);
    await ageAppliedChange(changeId, 30);
    await goQuiet();
    assert.equal((await firewallRunState(await box(), new Date())).updating, false);
  });

  await check("a finished run releases the guard and the page shows the outcome", async () => {
    await setProgress({ phase: "done", detail: "updated to abc123", ref: "abc123", at: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, 5));
    const state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, false);
    assert.equal(state.progressIsCurrent, true);
    assert.equal((await runGetFirewallUpdate(ORG, ADMIN)).progress!.phase, "done");
  });

  await check("the PREVIOUS run's `done` does not make the next run look finished", async () => {
    // update.json keeps the last run's result until cc-reprovision overwrites it, and the beat
    // carrying it landed before this run began. Reading it unfiltered would hand the console a
    // reboot button through the whole of the next run.
    await wake();
    const second = await runStartFirewallUpdate(ORG, ADMIN);
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({ command_id: id, ok: true, status: "applied", message: "", data: { changeId: second.changeId, tofu: false, phase: "resolving" } }));
    await goQuiet();
    const state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, true, "the stored `done` landed before this run started");
    assert.equal(state.progressIsCurrent, false);
    // And the page must not print "Up to date." in the middle of an update.
    assert.equal((await runGetFirewallUpdate(ORG, ADMIN)).progress, null);
    await runCancelFirewallUpdate(ORG, ADMIN, second.changeId);
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.id, second.changeId));
  });

  await check("a change only waiting for a code has started nothing, so recovery stays available", async () => {
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.vmId, boxId));
    await setProgress(null);
    await wake();
    const pending = await runStartFirewallUpdate(ORG, ADMIN);
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({
      command_id: id,
      ok: true,
      status: "awaiting_code",
      message: "",
      data: { changeId: pending.changeId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 },
    }));
    await goQuiet();
    assert.equal((await firewallRunState(await box(), new Date())).updating, false, "nobody has typed the code; nothing is running");
    assert.equal(recoveryFor(upServer, null, { inFlight: false, stalled: false }).action, "reboot");
    await runCancelFirewallUpdate(ORG, ADMIN, pending.changeId);
  });

  await check("the first report of a run is trusted even though it predates the change", async () => {
    // The ordering that used to break this: the beat carrying the confirm result ALSO carries the
    // box's first `resolving`, and the result is processed first — so the change is stamped a
    // moment after the report the box wrote. Comparing the two clocks hid the progress line and
    // let `updating` fall back to a five-minute timer while ansible-pull was still going.
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.vmId, boxId));
    await wake();
    const run = await runStartFirewallUpdate(ORG, ADMIN);
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({
      command_id: id,
      ok: true,
      status: "applied",
      message: "",
      data: { changeId: run.changeId, tofu: false, phase: "resolving" },
    }));
    // Written on the box a few seconds BEFORE the change row was stamped here.
    const applied = (await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, run.changeId) }))!;
    const boxWroteAt = new Date((applied.updatedAt ?? applied.createdAt).getTime() - 5_000).toISOString();
    // The box's own timestamp is older than the change; the beat that carried it is not.
    await setProgress({ phase: "resolving", detail: "Starting…", ref: null, at: boxWroteAt });
    const state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, true);
    assert.equal(state.progressIsCurrent, true, "the page must show the run it just started");
    assert.equal((await runGetFirewallUpdate(ORG, ADMIN)).progress!.phase, "resolving");
  });

  await check("a stale running phase stops being shown as well as stopping the guard", async () => {
    // The box started a run an hour ago, said `running`, then died.
    const at = new Date(Date.now() - 90 * 60_000);
    await db.update(agentUpdateChange).set({ createdAt: at, updatedAt: at }).where(eq(agentUpdateChange.vmId, boxId));
    await setProgress({ phase: "running", detail: "ansible-pull abc123", ref: "abc123", at: new Date(Date.now() - 60 * 60_000).toISOString() }, true, 60 * 60_000);
    const state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, false);
    assert.equal(state.progressIsCurrent, false, "a run that died is not still installing");
    assert.equal((await runGetFirewallUpdate(ORG, ADMIN)).progress, null);
  });

  await check("an agent's change cannot be driven through the firewall's endpoints", async () => {
    // Both kinds live in agent_update_change. Without a vmId clause, confirming or cancelling an
    // agent's changeId here would settle the AGENT's update — expired, or cancelled outright.
    const agentId = cuid();
    await db.insert(vm).values({
      id: agentId,
      organizationId: ORG,
      name: `agent-${agentId.slice(0, 6)}`,
      provider: "hetzner",
      status: "running",
      role: "openclaw",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
    });
    const agentChange = cuid();
    await db.insert(agentUpdateChange).values({
      id: agentChange,
      organizationId: ORG,
      vmId: agentId,
      summary: "Update the software on an agent",
      status: "awaiting_code",
      createdAt: new Date(),
    });
    await wake();
    await assert.rejects(runGetFirewallUpdateChange(ORG, ADMIN, agentChange), /gone/);
    await assert.rejects(runConfirmFirewallUpdate(ORG, ADMIN, agentChange, "424242"), /gone/);
    await runCancelFirewallUpdate(ORG, ADMIN, agentChange);
    const after = (await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, agentChange) }))!;
    assert.equal(after.status, "awaiting_code", "the agent's update must be untouched");
    await db.delete(vm).where(eq(vm.id, agentId));
  });

  await check("a run that bricked the box still leaves the rebuild reachable", async () => {
    // The reboot is withheld for the whole run — it would kill a live ansible-pull. The rebuild
    // must NOT be, past the point where the silence stops looking like a normal quiet window:
    // a half-applied role is what a rebuild exists for, and withholding both left a bricked
    // firewall with nothing at all to press.
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.vmId, boxId));
    await wake();
    const run = await runStartFirewallUpdate(ORG, ADMIN);
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({
      command_id: id,
      ok: true,
      status: "applied",
      message: "",
      data: { changeId: run.changeId, tofu: false, phase: "resolving" },
    }));

    // Started five minutes ago, last heard from two minutes ago: a normal quiet window.
    await ageAppliedChange(run.changeId, 5);
    await setProgress({ phase: "running", detail: "ansible-pull abc123", ref: "abc123", at: new Date().toISOString() }, true, 2 * 60_000);
    await goQuiet();
    let state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, true);
    assert.equal(state.stalled, false);
    assert.equal(recoveryFor(upServer, null, { inFlight: state.updating, stalled: state.stalled }).action, null);

    // Started forty minutes ago, silent for thirty: still "in flight" by the 45-minute rule, and
    // nothing like a quiet window any more.
    await ageAppliedChange(run.changeId, 40);
    await setProgress({ phase: "running", detail: "ansible-pull abc123", ref: "abc123", at: new Date().toISOString() }, true, 30 * 60_000);
    state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, true, "the box never said it finished");
    assert.equal(state.stalled, true);
    const r = recoveryFor(upServer, null, { inFlight: state.updating, stalled: state.stalled });
    assert.equal(r.action, "rebuild", "a bricked firewall must have something to press");

    // A missing server is a rebuild whatever the run is doing — there is nothing left to reboot.
    assert.equal(
      recoveryFor({ status: "missing", checkedAt: new Date().toISOString() }, null, { inFlight: true, stalled: false }).action,
      "rebuild",
    );
    // A powered-off server likewise: the run is over either way, and powering on is harmless.
    assert.equal(
      recoveryFor({ status: "off", checkedAt: new Date().toISOString() }, null, { inFlight: true, stalled: false }).action,
      "power_on",
    );
  });

  await check("an ancient applied change does not make a box look mid-update", async () => {
    const old = new Date(Date.now() - 40 * 24 * 60 * 60_000);
    await db.update(agentUpdateChange).set({ createdAt: old, updatedAt: old }).where(eq(agentUpdateChange.vmId, boxId));
    await setProgress({ phase: "running", detail: "something", ref: null, at: new Date().toISOString() });
    const state = await firewallRunState(await box(), new Date());
    assert.equal(state.updating, false, "a run from last month is not in flight");
  });

  await check("a result cannot settle a change belonging to the other kind of box", async () => {
    // `update.` answers are about an agent; `firewall-update.` answers are about this box. Mixing
    // them would let one box's result expire another box's in-flight update.
    const agentId = cuid();
    await db.insert(vm).values({
      id: agentId,
      organizationId: ORG,
      name: `agent2-${agentId.slice(0, 6)}`,
      provider: "hetzner",
      status: "running",
      role: "openclaw",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
    });
    const agentChange = cuid();
    await db.insert(agentUpdateChange).values({
      id: agentChange,
      organizationId: ORG,
      vmId: agentId,
      summary: "Update the software on an agent",
      status: "awaiting_code",
      createdAt: new Date(),
    });
    // A firewall-update result naming the AGENT's change must be ignored.
    const cmd = await queueFirewallCommand({
      organizationId: ORG,
      mitmVmId: boxId,
      action: "firewall-update.propose",
      payload: { changeId: agentChange },
      now: new Date(),
    });
    await handoutNextCommand(boxId, new Date());
    await beat(token, { results: [{ command_id: cmd.id, ok: false, status: "expired", message: "", data: { changeId: agentChange } }] });
    const after = (await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, agentChange) }))!;
    assert.equal(after.status, "awaiting_code", "the agent's update must be untouched");
    await db.delete(vm).where(eq(vm.id, agentId));
  });

  await check("a refusal from the box becomes a failed change with the box's own wording", async () => {
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.vmId, boxId));
    await wake();
    const refused = await runStartFirewallUpdate(ORG, ADMIN);
    await takeAndAnswer(token, "firewall-update.propose", (id) => ({
      command_id: id,
      ok: false,
      status: "failed",
      // T-83's wording: what is actually wrong, and where the way out is.
      message: "Nobody is set to get confirmation codes. 2 people the agent approved can be added on the Firewall page. Your firewall cannot be updated until then.",
      data: { changeId: refused.changeId, noRecipients: true, agentAllowed: 2 },
    }));
    const v = await runGetFirewallUpdateChange(ORG, ADMIN, refused.changeId);
    assert.equal(v.status, "failed");
    assert.match(String(v.error), /Nobody is set to get confirmation codes/);
    assert.match(String(v.error), /can be added on the Firewall page/);
  });

  console.log("== teardown ==");
  await db.delete(event).where(eq(event.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails === 0 ? "\n🎉 firewall self-update tests passed" : `\n💥 ${fails} failed`);
  process.exit(fails);
}

void main();
