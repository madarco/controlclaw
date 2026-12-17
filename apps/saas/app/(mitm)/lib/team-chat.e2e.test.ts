/**
 * DB-backed test for Team chat on the control plane (docs/features/team-chat.md): turning it on
 * with a code and without one (TOFU), turning it off, the beat's section landing in `team_chat`,
 * the agent push/forget hooks, the Open link, and who may do what.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/team-chat.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, eq, inArray } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { teamChat } from "@/lib/db/schema/mitm";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { generateEd25519Keypair, verifyJwt } from "@/app/(vm)/lib/crypto";
import { recordFirewallHeartbeat } from "./firewall.rpc";
import { firewallHeartbeatSchema } from "./firewall.schema";
import { settleFirewallResult, handoutNextCommand } from "./firewall-commands.server";
import {
  agentTeamChat,
  cancelTeamChat,
  confirmTeamChat,
  disableTeamChat,
  enableTeamChat,
  getTeamChat,
  openTeamChat,
  queueTeamChatForget,
  queueTeamChatPush,
} from "./team-chat.server";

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

const owner = { userId: "test-user-owner", memberRole: "owner" };
const member = { userId: "test-user-member", memberRole: "member" };
const keys = generateEd25519Keypair();
const fwId = cuid();
const agentA = cuid();
const agentB = cuid();
const tag = cuid().slice(0, 6);
const ACCESS = { at: new Date().toISOString(), open: true, teamChat: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 };

/** The firewall takes the oldest queued command, as it does on a beat, and reports this result. */
async function firewallAnswers(action: string, status: string, data: Record<string, unknown> = {}, message = "") {
  const fw = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
  // A beat hands out the next command at its end, so the one wanted may already be `sent`.
  const sent = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, fwId), eq(firewallCommand.action, action), eq(firewallCommand.status, "sent")) });
  const handed = sent ? { id: sent.id, action: sent.action, payload: sent.payload } : await handoutNextCommand(fwId, new Date());
  assert.equal(handed?.action, action, `the firewall was handed ${handed?.action}, expected ${action}`);
  const beat = firewallHeartbeatSchema.parse({ proxy: "active", results: [{ command_id: handed!.id, ok: status !== "failed", status, message, data }] });
  await recordFirewallHeartbeat(fw, beat, new Date());
  return handed!;
}

async function row() {
  return db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, ORG) });
}

let ORG = "";

async function main() {
  ORG = await createThrowawayOrg("team-chat");
  console.log(`== setup under ${ORG} ==`);
  await db.insert(vm).values([
    {
      id: fwId, organizationId: ORG, name: `mitm-tc-${tag}`, provider: "hetzner", status: "running", role: "mitm", secured: true, ramGb: 4, zone: "eu",
      serverType: "cx23", lastSeenAt: new Date(), saasPrivateKey: keys.privateKey, saasPublicKey: keys.publicKey, access: { ...ACCESS, teamChat: false },
    },
    { id: agentA, organizationId: ORG, name: `ada-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" },
    { id: agentB, organizationId: ORG, name: `grace-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" },
  ]);

  await check("a firewall without the feature cannot turn it on, and the view says so", async () => {
    const v = await getTeamChat(ORG, owner);
    assert.equal(v.desired, false);
    assert.equal(v.supported, false);
    await assert.rejects(enableTeamChat(ORG, owner), /Update your firewall/);
  });

  await check("the beat stamps access.teamChat from the features", async () => {
    const fw = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
    const beat = firewallHeartbeatSchema.parse({
      proxy: "active",
      features: ["open_v1", "team_chat"],
      access: { origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 },
    });
    await recordFirewallHeartbeat(fw, beat, new Date());
    const after = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
    assert.equal(after.access?.teamChat, true);
    assert.equal(after.access?.doctorChat, false);
    assert.equal((await getTeamChat(ORG, owner)).supported, true);
  });

  await check("a member can read the view but cannot turn it on, off, or confirm", async () => {
    const v = await getTeamChat(ORG, member);
    assert.equal(v.canManage, false);
    await assert.rejects(enableTeamChat(ORG, member), /owners and admins/);
    await assert.rejects(disableTeamChat(ORG, member), /owners and admins/);
    await assert.rejects(confirmTeamChat(ORG, member, "x", "123456"), /owners and admins/);
  });

  await check("Open refuses while Team chat is off", async () => {
    await assert.rejects(openTeamChat(ORG, { ...member, email: "m@example.test", name: "Mia" }), /Team chat is off/);
  });

  let changeId = "";
  await check("enable queues teamchat.propose; the firewall asks for a code", async () => {
    ({ changeId } = await enableTeamChat(ORG, owner));
    await assert.rejects(enableTeamChat(ORG, owner), /already on or waiting/);
    const handed = await firewallAnswers("teamchat.propose", "awaiting_code", {
      changeId,
      summary: "Turn on Team chat: a chat room on your firewall",
      sentVia: "telegram:Marco",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      attemptsLeft: 5,
    });
    assert.deepEqual(handed.payload, { changeId });
    const v = await getTeamChat(ORG, owner);
    assert.equal(v.pending?.status, "awaiting_code");
    assert.equal(v.pending?.summary, "Turn on Team chat: a chat room on your firewall");
    assert.equal(v.codePending, true);
    assert.equal(v.desired, false);
    assert.equal((await row())?.changeId, changeId);
  });

  await check("a wrong code counts down; the right one turns it on", async () => {
    await confirmTeamChat(ORG, owner, changeId, "000000");
    const wrong = await firewallAnswers("teamchat.confirm", "invalid_code", { changeId, attemptsLeft: 4 });
    assert.deepEqual(wrong.payload, { changeId, code: "000000" }, "the code rides the encrypted half and is merged at hand-out");
    assert.equal((await getTeamChat(ORG, owner)).pending?.attemptsLeft, 4);
    await confirmTeamChat(ORG, owner, changeId, "123456");
    await firewallAnswers("teamchat.confirm", "applied", { changeId, summary: "Turn on Team chat", sentVia: "telegram:Marco", tofu: false });
    const v = await getTeamChat(ORG, owner);
    assert.equal(v.desired, true);
    assert.equal(v.pending, null);
    const stored = await row();
    assert.equal(stored?.changeId, null);
    const change = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) });
    assert.equal(change?.status, "applied");
    assert.equal(change?.purpose, "team_chat");
  });

  await check("the beat's section lands in team_chat; unknown keys are not stored", async () => {
    const fw = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
    const at = new Date().toISOString();
    const beat = firewallHeartbeatSchema.parse({
      proxy: "active",
      team_chat: {
        enabled: true,
        state: "running",
        message: null,
        pending: null,
        secretRoomNames: ["#payroll"],
        agents: [
          { vmId: agentA, status: "connected", error: null, at, token: "ccb_should_never_land" },
          { vmId: agentB, status: "failed", error: "plugin install failed", at },
          { vmId: "someone-elses-agent", status: "connected", error: null, at },
        ],
      },
    });
    await recordFirewallHeartbeat(fw, beat, new Date());
    const stored = (await row())!;
    assert.equal(stored.state, "running");
    assert.equal(stored.desired, true, "the beat never overrides what the owner asked for");
    assert.ok(!JSON.stringify(stored).includes("ccb_should_never_land"));
    assert.ok(!JSON.stringify(stored).includes("payroll"));
    assert.deepEqual(Object.keys(stored.agents[0]).sort(), ["at", "error", "status", "vmId"]);
    const v = await getTeamChat(ORG, member);
    assert.deepEqual(
      v.agents.map((a) => [a.name, a.status]),
      [
        [`ada-${tag}`, "connected"],
        [`grace-${tag}`, "failed"],
      ],
      "agents of other orgs are dropped",
    );
    assert.deepEqual(await agentTeamChat(ORG, agentB), { status: "failed", error: "plugin install failed" });
  });

  await check("Open signs a team-chat intent for the firewall itself, with the person's name", async () => {
    const { url } = await openTeamChat(ORG, { ...member, email: "m@example.test", name: "  Mia Member " });
    const prefix = `https://mitm-tc-${tag}.vm.controlclaw.com/__cc/team-chat/open#i=`;
    assert.ok(url.startsWith(prefix), url);
    const claims = await verifyJwt<Record<string, unknown>>(decodeURIComponent(url.slice(prefix.length)), keys.publicKey);
    assert.equal(claims.purpose, "open-intent");
    assert.equal(claims.next, "team-chat");
    assert.equal(claims.vmId, fwId);
    assert.equal(claims.orgId, ORG);
    assert.equal(claims.canWrite, false, "a member does not write");
    assert.equal(claims.name, "Mia Member");
    assert.equal(claims.email, "m@example.test");
    assert.ok(typeof claims.jti === "string");
  });

  await check("a new agent is pushed and a deleted one forgotten while it is on", async () => {
    assert.equal(await queueTeamChatPush({ id: agentA, organizationId: ORG }), true);
    assert.equal(await queueTeamChatForget({ id: agentB, organizationId: ORG }), true);
    await firewallAnswers("teamchat.push", "applied", { vmId: agentA });
    await firewallAnswers("teamchat.forget", "applied", { vmId: agentB, revoked: true });
    const cmds = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, fwId), eq(firewallCommand.action, "teamchat.forget")) });
    assert.deepEqual(cmds[0].payload, { vmId: agentB });
  });

  await check("disable needs no code and turns it off; agents are no longer pushed", async () => {
    await disableTeamChat(ORG, owner);
    assert.equal((await row())?.desired, false);
    await firewallAnswers("teamchat.disable", "applied", { enabled: false });
    assert.equal(await queueTeamChatPush({ id: agentA, organizationId: ORG }), false);
    assert.equal(await agentTeamChat(ORG, agentA), null);
    await assert.rejects(openTeamChat(ORG, { ...owner, email: null, name: null }), /Team chat is off/);
  });

  await check("TOFU: with nobody to send a code to, propose applies at once", async () => {
    const { changeId: id } = await enableTeamChat(ORG, owner);
    await firewallAnswers("teamchat.propose", "applied", { changeId: id, summary: "Turn on Team chat", tofu: true });
    assert.equal((await row())?.desired, true);
    const change = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, id) });
    assert.equal(change?.status, "applied");
    assert.equal(change?.tofu, true);
  });

  await check("a cancel clears the waiting change; a disable beats a late confirmation", async () => {
    await disableTeamChat(ORG, owner);
    await firewallAnswers("teamchat.disable", "applied", { enabled: false });
    const first = await enableTeamChat(ORG, owner);
    await firewallAnswers("teamchat.propose", "awaiting_code", { changeId: first.changeId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 });
    await cancelTeamChat(ORG, owner, first.changeId);
    assert.equal((await row())?.changeId, null);
    await firewallAnswers("teamchat.cancel", "cancelled", { changeId: first.changeId });

    const second = await enableTeamChat(ORG, owner);
    await firewallAnswers("teamchat.propose", "awaiting_code", { changeId: second.changeId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 });
    await confirmTeamChat(ORG, owner, second.changeId, "123456");
    await disableTeamChat(ORG, owner);
    // The confirm was already queued; the disable came after it.
    const fw = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
    const confirm = await handoutNextCommand(fwId, new Date());
    assert.equal(confirm?.action, "teamchat.confirm");
    await settleFirewallResult(fwId, { command_id: confirm!.id, ok: true, status: "applied", data: { changeId: second.changeId, tofu: false } });
    await recordFirewallHeartbeat(fw, firewallHeartbeatSchema.parse({ proxy: "active", results: [{ command_id: confirm!.id, ok: true, status: "applied", data: { changeId: second.changeId } }] }), new Date());
    assert.equal((await row())?.desired, false, "the late result does not turn it back on");
  });

  await check("a firewall that says it is off with nothing pending (rebuilt) turns it off here too; one waiting for a code does not", async () => {
    const fw = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
    const off = (pending: { changeId: string; expiresAt: string } | null) =>
      firewallHeartbeatSchema.parse({ proxy: "active", team_chat: { enabled: false, state: "off", message: null, pending, agents: [] } });
    await db.update(teamChat).set({ desired: true, changeId: null }).where(eq(teamChat.organizationId, ORG));
    await recordFirewallHeartbeat(fw, off(null), new Date());
    assert.equal((await row())?.desired, false);
    const waiting = await enableTeamChat(ORG, owner);
    await recordFirewallHeartbeat(fw, off({ changeId: waiting.changeId, expiresAt: new Date(Date.now() + 600_000).toISOString() }), new Date());
    assert.equal((await row())?.changeId, waiting.changeId, "a change waiting for its code is left alone");
    await cancelTeamChat(ORG, owner, waiting.changeId);
  });

  await check("off here but still on there (the disable expired): the beat sends the disable again, once", async () => {
    const fw = (await db.query.vm.findFirst({ where: eq(vm.id, fwId) }))!;
    await db.update(teamChat).set({ desired: false, changeId: null }).where(eq(teamChat.organizationId, ORG));
    // Whatever was queued before is long gone.
    await db.update(firewallCommand).set({ status: "expired" }).where(and(eq(firewallCommand.mitmVmId, fwId), inArray(firewallCommand.status, ["queued", "sent"])));
    const on = firewallHeartbeatSchema.parse({ proxy: "active", team_chat: { enabled: true, state: "running", message: null, pending: null, agents: [] } });
    await recordFirewallHeartbeat(fw, on, new Date());
    await recordFirewallHeartbeat(fw, on, new Date());
    const queued = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, fwId), eq(firewallCommand.action, "teamchat.disable"), inArray(firewallCommand.status, ["queued", "sent"])) });
    assert.equal(queued.length, 1);
    assert.equal((await row())?.desired, false, "the console's off stands");
  });
}

main()
  .catch((e) => {
    fails++;
    console.error(e);
  })
  .finally(async () => {
    if (ORG) await deleteThrowawayOrg(ORG);
    console.log(fails === 0 ? "\nAll team chat DB tests passed" : `\n${fails} test(s) failed`);
    process.exit(fails === 0 ? 0 : 1);
  });
