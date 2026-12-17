/**
 * DB-backed test for the kill switch's control-plane logic: stopping queues a command and needs no
 * code, lifting needs one, the heartbeat moves the rows, a firewall that forgot a stop is sent it
 * again, and a firewall that is down blocks the release instead of quietly skipping consent.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(kill)/lib/kill-switch.e2e.test.ts"
 *      (needs the local Postgres and SECRETS_ENCRYPTION_KEY)
 *
 * Nothing here reaches the network. The agent rows deliberately have no `saasPrivateKey`, so the
 * control plane's own `stopVm` fails locally the way it would against a box that cannot be reached,
 * and the fallback cases use a box with no `hetznerServerId`, which is refused before any API call.
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentKillSwitch, killSwitch, killSwitchChange } from "@/lib/db/schema/kill-switch";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { runCancelKill, runConfirmKill, runEngageKill, runGetKillChange, runGetKillSwitch, runReleaseKill } from "./kill-switch.server";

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
const mitmId = cuid();
const ocId = cuid();
const oc2Id = cuid();
const USER = "test-user-kill";
const ADMIN = { userId: USER, memberRole: "admin" };
const MEMBER = { userId: USER, memberRole: "member" };

function req(url: string, body: unknown, token?: string): Request {
  return new Request(`http://x${url}`, {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** One heartbeat from the org's firewall, with whatever it claims to be holding. */
async function beat(results: unknown[] = [], kill?: unknown) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const body: Record<string, unknown> = { proxy: "active", features: ["kill_switch"], results };
  if (kill !== undefined) body.kill = kill;
  const res = await firewallPOST(req("/api/vm-agent/firewall", body, token));
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

async function handout(): Promise<{ id: string; action: string; payload: Record<string, unknown> }> {
  const r = await beat();
  assert.ok(r.command, "a command was queued for the firewall");
  return r.command!;
}

const changeRow = async (id: string) => (await db.query.killSwitchChange.findFirst({ where: eq(killSwitchChange.id, id) }))!;
const agentRow = async (vmId: string) => db.query.agentKillSwitch.findFirst({ where: eq(agentKillSwitch.vmId, vmId) });
const orgRow = async () => db.query.killSwitch.findFirst({ where: eq(killSwitch.organizationId, ORG) });
async function lastEvent(type: string) {
  const rows = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type))).orderBy(desc(event.createdAt)).limit(1);
  return rows[0];
}

/** Put the organisation back to "nothing stopped" without going through the firewall. */
async function reset() {
  await db.delete(killSwitchChange).where(eq(killSwitchChange.organizationId, ORG));
  await db.delete(agentKillSwitch).where(eq(agentKillSwitch.organizationId, ORG));
  await db.delete(killSwitch).where(eq(killSwitch.organizationId, ORG));
  await db.update(firewallCommand).set({ status: "done" }).where(eq(firewallCommand.organizationId, ORG));
  await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, mitmId));
}

/** The applied result a firewall sends back for a command it carried out. */
function applied(commandId: string, vmIds: string[], over: Record<string, unknown> = {}) {
  return {
    command_id: commandId,
    ok: true,
    status: "applied",
    message: "",
    data: { agents: vmIds.map((vmId) => ({ vmId, name: vmId, stopped: true, error: null })), ...over },
  };
}

async function main() {
  ORG = await createThrowawayOrg("kill");
  console.log(`== setup: mitm + two agent boxes under ${ORG} ==`);
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-kill-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `kill-bot-${ocId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
    { id: oc2Id, organizationId: ORG, name: `kill-bot2-${oc2Id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
  ]);

  console.log("kill switch (control plane)");

  await check("nothing is stopped to begin with, and the one button is offered", async () => {
    const v = await runGetKillSwitch(ORG, "admin");
    assert.equal(v.engaged, false);
    assert.equal(v.stoppedCount, 0);
    assert.equal(v.agents.length, 2);
    assert.equal(v.blocked.engage, null);
    assert.equal(v.canManage, true);
    assert.equal(v.firewallReachable, true);
  });

  await check("a member may look but not touch it", async () => {
    assert.equal((await runGetKillSwitch(ORG, "member")).canManage, false);
    await assert.rejects(runEngageKill(ORG, MEMBER, {}), /permission/);
    await assert.rejects(runReleaseKill(ORG, MEMBER, {}), /permission/);
  });

  await check("a firewall box cannot itself be stopped: it is what does the stopping", async () => {
    await assert.rejects(runEngageKill(ORG, ADMIN, { vmId: mitmId }), /doesn’t stop firewall boxes/);
  });

  await check("another organization's agent is not found", async () => {
    const other = await createThrowawayOrg("kill-2");
    await assert.rejects(runEngageKill(other, ADMIN, { vmId: ocId }), /not found/i);
    await deleteThrowawayOrg(other);
  });

  // ---- engaging -----------------------------------------------------------

  let changeId = "";
  await check("stopping everything queues one command and needs NO code", async () => {
    await reset();
    ({ changeId } = await runEngageKill(ORG, ADMIN, {}));
    const row = await changeRow(changeId);
    assert.equal(row.kind, "engage");
    assert.equal(row.scope, "org");
    assert.equal(row.status, "queued");
    assert.equal(row.summary, "Emergency stop on every agent");
    const command = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId!) }))!;
    assert.equal(command.action, "kill.engage");
    assert.equal(command.payloadCiphertext, null, "nothing secret rides an engage");
    const named = (command.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId).sort();
    assert.deepEqual(named, [ocId, oc2Id].sort(), "the firewall keeps no registry, so the command names the boxes");
  });

  await check("the console says stopped straight away, before the firewall has answered", async () => {
    const v = await runGetKillSwitch(ORG, "admin");
    assert.equal(v.engaged, true);
    assert.equal(v.stoppedCount, 2);
    assert.deepEqual(new Set(v.agents.map((a) => a.state)), new Set(["engaging"]));
    assert.equal((await orgRow())?.engaged, true);
  });

  await check("pending requests for those agents are denied", async () => {
    // Made before the stop below, so this one checks the sweep on a fresh engage.
    await reset();
    const pendingId = cuid();
    await db.insert(permissionRequest).values({ id: pendingId, organizationId: ORG, vmId: ocId, kind: "egress", title: "GET api.example.com", status: "pending" });
    await runEngageKill(ORG, ADMIN, {});
    const after = (await db.query.permissionRequest.findFirst({ where: eq(permissionRequest.id, pendingId) }))!;
    assert.equal(after.status, "denied");
  });

  await check("it is on the Activity feed with who and how it is being held", async () => {
    const e = await lastEvent("kill_switch.engaged");
    assert.ok(e, "an event was written");
    assert.equal(e!.actorUserId, USER);
    assert.equal((e!.payload as { scope: string }).scope, "org");
    assert.equal((e!.payload as { enforcement: string }).enforcement, "firewall");
  });

  await check("the firewall's answer settles the rows and records what each box actually did", async () => {
    await reset();
    ({ changeId } = await runEngageKill(ORG, ADMIN, {}));
    const command = await handout();
    await beat([
      {
        command_id: command.id,
        ok: true,
        status: "applied",
        message: "",
        data: {
          summary: "Emergency stop on every agent",
          agents: [
            { vmId: ocId, name: "kill-bot", stopped: true, error: null },
            // The one that matters: cut off, but the box would not stop the process.
            { vmId: oc2Id, name: "kill-bot2", stopped: false, error: "The agent did not answer in time." },
          ],
        },
      },
    ]);
    assert.equal((await changeRow(changeId)).status, "applied");
    const a = (await agentRow(ocId))!;
    const b = (await agentRow(oc2Id))!;
    assert.equal(a.state, "on");
    assert.equal(a.enforcement, "firewall");
    assert.equal(a.openclawStopped, true);
    assert.equal(b.openclawStopped, false, "a stop the box did not confirm must not be reported as confirmed");
    assert.equal(b.lastError, "The agent did not answer in time.");
  });

  await check("one agent can be stopped on its own, and the other is untouched", async () => {
    await reset();
    const { changeId: id } = await runEngageKill(ORG, ADMIN, { vmId: ocId });
    const row = await changeRow(id);
    assert.equal(row.scope, "agent");
    assert.equal(row.vmId, ocId);
    assert.match(row.summary, /^Emergency stop on /);
    const command = await handout();
    assert.equal(command.payload.vmId, ocId);
    await beat([applied(command.id, [ocId])]);
    assert.equal((await agentRow(ocId))!.state, "on");
    assert.equal((await agentRow(oc2Id))?.state ?? "off", "off");
    const v = await runGetKillSwitch(ORG, "admin");
    assert.equal(v.engaged, false, "one agent's stop is not the organisation's");
    assert.equal(v.stoppedCount, 1);
  });

  // ---- releasing ----------------------------------------------------------

  await check("lifting it asks the firewall, which asks for a code", async () => {
    await reset();
    const engage = await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    assert.equal((await changeRow(engage.changeId)).status, "applied");

    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    assert.equal((await changeRow(id)).kind, "release");
    assert.deepEqual(new Set((await runGetKillSwitch(ORG, "admin")).agents.map((a) => a.state)), new Set(["releasing"]));
    const command = await handout();
    assert.equal(command.action, "kill.release");
    await beat([
      {
        command_id: command.id,
        ok: true,
        status: "awaiting_code",
        message: "",
        data: { sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 },
      },
    ]);
    const row = await changeRow(id);
    assert.equal(row.status, "awaiting_code");
    assert.equal(row.sentVia, "telegram:Marco");
    // Still stopped: nothing is lifted until the code comes back.
    assert.equal((await agentRow(ocId))!.state, "releasing");
    assert.equal((await runGetKillSwitch(ORG, "admin")).stoppedCount, 2);

    await runConfirmKill(ORG, ADMIN, id, "424242");
    const confirm = await handout();
    assert.equal(confirm.action, "kill.confirm");
    assert.equal(confirm.payload.changeId, id);
  });

  await check("the code rides the encrypted half and is wiped when the firewall takes it", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    const release = await handout();
    await beat([
      { command_id: release.id, ok: true, status: "awaiting_code", message: "", data: { sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } },
    ]);
    await runConfirmKill(ORG, ADMIN, id, "424242");
    // The one just queued, not any `kill.confirm` this org has ever had: an earlier case in this
    // file leaves a settled one behind, whose ciphertext was wiped at hand-out exactly as it should
    // have been — and picking that one up made this assertion pass or fail on row order.
    const queued = (await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "kill.confirm"), eq(firewallCommand.status, "queued")),
      orderBy: [desc(firewallCommand.createdAt)],
    }))!;
    assert.ok(queued.payloadCiphertext, "the code is stored as ciphertext");
    assert.equal(JSON.stringify(queued.payload).includes("424242"), false);
    const handed = await handout();
    assert.equal(handed.payload.code, "424242", "the firewall gets it in the clear, once");
    const after = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, queued.id) }))!;
    assert.equal(after.payloadCiphertext, null, "and the row does not keep it");
  });

  await check("a confirmed release puts everything back", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    const release = await handout();
    await beat([
      { command_id: release.id, ok: true, status: "awaiting_code", message: "", data: { sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } },
    ]);
    await runConfirmKill(ORG, ADMIN, id, "424242");
    const confirm = await handout();
    await beat([{ command_id: confirm.id, ok: true, status: "applied", message: "", data: { agents: [{ vmId: ocId, stopped: false, error: null }, { vmId: oc2Id, stopped: false, error: null }], tofu: false } }]);
    assert.equal((await changeRow(id)).status, "applied");
    assert.equal((await orgRow())!.engaged, false);
    const v = await runGetKillSwitch(ORG, "admin");
    assert.equal(v.stoppedCount, 0);
    assert.ok(await lastEvent("kill_switch.released"));
  });

  await check("a wrong code that runs out of tries leaves the agents stopped", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    const release = await handout();
    await beat([
      { command_id: release.id, ok: true, status: "awaiting_code", message: "", data: { sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } },
    ]);
    await runConfirmKill(ORG, ADMIN, id, "000000");
    const confirm = await handout();
    await beat([{ command_id: confirm.id, ok: false, status: "invalid_code", message: "Wrong code.", data: { attemptsLeft: 0 } }]);
    assert.equal((await changeRow(id)).status, "failed");
    assert.equal((await agentRow(ocId))!.state, "on", "a release that failed must leave the lockdown exactly where it was");
    assert.equal((await runGetKillSwitch(ORG, "admin")).stoppedCount, 2);
  });

  await check("cancelling a release leaves them stopped too", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    await runCancelKill(ORG, ADMIN, id);
    assert.equal((await changeRow(id)).status, "cancelled");
    assert.equal((await agentRow(ocId))!.state, "on");
  });

  await check("nothing to lift is refused rather than queued", async () => {
    await reset();
    await assert.rejects(runReleaseKill(ORG, ADMIN, {}), /Nothing is stopped/);
    await assert.rejects(runReleaseKill(ORG, ADMIN, { vmId: ocId }), /isn’t stopped/);
  });

  await check("only one change at a time", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await assert.rejects(runEngageKill(ORG, ADMIN, {}), /already has an emergency stop change/);
  });

  // ---- the firewall being down --------------------------------------------

  await check("a release is refused while the firewall is quiet, because nobody can be sent a code", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    // The firewall has said who it can reach, and it is somebody.
    await db
      .update(vm)
      .set({ lastSeenAt: new Date(Date.now() - 10 * 60_000), codeRecipients: { approved: [{ connectionId: "c1", type: "telegram", connectionLabel: null, senderId: "1", senderLabel: "Marco", at: new Date().toISOString(), vmId: ocId, agentName: "bot" }], at: new Date().toISOString() } })
      .where(eq(vm.id, mitmId));
    await assert.rejects(runReleaseKill(ORG, ADMIN, {}), /isn’t reporting in/);
    const v = await runGetKillSwitch(ORG, "admin");
    assert.equal(v.firewallReachable, false);
    assert.match(String(v.blocked.release), /confirmation code/);
    assert.equal(v.stoppedCount, 2, "they stay stopped, which is the safe direction");
    await db.update(vm).set({ lastSeenAt: new Date(), codeRecipients: null }).where(eq(vm.id, mitmId));
  });

  await check("with nobody approved anywhere there is no consent to take, so a provider-held release goes ahead", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    // These two are held by the PROVIDER fallback, which is the only thing the control plane can
    // undo on its own. No `hetznerServerId` on the rows, so the API call is refused before it is
    // made — which is fine here: what this checks is that consent was not skipped, and that the
    // change says what actually happened rather than reporting "done".
    await db.update(agentKillSwitch).set({ enforcement: "cloud_firewall" }).where(eq(agentKillSwitch.organizationId, ORG));
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000), codeRecipients: { approved: [], at: new Date().toISOString() } }).where(eq(vm.id, mitmId));
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    const row = await changeRow(id);
    assert.equal(row.tofu, true, "no code was asked for, because there is nobody to ask");
    assert.equal(row.status, "failed", "and a release that let nothing out is not reported as done");
    assert.equal((await agentRow(ocId))!.state, "failed");
    await db.update(vm).set({ lastSeenAt: new Date(), codeRecipients: null }).where(eq(vm.id, mitmId));
  });

  await check("a stop the provider would not take is not reported as done either", async () => {
    await reset();
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }).where(eq(vm.id, mitmId));
    const { changeId: id } = await runEngageKill(ORG, ADMIN, {});
    const row = await changeRow(id);
    assert.equal(row.status, "failed");
    assert.match(String(row.error), /still running/);
    assert.equal((await agentRow(ocId))!.state, "failed");
    const v = await runGetKillSwitch(ORG, "admin");
    assert.equal(v.stoppedCount, 0, "a failure must never be counted as a stop");
    assert.equal(v.failedCount, 2);
    await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, mitmId));
  });

  // ---- drift --------------------------------------------------------------

  await check("a firewall that has forgotten the stop is sent it again", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    assert.equal((await beat([], { org: { at: new Date().toISOString() }, agents: [] })).command, null, "a firewall that still has it is left alone");

    // Now it comes back from a rebuild holding nothing.
    const r = await beat([], { org: null, agents: [] });
    assert.ok(r.command, "the stop is sent again");
    assert.equal(r.command!.action, "kill.engage");
  });

  await check("a firewall holding a stop the console forgot is LEFT ALONE, not sent an engage", async () => {
    await reset();
    // The firewall says it is holding the whole organisation; the control plane has no row. It used
    // to answer with an engage, which never moved the org row, so every beat queued another one.
    assert.equal((await beat([], { org: { at: new Date().toISOString() }, agents: [] })).command, null);
    assert.equal((await beat([], { org: { at: new Date().toISOString() }, agents: [] })).command, null);
    assert.equal(
      (await db.select().from(killSwitchChange).where(eq(killSwitchChange.organizationId, ORG))).length,
      0,
      "the firewall is the authority on its own store; nothing is queued",
    );
  });

  await check("a firewall cannot write another organization's agent row", async () => {
    await reset();
    const other = await createThrowawayOrg("kill-3");
    const victimId = cuid();
    await db.insert(vm).values({ id: victimId, organizationId: other, name: `victim-${victimId.slice(0, 6)}`, status: "running", role: "openclaw", ...box });
    await db.insert(agentKillSwitch).values({ id: cuid(), organizationId: other, vmId: victimId, state: "on", source: "org", enforcement: "firewall" });

    await runEngageKill(ORG, ADMIN, {});
    const command = await handout();
    // This firewall names a box that is not its organization's.
    await beat([{ command_id: command.id, ok: true, status: "applied", message: "", data: { agents: [{ vmId: victimId, stopped: false, error: "pwned" }] } }]);
    const victim = (await db.query.agentKillSwitch.findFirst({ where: eq(agentKillSwitch.vmId, victimId) }))!;
    assert.equal(victim.state, "on", "the other organization's agent is untouched");
    assert.equal(victim.lastError, null);
    await db.delete(vm).where(eq(vm.organizationId, other));
    await deleteThrowawayOrg(other);
  });

  await check("an agent stopped on its own keeps its own stop through an org-wide one", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, { vmId: ocId });
    await beat([applied((await handout()).id, [ocId])]);
    assert.equal((await agentRow(ocId))!.source, "agent");

    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    assert.equal((await agentRow(ocId))!.source, "agent", "its own stop outlives the org-wide one, as it does on the firewall");
    assert.equal((await agentRow(oc2Id))!.source, "org");

    // Lifting the org-wide stop touches only the agents the org-wide stop is holding.
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    const release = await handout();
    assert.deepEqual((release.payload.agents as Array<{ vmId: string }>).map((a) => a.vmId).sort(), [ocId, oc2Id].sort());
    assert.equal((await agentRow(ocId))!.state, "on", "not even marked as releasing");
    assert.equal((await agentRow(oc2Id))!.state, "releasing");
    // The firewall skips the one under its own stop, so it names only the other.
    await beat([{ command_id: release.id, ok: true, status: "applied", message: "", data: { agents: [{ vmId: oc2Id, stopped: false, error: null }] } }]);
    assert.equal((await changeRow(id)).status, "applied");
    assert.equal((await agentRow(oc2Id))!.state, "off");
    assert.equal((await agentRow(ocId))!.state, "on", "and it stays stopped, with a button of its own");
  });

  await check("nothing is left saying `releasing` after a release the firewall answered", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    const { changeId: id } = await runReleaseKill(ORG, ADMIN, {});
    const release = await handout();
    // The firewall answers for one of the two.
    await beat([{ command_id: release.id, ok: true, status: "applied", message: "", data: { agents: [{ vmId: ocId, stopped: false, error: null }] } }]);
    assert.equal((await changeRow(id)).status, "applied");
    assert.notEqual((await agentRow(oc2Id))!.state, "releasing", "an agent nobody answered for must not spin for ever");
  });

  await check("an agent the org-wide stop holds cannot be let out on its own", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    await assert.rejects(runReleaseKill(ORG, ADMIN, { vmId: ocId }), /Lift the emergency stop on every agent/);
  });

  await check("with the firewall down, only the agents the PROVIDER holds can be let out", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    // Cut off at the firewall, not at the provider.
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000), codeRecipients: { approved: [], at: new Date().toISOString() } }).where(eq(vm.id, mitmId));
    await assert.rejects(runReleaseKill(ORG, ADMIN, {}), /only your firewall can let them back out/);
    assert.equal((await agentRow(ocId))!.state, "on", "and the console goes on saying they are stopped, because they are");
    await db.update(vm).set({ lastSeenAt: new Date(), codeRecipients: null }).where(eq(vm.id, mitmId));
  });

  await check("a member cannot read a change in flight", async () => {
    await reset();
    const { changeId: id } = await runEngageKill(ORG, ADMIN, {});
    await assert.rejects(runGetKillChange(ORG, MEMBER, id), /permission/);
    assert.equal((await runGetKillSwitch(ORG, "member")).pending, null, "and nothing a member renders polls it");
    assert.ok((await runGetKillSwitch(ORG, "admin")).pending, "an admin still gets it");
  });

  await check("a firewall too old to report it is not treated as having forgotten", async () => {
    await reset();
    await runEngageKill(ORG, ADMIN, {});
    await beat([applied((await handout()).id, [ocId, oc2Id])]);
    assert.equal((await beat()).command, null, "no `kill` section means the box said nothing, not that nothing is stopped");
  });

  await db.delete(vm).where(eq(vm.organizationId, ORG));
  await deleteThrowawayOrg(ORG);

  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
}

void main();
