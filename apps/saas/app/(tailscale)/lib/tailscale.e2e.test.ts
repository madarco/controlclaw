/**
 * DB-backed test for the Tailscale control-plane logic: an auth key becomes a firewall command
 * with the key in the encrypted half, the heartbeat moves the rows, and nothing anywhere holds
 * the key afterwards.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(tailscale)/lib/tailscale.e2e.test.ts"
 *      (needs the local Postgres and SECRETS_ENCRYPTION_KEY)
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { agentTailscale, tailscaleChange } from "@/lib/db/schema/tailscale";
import { event } from "@/lib/db/schema/events";
import { decryptSecret } from "@/lib/secrets-crypto";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import {
  runCancelTailscaleChange,
  runConfirmTailscaleChange,
  runGetAgentTailscale,
  runGetTailscaleChange,
  runJoinTailscale,
  runLeaveTailscale,
} from "./tailscale.server";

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
/** An unsecured box: no firewall behind it, so there is nothing to carry a key. */
const looseId = cuid();
const USER = "test-user-tailscale";
const ADMIN = { userId: USER, memberRole: "admin" };
const MEMBER = { userId: USER, memberRole: "member" };
const KEY = "tskey-auth-kAbCd1234-secretsecretsecret";
const KEY2 = "tskey-auth-kZyXw9876-anothersecretvalue";

function req(url: string, body: unknown, token?: string): Request {
  return new Request(`http://x${url}`, {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function beat(results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(req("/api/vm-agent/firewall", { proxy: "active", features: ["tailscale"], results }, token));
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

const changeRow = async (id: string) => (await db.query.tailscaleChange.findFirst({ where: eq(tailscaleChange.id, id) }))!;
const stateRow = async (vmId: string) => db.query.agentTailscale.findFirst({ where: eq(agentTailscale.vmId, vmId) });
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

const NODE = { name: "ts-bot.tail1234.ts.net", ip: "100.101.102.103" };

async function main() {
  ORG = await createThrowawayOrg("tailscale");
  console.log(`== setup: mitm + two agent boxes under ${ORG} ==`);
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: mitmId, organizationId: ORG, name: `mitm-ts-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date(), ...box },
    { id: ocId, organizationId: ORG, name: `ts-bot-${ocId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: generateEd25519Keypair().publicKey, ...box },
    { id: oc2Id, organizationId: ORG, name: `ts-bot2-${oc2Id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: generateEd25519Keypair().publicKey, ...box },
    { id: looseId, organizationId: ORG, name: `ts-loose-${looseId.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box, secured: false },
  ]);

  console.log("tailscale (control plane)");

  await check("a fresh agent is off the network and offers the join", async () => {
    const v = await runGetAgentTailscale(ORG, ocId, "admin");
    assert.equal(v.state, "off");
    assert.equal(v.node, null);
    assert.equal(v.sshCommand, null);
    assert.equal(v.blocked, null);
    assert.equal(v.canManage, true);
    assert.deepEqual(v.recent, []);
  });

  await check("a member may look but not join, and an unsecured box is refused with a reason", async () => {
    assert.equal((await runGetAgentTailscale(ORG, ocId, "member")).canManage, false);
    await assert.rejects(runJoinTailscale(ORG, MEMBER, { vmId: ocId, authKey: KEY, ssh: true }), /permission/);
    const loose = await runGetAgentTailscale(ORG, looseId, "admin");
    assert.match(String(loose.blocked), /without a firewall/);
    await assert.rejects(runJoinTailscale(ORG, ADMIN, { vmId: looseId, authKey: KEY, ssh: true }), /without a firewall/);
  });

  await check("a firewall box cannot be put on a tailnet at all", async () => {
    // A read is a 404 so that the agent settings page, which loads this alongside four other
    // loaders, still renders the 404 it is written for rather than a 500.
    await assert.rejects(runGetAgentTailscale(ORG, mitmId, "admin"), /not found/i);
    await assert.rejects(runJoinTailscale(ORG, ADMIN, { vmId: mitmId, authKey: KEY, ssh: true }), /Firewall boxes can’t/);
    await assert.rejects(runLeaveTailscale(ORG, ADMIN, mitmId), /Firewall boxes can’t/);
  });

  await check("a join the firewall cannot take leaves nothing stuck at `joining`", async () => {
    // The firewall row is the one thing `requireFirewall` looks at; make it quiet for a moment.
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 10 * 60_000) }).where(eq(vm.id, mitmId));
    await assert.rejects(runJoinTailscale(ORG, ADMIN, { vmId: ocId, authKey: KEY, ssh: true }), /hasn’t reported in recently/);
    assert.notEqual((await stateRow(ocId))?.state, "pending", "a row left at `pending` would spin for ever: nothing can settle it");
    await db.update(vm).set({ lastSeenAt: new Date() }).where(eq(vm.id, mitmId));
  });

  await check("another organization's agent is not found", async () => {
    const other = await createThrowawayOrg("tailscale-2");
    await assert.rejects(runGetAgentTailscale(other, ocId, "admin"), /not found/i);
    await assert.rejects(runJoinTailscale(other, ADMIN, { vmId: ocId, authKey: KEY, ssh: true }), /not found/i);
    await deleteThrowawayOrg(other);
  });

  // ---- join, trust on first use ----
  let changeId = "";
  let commandId = "";

  await check("joining queues a command whose key is stored only as ciphertext", async () => {
    ({ changeId } = await runJoinTailscale(ORG, ADMIN, { vmId: ocId, authKey: KEY, ssh: true }));
    const row = await changeRow(changeId);
    assert.equal(row.kind, "join");
    assert.equal(row.status, "queued");
    assert.match(row.summary, /on your Tailscale network, with Tailscale SSH$/);
    commandId = row.commandId!;
    const command = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(command.action, "tailscale.propose");
    // The plaintext payload names the box and the shape of the change, and nothing else.
    assert.equal(JSON.stringify(command.payload).includes("tskey"), false);
    assert.equal((command.payload.agent as { vmId: string }).vmId, ocId);
    assert.equal(command.payload.ssh, true);
    // And the key IS in the encrypted half, so the firewall gets it exactly once.
    assert.equal(JSON.parse(decryptSecret(JSON.parse(command.payloadCiphertext!))).authKey, KEY);
    assert.equal((await stateRow(ocId))!.state, "pending");
    assert.equal((await lastEvent("tailscale.proposed"))!.payload && true, true);
  });

  await check("the firewall is handed the key once, and the row keeps none of it", async () => {
    const command = await handout();
    assert.equal(command.action, "tailscale.propose");
    assert.equal(command.payload.authKey, KEY, "the firewall gets the key in the hand-out and only there");
    assert.equal((command.payload.agent as { tailnetHostname: string }).tailnetHostname, (await db.query.vm.findFirst({ where: eq(vm.id, ocId) }))!.name);
    const after = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(after.payloadCiphertext, null, "the ciphertext is wiped in the same update that hands it out");
    assert.equal(after.status, "sent");
  });

  await check("a second change while one is open is refused rather than racing it", async () => {
    await assert.rejects(runJoinTailscale(ORG, ADMIN, { vmId: ocId, authKey: KEY2, ssh: true }), /already has a Tailscale change/);
  });

  await check("an applied result records the tailnet name and address and emits tailscale.joined", async () => {
    await beat([{ command_id: commandId, ok: true, status: "applied", message: "", data: { changeId, summary: "Put ts-bot on your Tailscale network, with Tailscale SSH", tofu: true, ssh: true, node: NODE } }]);
    const row = await changeRow(changeId);
    assert.equal(row.status, "applied");
    assert.equal(row.tofu, true);
    const state = (await stateRow(ocId))!;
    assert.equal(state.state, "joined");
    assert.equal(state.tailnetName, NODE.name);
    assert.equal(state.tailnetIp, NODE.ip);
    assert.equal(state.ssh, true);
    const ev = (await lastEvent("tailscale.joined"))!;
    assert.equal((ev.payload as { tofu: boolean }).tofu, true);
    assert.deepEqual((ev.payload as { node: unknown }).node, NODE);
  });

  await check("the section then shows the node and the exact ssh command", async () => {
    // The box is unreachable from here, so the live read fails softly and the stored word stands.
    const v = await runGetAgentTailscale(ORG, ocId, "admin");
    assert.equal(v.state, "joined");
    assert.deepEqual({ name: v.node!.name, ip: v.node!.ip, ssh: v.node!.ssh }, { ...NODE, ssh: true });
    assert.equal(v.sshCommand, `ssh controlclaw@${NODE.name}`);
    assert.equal(v.recent.length, 1);
  });

  // ---- join with a code ----
  await check("a join that needs a code waits, and the wrong code counts down without joining", async () => {
    const { changeId: id } = await runJoinTailscale(ORG, ADMIN, { vmId: oc2Id, authKey: KEY2, ssh: false });
    const command = await handout();
    assert.equal(command.payload.ssh, false);
    await beat([{ command_id: command.id, ok: true, status: "awaiting_code", message: "", data: { changeId: id, summary: "Put ts-bot2 on your Tailscale network", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } }]);
    let row = await runGetTailscaleChange(ORG, id);
    assert.equal(row.status, "awaiting_code");
    assert.equal(row.sentVia, "telegram:Marco");

    await runConfirmTailscaleChange(ORG, ADMIN, id, "000000");
    const confirm = await handout();
    assert.equal(confirm.action, "tailscale.confirm");
    assert.equal(confirm.payload.code, "000000", "the code rides the encrypted half too");
    await beat([{ command_id: confirm.id, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId: id, attemptsLeft: 4 } }]);
    row = await runGetTailscaleChange(ORG, id);
    assert.equal(row.status, "awaiting_code");
    assert.equal(row.attemptsLeft, 4);
    assert.equal((await stateRow(oc2Id))!.state, "pending");

    await runConfirmTailscaleChange(ORG, ADMIN, id, "424242");
    const good = await handout();
    await beat([{ command_id: good.id, ok: true, status: "applied", message: "", data: { changeId: id, summary: "Put ts-bot2 on your Tailscale network", tofu: false, sentVia: "telegram:Marco", ssh: false, node: { name: "ts-bot2.tail1234.ts.net", ip: "100.101.102.104" } } }]);
    const state = (await stateRow(oc2Id))!;
    assert.equal(state.state, "joined");
    assert.equal(state.ssh, false, "SSH off is honoured, and the section says so");
    const ev = (await lastEvent("tailscale.joined"))!;
    assert.equal((ev.payload as { tofu: boolean }).tofu, false);
    assert.equal((ev.payload as { sentVia: string }).sentVia, "telegram:Marco");
  });

  await check("a join the firewall refused leaves the agent off the network, with the reason", async () => {
    // oc2 is joined, so use a leave/rejoin on the second box to get a fresh change.
    await runLeaveTailscale(ORG, ADMIN, oc2Id);
    const out = await handout();
    await beat([{ command_id: out.id, ok: true, status: "applied", message: "", data: { changeId: (await db.query.tailscaleChange.findFirst({ where: and(eq(tailscaleChange.vmId, oc2Id), eq(tailscaleChange.kind, "leave")), orderBy: [desc(tailscaleChange.createdAt)] }))!.id, tofu: true, node: null } }]);

    const { changeId: id } = await runJoinTailscale(ORG, ADMIN, { vmId: oc2Id, authKey: KEY2, ssh: true });
    const command = await handout();
    await beat([{ command_id: command.id, ok: false, status: "failed", message: "Tailscale could not join the network: invalid key: unauthorized", data: { changeId: id } }]);
    const row = await changeRow(id);
    assert.equal(row.status, "failed");
    const state = (await stateRow(oc2Id))!;
    assert.equal(state.state, "failed");
    assert.match(String(state.lastError), /invalid key/);
    assert.match(String((await lastEvent("tailscale.failed"))!.payload && JSON.stringify((await lastEvent("tailscale.failed"))!.payload)), /invalid key/);
  });

  await check("cancelling a join drops it and puts the agent back to off", async () => {
    const { changeId: id } = await runJoinTailscale(ORG, ADMIN, { vmId: oc2Id, authKey: KEY2, ssh: true });
    await handout();
    await runCancelTailscaleChange(ORG, ADMIN, id);
    assert.equal((await changeRow(id)).status, "cancelled");
    assert.equal((await stateRow(oc2Id))!.state, "off");
    const queued = await handout();
    assert.equal(queued.action, "tailscale.cancel", "the firewall is told to drop its pending code");
    assert.ok(await lastEvent("tailscale.cancelled"));
  });

  // ---- leave ----
  await check("leaving carries no key at all and clears the node", async () => {
    const { changeId: id } = await runLeaveTailscale(ORG, ADMIN, ocId);
    const row = await changeRow(id);
    assert.equal(row.kind, "leave");
    const command = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, row.commandId!) }))!;
    assert.equal(command.payloadCiphertext, null, "there is nothing secret about leaving");
    const handed = await handout();
    assert.equal(handed.payload.authKey, undefined);
    await beat([{ command_id: handed.id, ok: true, status: "applied", message: "", data: { changeId: id, summary: "Take ts-bot off your Tailscale network", tofu: true, node: null } }]);
    const state = (await stateRow(ocId))!;
    assert.equal(state.state, "off");
    assert.equal(state.tailnetName, null);
    assert.equal(state.tailnetIp, null);
    const v = await runGetAgentTailscale(ORG, ocId, "admin");
    assert.equal(v.node, null);
    assert.equal(v.sshCommand, null);
    assert.ok(await lastEvent("tailscale.left"));
  });

  await check("leaving an agent that is not on a network is refused", async () => {
    await assert.rejects(runLeaveTailscale(ORG, ADMIN, ocId), /isn’t on a Tailscale network/);
  });

  await check("a change cancelled while the firewall was already applying it still records the box", async () => {
    // The dangerous version of this race: the box IS on a tailnet and the console says it is not,
    // which is the one state from which Leave can never be offered again.
    const { changeId: id } = await runJoinTailscale(ORG, ADMIN, { vmId: oc2Id, authKey: KEY2, ssh: true });
    const command = await handout();
    await runCancelTailscaleChange(ORG, ADMIN, id);
    assert.equal((await changeRow(id)).status, "cancelled");
    await beat([{ command_id: command.id, ok: true, status: "applied", message: "", data: { changeId: id, tofu: true, ssh: true, node: { name: "late.tail1234.ts.net", ip: "100.101.102.199" } } }]);
    const state = (await stateRow(oc2Id))!;
    assert.equal(state.state, "joined", "the row follows the box, not the cancelled change");
    assert.equal(state.tailnetName, "late.tail1234.ts.net");
    assert.equal((await changeRow(id)).status, "cancelled", "and the change stays cancelled");
    // Which means the console can now take it off again.
    const { changeId: out } = await runLeaveTailscale(ORG, ADMIN, oc2Id);
    const leaveCmd = await handout();
    await beat([{ command_id: leaveCmd.id, ok: true, status: "applied", message: "", data: { changeId: out, tofu: true, node: null } }]);
    assert.equal((await stateRow(oc2Id))!.state, "off");
  });

  await check("an expired code asks the firewall to forget the key it is still holding", async () => {
    const { changeId: id } = await runJoinTailscale(ORG, ADMIN, { vmId: oc2Id, authKey: KEY2, ssh: true });
    const command = await handout();
    await beat([{ command_id: command.id, ok: true, status: "awaiting_code", message: "", data: { changeId: id, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() - 1000).toISOString(), attemptsLeft: 5 } }]);
    // Reading it is what expires it (no cron), and expiring it must not leave the key sitting in
    // the firewall's memory until its own ten-minute TTL runs out.
    assert.equal((await runGetTailscaleChange(ORG, id)).status, "expired");
    const queued = await handout();
    assert.equal(queued.action, "tailscale.cancel");
    assert.equal(queued.payload.changeId, id);
    assert.equal((await stateRow(oc2Id))!.state, "off", "and the section stops saying `joining…`");
  });

  await check("a result's own changeId is ignored: the command it answers is what settles", async () => {
    const other = await createThrowawayOrg("tailscale-3");
    const otherVm = cuid();
    await db.insert(vm).values({ id: otherVm, organizationId: other, name: `ts-other-${otherVm.slice(0, 6)}`, status: "running", role: "openclaw", ...box });
    const strayId = cuid();
    await db.insert(tailscaleChange).values({ id: strayId, organizationId: other, vmId: otherVm, kind: "join", summary: "stray", status: "queued" });
    const { changeId: mine } = await runJoinTailscale(ORG, ADMIN, { vmId: ocId, authKey: KEY, ssh: true });
    const command = await handout();
    // The firewall answers our command but names THEIR change id in the result data. The change
    // is looked up from the COMMAND's payload, so a tampered or mistaken `data.changeId` can
    // never reach across to another organisation's row.
    await beat([{ command_id: command.id, ok: true, status: "applied", message: "", data: { changeId: strayId, tofu: true, node: NODE } }]);
    assert.equal((await db.query.tailscaleChange.findFirst({ where: eq(tailscaleChange.id, strayId) }))!.status, "queued", "another org's change is untouched");
    assert.equal((await changeRow(mine)).status, "applied", "and our own command settles our own change");
    await deleteThrowawayOrg(other);
  });

  await check("no auth key in any table, event or command anywhere in the org", async () => {
    const dump = JSON.stringify([
      await db.query.agentTailscale.findMany({ where: eq(agentTailscale.organizationId, ORG) }),
      await db.query.tailscaleChange.findMany({ where: eq(tailscaleChange.organizationId, ORG) }),
      await db.query.firewallCommand.findMany({ where: eq(firewallCommand.organizationId, ORG) }),
      await db.select().from(event).where(eq(event.organizationId, ORG)),
    ]);
    for (const s of [KEY, KEY2, "tskey"]) assert.ok(!dump.includes(s), `found ${s.slice(0, 16)} in the tables`);
  });

  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  process.exit(1);
});
