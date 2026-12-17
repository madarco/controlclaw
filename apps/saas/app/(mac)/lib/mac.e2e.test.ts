/**
 * DB-backed test for the Mac-app control-plane logic: approving a device becomes a firewall command,
 * the heartbeat moves the row, and the console can never let a device in by itself.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(mac)/lib/mac.e2e.test.ts"
 *      (needs the local Postgres and SECRETS_ENCRYPTION_KEY)
 */
import assert from "node:assert/strict";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentDeviceChange } from "@/lib/db/schema/mac-devices";
import { agentTailscale } from "@/lib/db/schema/tailscale";
import { event } from "@/lib/db/schema/events";
import { decryptSecret } from "@/lib/secrets-crypto";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import {
  runApproveDevice,
  runCancelDeviceChange,
  runConfirmDeviceChange,
  runGetAgentMacApp,
  runGetDeviceChange,
  runRejectDevice,
  runRemoveDevice,
  openChange,
  summarizeDeviceChange,
} from "./mac.server";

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
/** An unsecured box: no firewall behind it, so there is nothing to confirm a device with. */
const looseId = cuid();
const USER = "test-user-mac";
const ADMIN = { userId: USER, memberRole: "admin" };
const MEMBER = { userId: USER, memberRole: "member" };
const REQ = "3f21c9aa-1111-2222-3333-444455556666";
const DEV = "5200ba46980589bbd92ebd01a8f03dc06b4a0ef2";

function req(url: string, body: unknown, token?: string): Request {
  return new Request(`http://x${url}`, {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function beat(results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(req("/api/vm-agent/firewall", { proxy: "active", features: ["devices"], results }, token));
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

const changeRow = async (id: string) => (await db.query.agentDeviceChange.findFirst({ where: eq(agentDeviceChange.id, id) }))!;
async function lastEvent(type: string) {
  const rows = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type))).orderBy(desc(event.createdAt)).limit(1);
  return rows[0];
}

/** Hand the queued command out the way a beat does, and read the payload the firewall would see. */
async function handout(): Promise<{ id: string; action: string; payload: Record<string, unknown> }> {
  const r = await beat();
  assert.ok(r.command, "a command was queued for the firewall");
  return r.command!;
}

/** Drain whatever is queued, so a later `handout` sees only the command the test just made. */
async function drain(): Promise<void> {
  for (let i = 0; i < 10; i++) if (!(await beat()).command) return;
}

async function main() {
  ORG = await createThrowawayOrg("mac");
  console.log(`== setup: mitm + two agent boxes under ${ORG} ==`);
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-mac-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `mac-bot-${ocId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: generateEd25519Keypair().publicKey, ...box },
    { id: oc2Id, organizationId: ORG, name: `mac-bot2-${oc2Id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: generateEd25519Keypair().publicKey, ...box },
    { id: looseId, organizationId: ORG, name: `mac-loose-${looseId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box, secured: false },
  ]);

  console.log("mac app (control plane)");

  await check("the summary says which way the change goes, and never prints a null name", () => {
    assert.equal(summarizeDeviceChange("approve", "Marco's assistant", "Marco's MacBook Pro"), "Let Marco's MacBook Pro control Marco's assistant");
    assert.equal(summarizeDeviceChange("reject", "Marco's assistant", "iPad"), "Refuse iPad access to Marco's assistant");
    assert.equal(summarizeDeviceChange("remove", "Marco's assistant", "iPad"), "Cut iPad off from Marco's assistant");
    assert.equal(summarizeDeviceChange("approve", "Marco's assistant", null), "Let an unnamed device control Marco's assistant");
    return Promise.resolve();
  });

  await check("a fresh agent has no devices and no settings to type until it is on a tailnet", async () => {
    const v = await runGetAgentMacApp(ORG, ocId, "admin");
    assert.equal(v.connect, null, "no tailnet name yet, so nothing to print");
    assert.deepEqual(v.pending, []);
    assert.deepEqual(v.paired, []);
    assert.equal(v.blocked, null);
    assert.equal(v.canManage, true);
    assert.equal(v.canView, true);
    assert.deepEqual(v.recent, []);
    // The box is not real, so the read fails and is reported as such — NOT as "nothing is paired".
    assert.equal(v.boxRead, "unreachable");
  });

  await check("once the box is on a tailnet the exact settings appear", async () => {
    const name = (await db.query.vm.findFirst({ where: eq(vm.id, ocId) }))!.name;
    await db.insert(agentTailscale).values({
      id: cuid(),
      organizationId: ORG,
      vmId: ocId,
      state: "joined",
      ssh: true,
      tailnetName: `${name}.tail1234.ts.net`,
      tailnetIp: "100.101.102.103",
      joinedAt: new Date(),
    });
    const v = await runGetAgentMacApp(ORG, ocId, "admin");
    assert.equal(v.connect?.sshTarget, `controlclaw@${name}.tail1234.ts.net`);
    assert.equal(v.connect?.port, 18789);
    assert.match(String(v.connect?.cliCommand), /^ssh -N -L 18789:127\.0\.0\.1:18789 controlclaw@/);
  });

  await check("a box on the tailnet but not joined yet still prints nothing", async () => {
    await db.update(agentTailscale).set({ state: "pending" }).where(eq(agentTailscale.vmId, ocId));
    assert.equal((await runGetAgentMacApp(ORG, ocId, "admin")).connect, null);
    await db.update(agentTailscale).set({ state: "joined" }).where(eq(agentTailscale.vmId, ocId));
  });

  await check("a member may look but not change, and an unsecured box is refused with a reason", async () => {
    const asMember = await runGetAgentMacApp(ORG, ocId, "member");
    assert.equal(asMember.canManage, false);
    assert.equal(asMember.canView, true, "seeing what can reach an agent is not a change");
    await assert.rejects(runApproveDevice(ORG, MEMBER, ocId, REQ), /permission/);
    await assert.rejects(runRemoveDevice(ORG, MEMBER, ocId, DEV), /permission/);
    const loose = await runGetAgentMacApp(ORG, looseId, "admin");
    assert.match(String(loose.blocked), /without a firewall/);
    await assert.rejects(runApproveDevice(ORG, ADMIN, looseId, REQ), /without a firewall/);
  });

  await check("a firewall box has no devices at all", async () => {
    // A read is a 404 so the agent settings page, which loads this beside five other loaders, still
    // renders the 404 it is written for rather than a 500.
    await assert.rejects(runGetAgentMacApp(ORG, mitmId, "admin"), /not found/i);
    await assert.rejects(runApproveDevice(ORG, ADMIN, mitmId, REQ), /run no assistant/);
  });

  await check("another organization's agent is not found", async () => {
    const other = await createThrowawayOrg("mac-2");
    await assert.rejects(runGetAgentMacApp(other, ocId, "admin"), /not found/i);
    await assert.rejects(runApproveDevice(other, ADMIN, ocId, REQ), /not found/i);
    await deleteThrowawayOrg(other);
  });

  await check("a stopped agent cannot be changed: its gateway holds the list", async () => {
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
    const v = await runGetAgentMacApp(ORG, ocId, "admin");
    assert.match(String(v.blocked), /Start the agent first/);
    await assert.rejects(runApproveDevice(ORG, ADMIN, ocId, REQ), /Start the agent first/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
  });

  await check("a change the firewall cannot take is refused rather than queued", async () => {
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }).where(eq(vm.id, mitmId));
    await assert.rejects(runApproveDevice(ORG, ADMIN, ocId, REQ), /hasn’t reported in recently/);
    assert.equal((await runGetAgentMacApp(ORG, ocId, "admin")).change, null, "nothing was left open");
    await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, mitmId));
  });

  // ---- approve ----
  let changeId = "";
  let commandId = "";

  await check("approving queues devices.propose, with the id in the plain payload and no secret", async () => {
    await drain();
    ({ changeId } = await runApproveDevice(ORG, ADMIN, ocId, REQ));
    const row = await changeRow(changeId);
    assert.equal(row.kind, "approve");
    assert.equal(row.status, "queued");
    assert.equal(row.targetId, REQ);
    assert.match(row.summary, /^Let an unnamed device control /, "the box could not be asked for the name, so the line stays honest");
    commandId = row.commandId!;
    const command = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(command.action, "devices.propose");
    assert.equal(command.payload.targetId, REQ);
    assert.equal((command.payload.agent as { vmId: string }).vmId, ocId);
    // A device id is not a credential, so nothing rides the encrypted half. If that ever changes,
    // this is the line that should stop it going out in the clear by accident.
    assert.equal(command.payloadCiphertext, null);
    assert.ok(await lastEvent("device.proposed"), "the request is on the Activity page before it is confirmed");
  });

  await check("the change is readable on its own, for the dialog that polls it", async () => {
    const v = await runGetDeviceChange(ORG, changeId);
    assert.equal(v.id, changeId);
    assert.equal(v.status, "queued");
    assert.equal(v.stuck, false);
    await assert.rejects(runGetDeviceChange(ORG, "chg-nope"), /gone/);
  });

  await check("a second change on the same box is refused; another box is untouched", async () => {
    await assert.rejects(runApproveDevice(ORG, ADMIN, ocId, "req-other"), /already has a device change/);
    await assert.rejects(runRemoveDevice(ORG, ADMIN, ocId, DEV), /already has a device change/);
    // Per box, not per org.
    const other = await runApproveDevice(ORG, ADMIN, oc2Id, "req-on-box-2");
    assert.ok(other.changeId);
    await db.update(agentDeviceChange).set({ status: "cancelled" }).where(eq(agentDeviceChange.id, other.changeId));
  });

  await check("two approves arriving together produce exactly one change", async () => {
    // The firewall holds one pending proposal per box, so a second change that slipped through would
    // overwrite the first and leave a code that can never verify. The claim is under a row lock on
    // the agent, so one of these wins and the other gets the same CONFLICT a sequential caller does.
    await drain();
    const open = await openChange(oc2Id, new Date());
    if (open) await runCancelDeviceChange(ORG, ADMIN, open.id);
    const results = await Promise.allSettled([
      runApproveDevice(ORG, ADMIN, oc2Id, "req-race-a"),
      runApproveDevice(ORG, ADMIN, oc2Id, "req-race-b"),
    ]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    assert.equal(won.length, 1, `exactly one should win, got ${won.length}`);
    assert.equal(lost.length, 1);
    assert.match(String((lost[0] as PromiseRejectedResult).reason?.message), /already has a device change/);
    const rows = await db.query.agentDeviceChange.findMany({
      where: and(eq(agentDeviceChange.vmId, oc2Id), inArray(agentDeviceChange.status, ["queued", "awaiting_code"])),
    });
    assert.equal(rows.length, 1, "and only one row is left open");
    await runCancelDeviceChange(ORG, ADMIN, rows[0].id);
  });

  await check("the firewall is handed the proposal with the agent it names", async () => {
    const command = await handout();
    assert.equal(command.action, "devices.propose");
    assert.equal(command.payload.kind, "approve");
    assert.equal((command.payload.agent as { hostname: string }).hostname.includes("."), true, "the firewall has no agent registry, so the payload names the box");
  });

  await check("the code the firewall sent is recorded, and the firewall's summary wins", async () => {
    await beat([
      {
        command_id: commandId,
        ok: true,
        status: "awaiting_code",
        message: "",
        data: { changeId, summary: "Let Marco's MacBook Pro control mac-bot", sentVia: "telegram:Marco", attemptsLeft: 5, expiresAt: new Date(Date.now() + 9 * 60_000).toISOString() },
      },
    ]);
    const row = await changeRow(changeId);
    assert.equal(row.status, "awaiting_code");
    assert.equal(row.sentVia, "telegram:Marco");
    assert.equal(row.attemptsLeft, 5);
    assert.equal(row.summary, "Let Marco's MacBook Pro control mac-bot", "what the person read is what we show");
    assert.ok(row.expiresAt);
  });

  await check("confirming queues devices.confirm with the code in the encrypted half only", async () => {
    await runConfirmDeviceChange(ORG, ADMIN, changeId, "424242");
    const rows = await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) });
    const confirm = rows.filter((r) => r.action === "devices.confirm").at(-1)!;
    assert.equal(confirm.payload.changeId, changeId);
    assert.equal(JSON.stringify(confirm.payload).includes("424242"), false, "a code must never be in a plaintext column");
    assert.equal(JSON.parse(decryptSecret(JSON.parse(confirm.payloadCiphertext!))).code, "424242");
  });

  await check("a second confirm while one is being checked is refused rather than burning an attempt", async () => {
    await assert.rejects(runConfirmDeviceChange(ORG, ADMIN, changeId, "424242"), /already being checked/);
  });

  await check("a wrong code counts down without ending the change", async () => {
    const confirmId = (await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) })).filter((r) => r.action === "devices.confirm").at(-1)!.id;
    await handout();
    await beat([{ command_id: confirmId, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId, attemptsLeft: 4 } }]);
    const row = await changeRow(changeId);
    assert.equal(row.status, "awaiting_code", "the person gets another go");
    assert.equal(row.attemptsLeft, 4);
  });

  await check("the last wrong code fails the change with something to act on", async () => {
    await runConfirmDeviceChange(ORG, ADMIN, changeId, "000000");
    const confirmId = (await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) })).filter((r) => r.action === "devices.confirm").at(-1)!.id;
    await handout();
    await beat([{ command_id: confirmId, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId, attemptsLeft: 0 } }]);
    const row = await changeRow(changeId);
    assert.equal(row.status, "failed");
    assert.match(String(row.error), /Too many wrong codes/);
    assert.ok(await lastEvent("device.failed"));
  });

  // ---- an approve that lands ----

  await check("an applied result closes the change and says how it was confirmed", async () => {
    await drain();
    const { changeId: id } = await runApproveDevice(ORG, ADMIN, ocId, REQ);
    const cmd = (await changeRow(id)).commandId!;
    await handout();
    await beat([{ command_id: cmd, ok: true, status: "applied", message: "", data: { changeId: id, summary: "Let Marco's MacBook Pro control mac-bot", sentVia: "telegram:Marco", tofu: false, deviceId: DEV } }]);
    const row = await changeRow(id);
    assert.equal(row.status, "applied");
    assert.equal(row.tofu, false);
    assert.equal(row.error, null);
    const ev = await lastEvent("device.applied");
    assert.ok(ev);
    assert.equal((ev.payload as { kind: string }).kind, "approve");
  });

  await check("trust on first use is recorded as such, so the history says no code was typed", async () => {
    await drain();
    const { changeId: id } = await runRejectDevice(ORG, ADMIN, ocId, "req-tofu");
    const cmd = (await changeRow(id)).commandId!;
    await handout();
    await beat([{ command_id: cmd, ok: true, status: "applied", message: "", data: { changeId: id, tofu: true } }]);
    const row = await changeRow(id);
    assert.equal(row.status, "applied");
    assert.equal(row.tofu, true);
    assert.equal(row.kind, "reject");
  });

  await check("a removal is a change of its own kind, and reaches the firewall as one", async () => {
    await drain();
    const { changeId: id } = await runRemoveDevice(ORG, ADMIN, ocId, DEV);
    const row = await changeRow(id);
    assert.equal(row.kind, "remove");
    assert.equal(row.targetId, DEV);
    assert.match(row.summary, /^Cut an unnamed device off from /);
    const command = await handout();
    assert.equal(command.payload.kind, "remove");
    assert.equal(command.payload.targetId, DEV);
    await db.update(agentDeviceChange).set({ status: "cancelled" }).where(eq(agentDeviceChange.id, id));
  });

  await check("cancelling closes the change here and asks the firewall to forget its code", async () => {
    await drain();
    const { changeId: id } = await runApproveDevice(ORG, ADMIN, ocId, REQ);
    await runCancelDeviceChange(ORG, ADMIN, id);
    assert.equal((await changeRow(id)).status, "cancelled");
    const cancels = (await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) })).filter((r) => r.action === "devices.cancel");
    assert.ok(cancels.length > 0, "the firewall is told to drop the pending proposal");
    assert.ok(await lastEvent("device.cancelled"));
    // Cancelling twice, or cancelling something already over, is a no-op rather than an error.
    await runCancelDeviceChange(ORG, ADMIN, id);
    await runCancelDeviceChange(ORG, ADMIN, "chg-never-existed");
  });

  await check("an applied result for a change already cancelled here is still recorded", async () => {
    await drain();
    const { changeId: id } = await runApproveDevice(ORG, ADMIN, ocId, REQ);
    const cmd = (await changeRow(id)).commandId!;
    await handout();
    await runCancelDeviceChange(ORG, ADMIN, id);
    await beat([{ command_id: cmd, ok: true, status: "applied", message: "", data: { changeId: id, tofu: true } }]);
    // The change row stays cancelled — the person did say to drop it — but the device really was let
    // in, so the Activity page has to say so rather than losing it.
    assert.equal((await changeRow(id)).status, "cancelled");
    const ev = await lastEvent("device.applied");
    assert.equal((ev.payload as { late?: boolean }).late, true);
  });

  await check("a change the firewall never picked up expires on the next read", async () => {
    await drain();
    const { changeId: id } = await runApproveDevice(ORG, ADMIN, ocId, REQ);
    await db.update(firewallCommand).set({ createdAt: new Date(Date.now() - 10 * 60_000), sentAt: null }).where(eq(firewallCommand.id, (await changeRow(id)).commandId!));
    const v = await runGetDeviceChange(ORG, id);
    assert.equal(v.status, "expired");
    assert.match(String(v.error), /never picked this up/);
    // And a new change can be started, because nothing is open any more.
    const next = await runApproveDevice(ORG, ADMIN, ocId, REQ);
    await runCancelDeviceChange(ORG, ADMIN, next.changeId);
  });

  await check("a code that ran out expires too, and the firewall is asked to forget it", async () => {
    await drain();
    const { changeId: id } = await runApproveDevice(ORG, ADMIN, ocId, REQ);
    await db
      .update(agentDeviceChange)
      .set({ status: "awaiting_code", expiresAt: new Date(Date.now() - 60_000), sentVia: "telegram:Marco" })
      .where(eq(agentDeviceChange.id, id));
    const before = (await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) })).filter((r) => r.action === "devices.cancel").length;
    const v = await runGetDeviceChange(ORG, id);
    assert.equal(v.status, "expired");
    assert.match(String(v.error), /expired/);
    const after = (await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) })).filter((r) => r.action === "devices.cancel").length;
    assert.equal(after, before + 1, "the firewall should not sit on a proposal nobody will confirm");
    await assert.rejects(runConfirmDeviceChange(ORG, ADMIN, id, "424242"), /isn’t waiting for a code/);
  });

  await check("the history keeps the last few changes, newest first", async () => {
    const v = await runGetAgentMacApp(ORG, ocId, "admin");
    assert.ok(v.recent.length > 1);
    assert.ok(v.recent.length <= 5);
    const times = v.recent.map((r) => r.createdAt);
    assert.deepEqual(times, [...times].sort().reverse(), "newest first");
    // Nothing in the history is still open after the expiries above.
    assert.equal(v.change, null);
  });

  await deleteThrowawayOrg(ORG);
  if (fails) {
    console.error(`\n❌ ${fails} check(s) failed`);
    process.exit(1);
  }
  console.log("\n🎉 MAC APP CONTROL PLANE PASSED");
}

void main();
