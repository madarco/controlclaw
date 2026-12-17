/**
 * DB-backed test for the channel-connections control plane: proposals become firewall commands
 * with the token encrypted, results from the heartbeat move the rows, a connection lives on one
 * agent at a time and can be moved, reads never touch a box.
 * Run: set -a; source .env; set +a; npx tsx -r ./scripts/server-only-shim.cjs "app/(channels)/lib/channels.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { channelChange, channelConnection } from "@/lib/db/schema/channels";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { POST as readyPOST } from "@/app/(vm)/api/vm-agent/ready/route";
import { GET as identitiesGET } from "@/app/(vm)/api/vm-agent/identities/route";
import {
  runAddConnection,
  runApprovePairing,
  runAssignConnection,
  runCancelChannelChange,
  runConfirmChannelChange,
  runGetChannelChange,
  runListAgentChannels,
  runListConnections,
  runRemoveConnection,
  runReplaceSecret,
  runUnassignConnection,
  runWhatsappLogin,
  orphanOrgChannelConnections,
  runGetCodeRecipients,
  runChangeCodeRecipient,
} from "./channels.server";

/**
 * What a box answers `GET /channels/status` while a test is looking at it, or null for a box that
 * is not answering. Reads go straight to the agent (`callVmAgent`), so this is the only way to
 * exercise the repair that settles a write nobody heard the end of.
 */
let boxStatus: Record<string, unknown> | null = null;
const realFetch = globalThis.fetch;
/** Every agent path this test asked for, to check what the console does NOT read. */
const agentPaths: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("/__cc/agent/")) agentPaths.push(url.slice(url.indexOf("/__cc/agent/")));
  if (url.includes("/__cc/agent/channels/status")) {
    if (!boxStatus) throw new Error("connect ECONNREFUSED");
    return new Response(JSON.stringify(boxStatus), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input as never, init);
}) as typeof globalThis.fetch;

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
const ocKeys = generateEd25519Keypair();
const ocId = cuid();
const oc2Id = cuid();
const USER = "test-user-ch";
const ADMIN = { userId: USER, memberRole: "admin" };
const TOKEN_A = "123456:abcdefghijklmnopqrstuvwx";
const TOKEN_B = "999999:zzzzzzzzzzzzzzzzzzzzzzzz";

function req(url: string, body: unknown, token?: string, method = "POST"): Request {
  return new Request(`http://x${url}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

async function beat(
  results: unknown[] = [],
  inventory?: { channels: Array<{ id: string; type: string; assignedVmId: string | null }> },
  codeRecipients?: Record<string, unknown>,
) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(
    req("/api/vm-agent/firewall", { proxy: "active", results, ...(inventory ? { inventory } : {}), ...(codeRecipients ? { code_recipients: codeRecipients } : {}) }, token),
  );
  assert.equal(res.status, 200);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

async function change(id: string) {
  return (await db.query.channelChange.findFirst({ where: eq(channelChange.id, id) }))!;
}
async function connection(id: string) {
  return db.query.channelConnection.findFirst({ where: eq(channelConnection.id, id) });
}
/** Connection ids the console has recorded as orphaned, newest first. */
async function orphanEvents(): Promise<string[]> {
  const rows = await db
    .select()
    .from(event)
    .where(and(eq(event.organizationId, ORG), eq(event.type, "channel.orphaned")))
    .orderBy(desc(event.createdAt));
  return rows.map((r) => (r.payload as { connectionId: string }).connectionId);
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

/** Hand the queued proposal to the "firewall" and answer it in one go. */
async function settle(changeId: string, result: { ok: boolean; status: string; message?: string; data?: Record<string, unknown> }) {
  const h = await beat();
  assert.ok(h.command, "a command was waiting");
  await beat([{ command_id: h.command!.id, message: "", ...result, data: { changeId, ...(result.data ?? {}) } }]);
  return h.command!;
}

async function main() {
  ORG = await createThrowawayOrg("channels");
  console.log(`== setup: mitm + two openclaw rows under ${ORG} ==`);
  const common = { organizationId: ORG, provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
  await db.insert(vm).values([
    { ...common, id: mitmId, name: `mitm-ch-${mitmId.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: mitmKeys.publicKey, lastSeenAt: new Date() },
    // The boxes are off: the live read is skipped, so nothing here touches an agent.
    { ...common, id: ocId, name: `ch-bot-${ocId.slice(0, 6)}`, status: "off", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: ocKeys.publicKey },
    { ...common, id: oc2Id, name: `ch-two-${oc2Id.slice(0, 6)}`, status: "off", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: ocKeys.publicKey },
  ]);

  // `callVmAgent` signs with the box's own key before it will talk to it, so a box a test reads
  // needs one. Generated here rather than at insert time to keep the rows above about what they
  // are for.
  await db.update(vm).set({ saasPrivateKey: (await generateEd25519Keypair()).privateKey }).where(inArray(vm.id, [ocId, oc2Id]));

  await check("identities carry name and hostname for the firewall", async () => {
    const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
    const res = await identitiesGET(req("/api/vm-agent/identities", null, token, "GET"));
    const body = (await res.json()) as { identities: Array<{ vm_id: string; hostname: string; name: string }> };
    const me = body.identities.find((i) => i.vm_id === ocId)!;
    assert.equal(me.hostname, `${me.name}.vm.controlclaw.com`);
  });

  await check("a fresh organization lists no connections and a reachable firewall", async () => {
    const v = await runListConnections(ORG, "admin");
    assert.equal(v.connections.length, 0);
    assert.equal(v.firewall.reachable, true);
    assert.equal(v.canManage, true);
    assert.equal(v.agents.length, 2);
  });

  await check("members without the permission cannot add a connection", async () => {
    await assert.rejects(runAddConnection(ORG, { userId: USER, memberRole: "viewer" }, { type: "telegram", botToken: TOKEN_A }), /Insufficient/);
  });

  let changeId = "";
  let commandId = "";
  let tgId = "";
  await check("add without an agent: a queued command carries the token only as ciphertext", async () => {
    ({ changeId } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A, label: "@bot" }));
    const c = await change(changeId);
    assert.equal(c.status, "queued");
    assert.equal(c.summary, "Add a Telegram connection (…uvwx)");
    assert.equal(c.vmId, null);
    tgId = c.connectionId!;
    commandId = c.commandId!;
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(cmd.action, "channels.propose");
    assert.ok(cmd.payloadCiphertext);
    assert.ok(!JSON.stringify(cmd.payload).includes("abcdefghijklmnopqrstuvwx"));
    assert.ok(!cmd.payloadCiphertext!.includes("abcdefghijklmnopqrstuvwx"));
    assert.equal(cmd.payload.connectionId, tgId);
    assert.equal(cmd.payload.agent, null);
    const row = await connection(tgId);
    assert.equal(row?.state, "pending");
    assert.equal(row?.vmId, null);
    assert.equal(row?.secretHint, "…uvwx");
    assert.equal(row?.label, "@bot");
    assert.equal((await lastEvent("channel.proposed"))?.actorUserId, USER);
  });

  await check("a second change while one is open is refused, whatever it touches", async () => {
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "slack", botToken: "xoxb-1", appToken: "xapp-1" }), /Another channel change is in progress/);
  });

  await check("the heartbeat hands the command out with the token decrypted, and wipes it", async () => {
    const h = await beat();
    assert.equal(h.command?.id, commandId);
    assert.deepEqual(h.command?.payload.secret, { botToken: TOKEN_A });
    assert.equal(h.command?.payload.kind, "add");
    const cmd = (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, commandId) }))!;
    assert.equal(cmd.status, "sent");
    assert.equal(cmd.payloadCiphertext, null);
  });

  await check("an applied (TOFU) result activates the connection, still on no agent", async () => {
    await beat([{ command_id: commandId, ok: true, status: "applied", message: "", data: { changeId, summary: "Add a Telegram connection (…uvwx)", tofu: true, mode: "plain" } }]);
    const c = await change(changeId);
    assert.equal(c.status, "applied");
    assert.equal(c.tofu, true);
    const row = await connection(tgId);
    assert.equal(row?.state, "active");
    assert.equal(row?.vmId, null);
    assert.equal(row?.mode, "plain");
    assert.equal(((await lastEvent("channel.applied"))?.payload as { tofu: boolean }).tofu, true);
    const v = await runListConnections(ORG, "admin");
    assert.equal(v.pending, null);
    assert.equal(v.connections[0].assignedVm, null);
  });

  await check("the agent page offers it under 'available', not 'assigned'", async () => {
    const v = await runListAgentChannels(ORG, ocId, "admin");
    assert.equal(v.assigned.length, 0);
    assert.deepEqual(v.available.map((c) => c.id), [tgId]);
  });

  await check("the same bot connected again is refused and pointed at the connection on no agent (F4)", async () => {
    // A token ending the same is the same bot: the agent's Add channel offers that connection instead.
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A, vmId: ocId }), /connected already and is on no agent[\s\S]*Add that one here from Add channel/);
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A }), /connected already and is on no agent[\s\S]*Put it on an agent/);
    assert.equal((await db.query.channelChange.findMany({ where: eq(channelChange.organizationId, ORG) })).filter((c) => c.kind === "add").length, 1, "nothing queued");
  });

  await check("assign puts it on an agent and the row follows the result", async () => {
    ({ changeId } = await runAssignConnection(ORG, ADMIN, { connectionId: tgId, vmId: ocId }));
    const c = await change(changeId);
    assert.equal(c.kind, "assign");
    assert.equal(c.vmId, ocId);
    assert.match(c.summary, /^Enable Telegram @bot on /);
    const cmd = await settle(changeId, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    assert.equal((cmd.payload.agent as { vmId: string }).vmId, ocId);
    assert.equal(cmd.payload.from, undefined);
    assert.equal((await connection(tgId))?.vmId, ocId);
    const v = await runListAgentChannels(ORG, ocId, "admin");
    assert.deepEqual(v.assigned.map((x) => x.id), [tgId]);
    assert.equal(v.available.length, 0);
  });

  await check("a second connection of the same type is refused on that agent", async () => {
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_B, vmId: ocId }), /already has a Telegram connection/);
    // The same bot again, for no agent: it is on one already (F4).
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A }), /connected already, on another agent[\s\S]*Move it from All channels/);
  });

  await check("approving a pairing needs the agent running", async () => {
    await assert.rejects(runApprovePairing(ORG, ADMIN, { connectionId: tgId, code: "K7PQ", senderId: "8734" }), /isn’t running/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
  });

  await check("a pairing approval travels with the connection, not the agent", async () => {
    ({ changeId } = await runApprovePairing(ORG, ADMIN, { connectionId: tgId, code: "K7PQ", senderId: "8734", label: "Marco" }));
    const c = await change(changeId);
    assert.equal(c.summary, "Approve Telegram sender Marco (8734)");
    const cmd = await settle(changeId, { ok: true, status: "applied", data: { tofu: true, approvedSender: "telegram:Marco" } });
    assert.deepEqual(cmd.payload.pairing, { code: "K7PQ", senderId: "8734", label: "Marco" });
    assert.equal((await change(changeId)).status, "applied");
    assert.equal((await connection(tgId))?.state, "active");
  });

  await check("an approval the agent never confirmed is unconfirmed, not failed, and frees the organization", async () => {
    // Production, 2026-09-24: the box approved the sender after 28 s, the firewall gave up at 25 s.
    // Reporting that as failed is the lie that left the console saying nobody was approved.
    ({ changeId } = await runApprovePairing(ORG, ADMIN, { connectionId: tgId, code: "SLOW", senderId: "1234567890", label: "Marco" }));
    await settle(changeId, {
      ok: true,
      status: "unconfirmed",
      message: "The agent has not confirmed this yet. If it approved them, it will show here within a minute.",
      data: { unconfirmed: true },
    });
    const c = await change(changeId);
    assert.equal(c.status, "unconfirmed");
    assert.match(c.error ?? "", /has not confirmed this yet/);
    assert.equal((await connection(tgId))?.state, "active", "the connection is untouched: an approval never moves it");
    // Final, not open: the organization is not locked out of its next change by a change nobody
    // can finish. Nothing here can be retried either — the box has spent the pairing code.
    assert.equal((await runListConnections(ORG, "admin")).pending, null);
  });

  await check("the firewall reading the approval back off the agent lands as its own applied row", async () => {
    const before = await db.$count(channelChange, eq(channelChange.organizationId, ORG));
    await beat([
      {
        command_id: `channels.reconciled:${tgId}`,
        ok: true,
        status: "applied",
        message: "",
        data: { connectionId: tgId, vmId: ocId, type: "telegram", senders: [{ id: "1234567890", label: "Marco" }] },
      },
    ]);
    assert.equal(await db.$count(channelChange, eq(channelChange.organizationId, ORG)), before + 1);
    const row = (await db.query.channelChange.findFirst({ where: eq(channelChange.organizationId, ORG), orderBy: [desc(channelChange.createdAt)] }))!;
    assert.equal(row.kind, "approve_pairing");
    assert.equal(row.status, "applied");
    assert.equal(row.summary, "Approve Telegram sender Marco (1234567890): approved on the agent, recorded now");
    assert.equal(row.connectionId, tgId);
    // This row is how the console knows somebody is approved here (ChannelsPanel `approvedHere`).
    const view = await runListAgentChannels(ORG, ocId, "admin");
    assert.ok(view.recent.some((r) => r.kind === "approve_pairing" && r.status === "applied"));
    assert.equal(((await lastEvent("channel.applied"))?.payload as { reconciled?: boolean })?.reconciled, true);
  });

  await check("a reconcile report naming a connection of another organization writes nothing", async () => {
    const before = await db.$count(channelChange, eq(channelChange.organizationId, ORG));
    await beat([
      {
        command_id: "channels.reconciled:not-this-orgs-connection",
        ok: true,
        status: "applied",
        message: "",
        data: { connectionId: "not-this-orgs-connection", vmId: ocId, type: "telegram", senders: [{ id: "999", label: "Nobody" }] },
      },
    ]);
    assert.equal(await db.$count(channelChange, eq(channelChange.organizationId, ORG)), before);
  });

  // ---- T-83: who gets confirmation codes ----
  await check("the two lists come off the beat and are never joined", async () => {
    const recip = (over: Record<string, unknown> = {}) => ({
      approved: [],
      allowed: [
        { connectionId: "c-x", type: "telegram", connectionLabel: "@atlas_example_bot", senderId: "1234567890", senderLabel: "Marco", at: "2026-09-20T09:00:00Z", vmId: ocId, agentName: "atlas" },
      ],
      ...over,
    });
    // Nothing reported yet: the card has to be able to say so rather than show an empty list.
    const before = await runGetCodeRecipients(ORG, "admin");
    assert.equal(before.reported, false);
    assert.equal(before.allowed, null, "not the same as nobody to add");

    await beat([], undefined, recip());
    const v = await runGetCodeRecipients(ORG, "admin");
    assert.equal(v.reported, true);
    assert.deepEqual(v.approved, [], "the broken organization: nobody can confirm anything");
    assert.equal(v.allowed?.length, 1);
    assert.equal(v.allowed?.[0].senderLabel, "Marco");
    assert.ok(v.at, "and when the firewall said it");
  });

  await check("a beat with no section at all leaves what the firewall last said alone", async () => {
    await beat();
    const v = await runGetCodeRecipients(ORG, "admin");
    assert.equal(v.reported, true, "absent is not empty: an older build must not wipe the card");
    assert.equal(v.allowed?.length, 1);
  });

  await check("an allow list the firewall could not read is reported as short, not empty", async () => {
    await beat([], undefined, { approved: [], allowedError: { busy: true, message: "The agent is busy right now, so who it has allowed could not be read." } });
    const v = await runGetCodeRecipients(ORG, "admin");
    assert.equal(v.allowed, null, "the firewall sent no list");
    assert.equal(v.allowedError?.busy, true);
  });

  /**
   * The connection the tests above put on `ocId`. Reused rather than added: an agent holds one
   * connection per channel type, and who gets the codes is a property of the connection, not of a
   * fresh one made for this.
   */
  async function assignedTelegram(): Promise<string> {
    const row = await db.query.channelConnection.findFirst({
      where: and(eq(channelConnection.organizationId, ORG), eq(channelConnection.vmId, ocId), eq(channelConnection.type, "telegram")),
    });
    assert.ok(row, "the tests above left a Telegram connection on this agent");
    return row!.id;
  }

  await check("adding somebody is a firewall change, and the firewall is the one that checks the agent", async () => {
    const connId = await assignedTelegram();
    // An add needs the agent, because the firewall re-reads OpenClaw's allow list at apply time.
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
    await assert.rejects(runChangeCodeRecipient("add_sender", ORG, ADMIN, { connectionId: connId, senderId: "1234567890", label: "Marco" }), /isn’t running/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));

    const { changeId } = await runChangeCodeRecipient("add_sender", ORG, ADMIN, { connectionId: connId, senderId: "1234567890", label: "Marco" });
    const row = await change(changeId);
    assert.equal(row.kind, "add_sender");
    assert.equal(row.summary, "Let Telegram Marco (1234567890) receive confirmation codes");
    const cmd = await settle(changeId, { ok: true, status: "applied", data: { tofu: true, senderId: "1234567890" } });
    assert.equal(cmd.action, "channels.propose");
    assert.deepEqual(cmd.payload.sender, { id: "1234567890", label: "Marco" }, "and no pairing code: nothing is approved in OpenClaw here");
    assert.equal((await change(changeId)).status, "applied");
    // The connection itself is untouched: this changes who the FIREWALL sends a code to.
    const conn = await connection(connId);
    assert.equal(conn?.state, "active");
    assert.equal(conn?.vmId, ocId);
    assert.equal(conn?.lastError, null);
  });

  await check("a sender the agent has since dropped fails the change and nothing else", async () => {
    const connId = await assignedTelegram();
    const { changeId } = await runChangeCodeRecipient("add_sender", ORG, ADMIN, { connectionId: connId, senderId: "999" });
    await settle(changeId, { ok: false, status: "failed", message: "Telegram 999 is no longer on the agent's own list, so nothing was changed." });
    const row = await change(changeId);
    assert.equal(row.status, "failed");
    assert.match(String(row.error), /no longer on the agent's own list/);
    assert.equal((await connection(connId))?.lastError, null, "a recipient that could not be added is not a broken connection");
  });

  await check("removing one does not need the agent at all", async () => {
    const connId = await assignedTelegram();
    // An agent that is off must never be able to strand a recipient nobody can take away.
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
    const { changeId } = await runChangeCodeRecipient("remove_sender", ORG, ADMIN, { connectionId: connId, senderId: "1234567890", label: "Marco" });
    assert.equal((await change(changeId)).summary, "Stop sending confirmation codes to Telegram Marco (1234567890)");
    await settle(changeId, { ok: true, status: "applied", data: { tofu: false, senderId: "1234567890", noRecipientsLeft: true } });
    assert.equal((await change(changeId)).status, "applied");
    assert.equal((await connection(connId))?.state, "active");
    assert.equal((await connection(connId))?.vmId, ocId, "and still on that agent");
  });

  await check("the agent's Channels page lists who is approved on its connections, from the firewall's report", async () => {
    const connId = await assignedTelegram();
    const person = (connectionId: string, senderId: string, senderLabel: string | null) => ({
      connectionId,
      type: "telegram",
      connectionLabel: "@bot",
      senderId,
      senderLabel,
      at: "2026-11-09T10:00:00Z",
      vmId: ocId,
      agentName: "oc",
    });
    await beat([], undefined, {
      approved: [person(connId, "1234567890", "Marco D'Alia (@marco_example)"), person("c-elsewhere", "42", "Not here")],
      allowed: [person(connId, "555", null)],
    });
    const v = await runListAgentChannels(ORG, ocId, "admin", new Date(), { readBox: false });
    assert.deepEqual(
      v.approved?.map((p) => [p.senderId, p.label, p.getsCodes]),
      [
        ["1234567890", "Marco D'Alia (@marco_example)", true],
        ["555", null, false],
      ],
      "only this agent's connections, the confirmed ones first",
    );
  });

  await check("the card's history is its own, and a member may read it but not change it", async () => {
    const v = await runGetCodeRecipients(ORG, "member");
    assert.equal(v.canManage, false);
    assert.ok(v.recent.length >= 2, "the adds and removes above");
    assert.equal(v.recent.every((r) => r.kind === "add_sender" || r.kind === "remove_sender"), true, "no token replacements in here");
    await assert.rejects(
      runChangeCodeRecipient("add_sender", ORG, { userId: USER, memberRole: "member" }, { connectionId: await assignedTelegram(), senderId: "1" }),
      /permission/i,
    );
  });

  await check("replacing the token keeps the connection live until the new one is applied", async () => {
    ({ changeId } = await runReplaceSecret(ORG, ADMIN, { connectionId: tgId, botToken: TOKEN_B }));
    assert.equal((await connection(tgId))?.secretHint, "…uvwx", "the old hint stands while the replacement waits");
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const h = await beat();
    await beat([{ command_id: h.command!.id, ok: true, status: "awaiting_code", message: "", data: { changeId, sentVia: "telegram:Marco", expiresAt, attemptsLeft: 5 } }]);
    const c = await change(changeId);
    assert.equal(c.status, "awaiting_code");
    assert.equal(c.sentVia, "telegram:Marco");
    await runConfirmChannelChange(ORG, ADMIN, changeId, "481920");
    await assert.rejects(runConfirmChannelChange(ORG, ADMIN, changeId, "481920"), /still checking/);
    const h2 = await beat();
    assert.equal(h2.command?.action, "channels.confirm");
    assert.equal(h2.command?.payload.code, "481920");
    // A wrong code lowers attemptsLeft and keeps waiting.
    await beat([{ command_id: h2.command!.id, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId, attemptsLeft: 4 } }]);
    assert.equal((await runGetChannelChange(ORG, changeId)).attemptsLeft, 4);
    // The right one applies it.
    await runConfirmChannelChange(ORG, ADMIN, changeId, "481920");
    const h3 = await beat();
    await beat([{ command_id: h3.command!.id, ok: true, status: "applied", message: "", data: { changeId, tofu: false, sentVia: "telegram:Marco", mode: "plain" } }]);
    assert.equal((await change(changeId)).tofu, false);
    assert.equal((await connection(tgId))?.secretHint, "…zzzz");
  });

  await check("moving it to another agent carries where it comes from", async () => {
    ({ changeId } = await runAssignConnection(ORG, ADMIN, { connectionId: tgId, vmId: oc2Id }));
    const c = await change(changeId);
    assert.match(c.summary, /^Move Telegram @bot to /);
    const cmd = await settle(changeId, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    assert.equal((cmd.payload.from as { vmId: string }).vmId, ocId);
    assert.equal((cmd.payload.agent as { vmId: string }).vmId, oc2Id);
    assert.equal((await connection(tgId))?.vmId, oc2Id);
    assert.equal((await runListAgentChannels(ORG, ocId, "admin")).assigned.length, 0);
  });

  await check("assigning it where it already is is refused", async () => {
    await assert.rejects(runAssignConnection(ORG, ADMIN, { connectionId: tgId, vmId: oc2Id }), /already on that agent/);
  });

  await check("unassign takes it off and leaves it in the organization", async () => {
    ({ changeId } = await runUnassignConnection(ORG, ADMIN, tgId));
    assert.match((await change(changeId)).summary, /^Disable Telegram @bot on /);
    await settle(changeId, { ok: true, status: "applied", data: { tofu: true } });
    const row = await connection(tgId);
    assert.equal(row?.vmId, null);
    assert.equal(row?.state, "active");
  });

  await check("a failed add marks the connection failed and emits channel.failed", async () => {
    const { changeId: id } = await runAddConnection(ORG, ADMIN, { type: "slack", botToken: "xoxb-1234567890", appToken: "xapp-1234567890", vmId: ocId });
    const slackId = (await change(id)).connectionId!;
    await settle(id, { ok: false, status: "failed", message: "agent 500: invalid_auth" });
    const c = await change(id);
    assert.equal(c.status, "failed");
    const row = await connection(slackId);
    assert.equal(row?.state, "failed");
    assert.equal(row?.lastError, "agent 500: invalid_auth");
    assert.equal(((await lastEvent("channel.failed"))?.payload as { type: string }).type, "slack");
  });

  // T-86. Turning a channel on restarts OpenClaw's gateway inside the config patch — 33 s
  // measured on a CX23 — so the firewall can stop listening before the box stops working.
  await check("a write the agent never confirmed is not a failure, and the row survives it", async () => {
    const { changeId: id } = await runAddConnection(ORG, ADMIN, { type: "slack", botToken: "xoxb-1111111111", appToken: "xapp-1111111111", vmId: oc2Id });
    const slackId = (await change(id)).connectionId!;
    await settle(id, {
      ok: true,
      status: "unconfirmed",
      message: "Your agent is taking longer than usual to finish this.",
      data: { unconfirmed: true, unconfirmedWhat: "apply", vmId: oc2Id },
    });
    const c = await change(id);
    assert.equal(c.status, "unconfirmed");
    const row = await connection(slackId);
    assert.equal(row?.state, "pending", "not failed, and above all not removed");
    assert.equal(row?.vmId, oc2Id, "it is on the agent the change named");
    assert.match(String(row?.lastError), /longer than usual/);
    assert.equal(await lastEvent("channel.failed").then((e) => e?.payload && (e.payload as { connectionId?: string }).connectionId === slackId), false, "nothing told the org this failed");

    // The box comes back and says it has the channel: the row repairs itself on the next read.
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, oc2Id));
    boxStatus = { channels: { slack: { configured: true, running: true, connected: true, lastError: null } }, pairings: [], pairingsError: null, whatsappLogin: null };
    try {
      await runListConnections(ORG, "admin");
      const repaired = await connection(slackId);
      assert.equal(repaired?.state, "active", "the box has it, so it is on");
      assert.equal(repaired?.lastError, null);
    } finally {
      boxStatus = null;
      await db.update(vm).set({ status: "off" }).where(eq(vm.id, oc2Id));
    }
    await db.delete(channelConnection).where(eq(channelConnection.id, slackId));
  });

  await check("a row already stuck as failed is repaired the moment the box is asked", async () => {
    // The shape production was left in: `agent_channel.state=failed` with the bot running.
    const stuckId = cuid();
    await db.insert(channelConnection).values({
      id: stuckId,
      organizationId: ORG,
      vmId: ocId,
      type: "whatsapp",
      label: "stuck",
      state: "failed",
      lastError: "agent 500: gateway call config.patch timed out",
    });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
    boxStatus = { channels: { whatsapp: { configured: true, running: true, connected: true, lastError: null } }, pairings: [], pairingsError: null, whatsappLogin: null };
    try {
      await runListConnections(ORG, "admin");
      const row = await connection(stuckId);
      assert.equal(row?.state, "active");
      assert.equal(row?.lastError, null, "and the message nobody could act on is gone with it");
    } finally {
      boxStatus = null;
      await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
      await db.delete(channelConnection).where(eq(channelConnection.id, stuckId));
    }
  });

  await check("a box that shows the WhatsApp code itself: the console gets the state, never the image, and does not ask for it", async () => {
    await db.update(vm).set({ status: "running", software: { agent: null, release: null, openclaw: "2026.9.7", features: ["whatsapp_page"] } }).where(eq(vm.id, ocId));
    boxStatus = { channels: {}, pairings: [], pairingsError: null, whatsappLogin: { state: "qr" } };
    agentPaths.length = 0;
    try {
      const v = await runListAgentChannels(ORG, ocId, "admin");
      assert.deepEqual(v.live.whatsappLogin, { state: "qr", qrDataUrl: null, message: null, onBox: true });
      assert.ok(!agentPaths.some((p) => p.includes("/channels/whatsapp/login")), agentPaths.join(", "));
    } finally {
      boxStatus = null;
      await db.update(vm).set({ status: "off", software: null }).where(eq(vm.id, ocId));
    }
  });

  await check("a pending row nobody has written yet is never repaired", async () => {
    // Two ways a `pending` row exists without any write having happened: an `add` still waiting
    // for its confirmation code, and a WhatsApp link waiting for the QR. In both the box can
    // already report that channel configured — from an earlier connection, or because the block
    // is written before the scan — and marking either "Connected" would be a lie.
    const freshId = cuid();
    await db.insert(channelConnection).values({ id: freshId, organizationId: ORG, vmId: ocId, type: "whatsapp", label: "fresh", state: "pending" });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
    boxStatus = { channels: { whatsapp: { configured: true, running: true, connected: true, lastError: null } }, pairings: [], pairingsError: null, whatsappLogin: null };
    try {
      await runListConnections(ORG, "admin");
      assert.equal((await connection(freshId))?.state, "pending", "no write was attempted, so there is nothing to confirm");
    } finally {
      boxStatus = null;
      await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
      await db.delete(channelConnection).where(eq(channelConnection.id, freshId));
    }
  });

  await check("a row with a change still in flight is left to that change", async () => {
    const busyId = cuid();
    await db.insert(channelConnection).values({
      id: busyId,
      organizationId: ORG,
      vmId: ocId,
      type: "whatsapp",
      label: "busy",
      state: "failed",
      lastError: "agent 500: gateway call config.patch timed out",
    });
    const openId = cuid();
    await db.insert(channelChange).values({
      id: openId,
      organizationId: ORG,
      connectionId: busyId,
      vmId: ocId,
      kind: "replace",
      channelType: "whatsapp",
      status: "awaiting_code",
      summary: "in flight",
      requestedByUserId: ADMIN.userId,
    });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
    boxStatus = { channels: { whatsapp: { configured: true, running: true, connected: true, lastError: null } }, pairings: [], pairingsError: null, whatsappLogin: null };
    try {
      await runListConnections(ORG, "admin");
      assert.equal((await connection(busyId))?.state, "failed", "the open change settles this, not a background read");
    } finally {
      boxStatus = null;
      await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
      await db.delete(channelChange).where(eq(channelChange.id, openId));
      await db.delete(channelConnection).where(eq(channelConnection.id, busyId));
    }
  });

  await check("a removal the agent never confirmed still takes the connection off the console", async () => {
    // The firewall drops the connection from its own store before it hears back, so a row left
    // active and pointing at the old agent is a connection no code can be routed through.
    const { changeId: addId } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: "5555555555:AAremovemeplease", vmId: ocId });
    const goneId = (await change(addId)).connectionId!;
    await settle(addId, { ok: true, status: "applied", data: { tofu: true, vmId: ocId } });
    const { changeId: rmId } = await runRemoveConnection(ORG, ADMIN, goneId);
    await settle(rmId, { ok: true, status: "unconfirmed", message: "not confirmed", data: { unconfirmed: true, unconfirmedWhat: "remove", vmId: null } });
    const row = await connection(goneId);
    assert.equal(row?.state, "removed", "the firewall no longer holds it, so neither do we");
    assert.equal(row?.vmId, null);
    assert.equal(row?.lastError, null);
  });

  await check("a box that does not have the channel is left alone", async () => {
    const realId = cuid();
    await db.insert(channelConnection).values({ id: realId, organizationId: ORG, vmId: ocId, type: "whatsapp", label: "real", state: "failed", lastError: "invalid_auth" });
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, ocId));
    boxStatus = { channels: { whatsapp: { configured: false, running: false, connected: false, lastError: null } }, pairings: [], pairingsError: null, whatsappLogin: null };
    try {
      await runListConnections(ORG, "admin");
      const row = await connection(realId);
      assert.equal(row?.state, "failed", "a failure the box agrees with stays a failure");
      assert.equal(row?.lastError, "invalid_auth");
    } finally {
      boxStatus = null;
      await db.update(vm).set({ status: "off" }).where(eq(vm.id, ocId));
      await db.delete(channelConnection).where(eq(channelConnection.id, realId));
    }
  });

  await check("Slack without an app token is refused before anything is written", async () => {
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "slack", botToken: "xoxb-9999999999" }), /app-level token/);
  });

  await check("cancel settles the change and tells the firewall", async () => {
    ({ changeId } = await runAssignConnection(ORG, ADMIN, { connectionId: tgId, vmId: ocId }));
    await runCancelChannelChange(ORG, ADMIN, changeId);
    assert.equal((await change(changeId)).status, "cancelled");
    const h1 = await beat(); // the propose, already queued
    const h2 = await beat();
    assert.equal(h2.command?.action, "channels.cancel");
    assert.equal(h2.command?.payload.changeId, changeId);
    // A late result for the cancelled propose is ignored.
    await beat([{ command_id: h1.command!.id, ok: true, status: "awaiting_code", message: "", data: { changeId, sentVia: "telegram:Marco" } }]);
    assert.equal((await change(changeId)).status, "cancelled");
    assert.equal((await connection(tgId))?.vmId, null, "the cancelled assignment never landed");
  });

  await check("a stale awaiting_code change expires on read and frees the organization", async () => {
    ({ changeId } = await runAssignConnection(ORG, ADMIN, { connectionId: tgId, vmId: ocId }));
    await settle(changeId, { ok: true, status: "awaiting_code", data: { sentVia: "telegram:Marco", expiresAt: new Date(Date.now() - 1000).toISOString(), attemptsLeft: 5 } });
    const v = await runListConnections(ORG, "admin");
    assert.equal(v.pending, null);
    assert.equal((await change(changeId)).status, "expired");
  });

  await check("an agent turning ready queues channels.push, keyed by connection id", async () => {
    // Put the bot back on the first agent so there is something to push.
    ({ changeId } = await runAssignConnection(ORG, ADMIN, { connectionId: tgId, vmId: ocId }));
    await settle(changeId, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, ocId));
    const token = await signJwt({ vmId: ocId }, ocKeys.privateKey);
    assert.equal((await readyPOST(req("/api/vm-agent/ready", {}, token))).status, 200);
    const h = await beat();
    assert.equal(h.command?.action, "channels.push");
    assert.equal(h.command?.payload.vmId, ocId);
    await beat([
      { command_id: h.command!.id, ok: false, status: "failed", message: "telegram: agent 503", data: { vmId: ocId, applied: [], failed: [{ connectionId: tgId, type: "telegram", error: "agent 503" }] } },
    ]);
    assert.equal((await connection(tgId))?.state, "failed");
    assert.equal(((await lastEvent("channel.failed"))?.payload as { kind: string }).kind, "push");
    // A good push puts it back.
    await queuePushAgain();
  });

  async function queuePushAgain() {
    const token = await signJwt({ vmId: ocId }, ocKeys.privateKey);
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, ocId));
    await readyPOST(req("/api/vm-agent/ready", {}, token));
    const h = await beat();
    if (h.command?.action !== "channels.push") return;
    await beat([{ command_id: h.command.id, ok: true, status: "applied", message: "", data: { vmId: ocId, applied: [tgId], failed: [] } }]);
    assert.equal((await connection(tgId))?.state, "active");
  }

  await check("removing a connection clears its assignment and its hint", async () => {
    ({ changeId } = await runRemoveConnection(ORG, ADMIN, tgId));
    assert.match((await change(changeId)).summary, /^Remove Telegram @bot from the organization/);
    await settle(changeId, { ok: true, status: "applied", data: { tofu: true } });
    const row = await connection(tgId);
    assert.equal(row?.state, "removed");
    assert.equal(row?.vmId, null);
    assert.equal(row?.secretHint, null);
    assert.equal((await runListConnections(ORG, "admin")).connections.some((c) => c.id === tgId), false);
  });

  await check("a WhatsApp link that never lands leaves the number where it was", async () => {
    const { changeId: first } = await runWhatsappLogin(ORG, ADMIN, { vmId: ocId, personal: true });
    const waId = (await change(first)).connectionId!;
    await settle(first, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    assert.equal((await connection(waId))?.vmId, ocId);
    // Moving it to the other agent: the row must not follow until the firewall says it did.
    const { changeId: move } = await runAssignConnection(ORG, ADMIN, { connectionId: waId, vmId: oc2Id });
    const c = await change(move);
    assert.equal(c.kind, "whatsapp_login");
    assert.match(c.summary, /^Move WhatsApp to /);
    assert.equal((await connection(waId))?.vmId, ocId, "still on the old agent while the change is open");
    const cmd = await settle(move, { ok: false, status: "failed", message: "the box never produced a QR" });
    assert.equal(cmd.payload.settings, undefined, "a move keeps what the number was linked as");
    assert.equal((cmd.payload.from as { vmId: string }).vmId, ocId);
    assert.equal((await connection(waId))?.vmId, ocId, "a failed move does not claim the number moved");
    // And a good one does move it.
    const { changeId: again } = await runAssignConnection(ORG, ADMIN, { connectionId: waId, vmId: oc2Id });
    await settle(again, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    assert.equal((await connection(waId))?.vmId, oc2Id);
    await runRemoveConnection(ORG, ADMIN, waId).then(({ changeId: id }) => settle(id, { ok: true, status: "applied", data: { tofu: true } }));
  });

  await check("the agent page does not offer a type the agent already answers on", async () => {
    // One Telegram on the first agent, one spare in the organization.
    const { changeId: onAgent } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A, label: "@theirs", vmId: ocId });
    const onAgentId = (await change(onAgent)).connectionId!;
    await settle(onAgent, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    const { changeId: spare } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_B, label: "@spare" });
    const spareId = (await change(spare)).connectionId!;
    await settle(spare, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    const onFirst = await runListAgentChannels(ORG, ocId, "admin");
    assert.equal(onFirst.assigned.some((c) => c.type === "telegram"), true);
    assert.equal(onFirst.available.length, 0, "the agent already answers on Telegram");
    const onSecond = await runListAgentChannels(ORG, oc2Id, "admin");
    assert.deepEqual(onSecond.available.map((c) => c.id), [spareId]);
    for (const id of [spareId, onAgentId]) {
      await runRemoveConnection(ORG, ADMIN, id).then(({ changeId: cid }) => settle(cid, { ok: true, status: "applied", data: { tofu: true } }));
    }
  });

  await check("a push result naming another organization's connection changes nothing", async () => {
    const otherOrg = await createThrowawayOrg("channels-other");
    const otherId = cuid();
    try {
      await db.insert(channelConnection).values({ id: otherId, organizationId: otherOrg, type: "telegram", state: "active", label: "@theirs" });
      await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, ocId));
      const token = await signJwt({ vmId: ocId }, ocKeys.privateKey);
      await readyPOST(req("/api/vm-agent/ready", {}, token));
      const h = await beat();
      assert.equal(h.command?.action, "channels.push");
      await beat([
        { command_id: h.command!.id, ok: false, status: "failed", message: "", data: { vmId: ocId, applied: [], failed: [{ connectionId: otherId, type: "telegram", error: "not yours" }] } },
      ]);
      const theirs = await connection(otherId);
      assert.equal(theirs?.state, "active");
      assert.equal(theirs?.lastError, null);
    } finally {
      await deleteThrowawayOrg(otherOrg);
    }
  });

  await check("the migration's legacy ids are what a pre-connections row gets", async () => {
    // A row shaped like one written before 0026, with the id the migration mints.
    const legacyId = `legacy:${ocId}:telegram`;
    await db.insert(channelConnection).values({ id: legacyId, organizationId: ORG, vmId: ocId, type: "telegram", label: "@legacy", state: "active", secretHint: "…old1" });
    const v = await runListAgentChannels(ORG, ocId, "admin");
    const row = v.assigned.find((c) => c.id === legacyId)!;
    assert.equal(row.label, "@legacy");
    assert.equal(row.assignedVm?.vmId, ocId);
    // The firewall mints the same key from its v1 store, so a replace reaches the right entry.
    const { changeId: id } = await runReplaceSecret(ORG, ADMIN, { connectionId: legacyId, botToken: TOKEN_A });
    const cmd = await settle(id, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    assert.equal(cmd.payload.connectionId, legacyId);
    assert.equal((await connection(legacyId))?.secretHint, "…uvwx");
    // That bot is on this connection now: another connection cannot take its token too (F4).
    const other = `legacy-other:${ocId}`;
    await db.insert(channelConnection).values({ id: other, organizationId: ORG, vmId: null, type: "telegram", label: "@other", state: "active", secretHint: "…zz99" });
    await assert.rejects(runReplaceSecret(ORG, ADMIN, { connectionId: other, botToken: TOKEN_A }), /connected already, on another agent/);
    await db.delete(channelConnection).where(eq(channelConnection.id, other));
  });

  await check("no token ever reaches a table", async () => {
    const like = (t: string) => `%${t}%`;
    for (const table of ["agent_channel", "agent_channel_change"]) {
      const res = await db.execute(
        sql`select count(*)::int as n from ${sql.identifier(table)} t where cast(to_jsonb(t) as text) like ${like(TOKEN_A)} or cast(to_jsonb(t) as text) like ${like(TOKEN_B)}`,
      );
      const rows = (Array.isArray(res) ? res : (res as { rows: unknown[] }).rows) as Array<{ n: number }>;
      assert.equal(rows[0].n, 0, `${table} holds a token`);
    }
  });

  await check("a connection the firewall no longer holds is orphaned, and comes back if it reappears", async () => {
    const { changeId: add } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: "777777:lostlostlostlostlostlost", label: "@lost" });
    const lostId = (await change(add)).connectionId!;
    await settle(add, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    // A beat with no inventory section says nothing, so nothing moves.
    await beat();
    assert.equal((await connection(lostId))?.state, "active");
    // An explicitly empty one says "I hold none of these".
    await beat([], { channels: [] });
    const row = await connection(lostId);
    assert.equal(row?.state, "orphaned");
    assert.equal(row?.vmId, null);
    assert.equal((await orphanEvents()).includes(lostId), true);
    // The card is still on the organization page — that is the point — but nowhere to be enabled.
    const v = await runListConnections(ORG, "admin");
    assert.equal(v.connections.some((c) => c.id === lostId && c.state === "orphaned"), true);
    assert.equal((await runListAgentChannels(ORG, ocId, "admin")).available.some((c) => c.id === lostId), false);
    // A firewall put back from a backup holds it again, on the agent the box says it is on.
    await beat([], { channels: [{ id: lostId, type: "telegram", assignedVmId: ocId }] });
    let backAgain = await connection(lostId);
    assert.equal(backAgain?.state, "active");
    assert.equal(backAgain?.vmId, ocId, "the assignment comes back with it");
    // An agent id that is not this organization's is ignored rather than written.
    await beat([], { channels: [] });
    await beat([], { channels: [{ id: lostId, type: "telegram", assignedVmId: "someone-elses-vm" }] });
    backAgain = await connection(lostId);
    assert.equal(backAgain?.state, "active");
    assert.equal(backAgain?.vmId, null);
    await beat([], { channels: [] });
    assert.equal((await connection(lostId))?.state, "orphaned");

    await check("an orphaned connection refuses everything but Remove", async () => {
      await assert.rejects(runReplaceSecret(ORG, ADMIN, { connectionId: lostId, botToken: TOKEN_B }), /firewall that kept this token no longer exists/);
      await assert.rejects(runAssignConnection(ORG, ADMIN, { connectionId: lostId, vmId: ocId }), /firewall that kept this token no longer exists/);
      await assert.rejects(runApprovePairing(ORG, ADMIN, { connectionId: lostId, code: "123456", senderId: "s1" }), /firewall that kept this token no longer exists/);
    });

    await check("removing it queues no command and records itself as applied", async () => {
      const before = await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId), columns: { id: true } });
      const { changeId: removed } = await runRemoveConnection(ORG, ADMIN, lostId);
      const c = await change(removed);
      assert.equal(c.status, "applied");
      assert.match(c.summary, /its firewall is gone/);
      const after = await db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId), columns: { id: true } });
      assert.equal(after.length, before.length, "nothing was asked of the firewall");
      const gone = await connection(lostId);
      assert.equal(gone?.state, "removed");
      assert.equal(gone?.secretHint, null);
      assert.equal((await runListConnections(ORG, "admin")).connections.some((x) => x.id === lostId), false);
    });
  });

  await check("a connection the firewall failed to apply keeps its error rather than reading orphaned", async () => {
    const { changeId: add } = await runAddConnection(ORG, ADMIN, { type: "slack", botToken: "xoxb-broken", appToken: "xapp-broken", label: "@broke" });
    const id = (await change(add)).connectionId!;
    await settle(add, { ok: false, status: "failed", message: "the box refused the token" });
    assert.equal((await connection(id))?.state, "failed");
    // The firewall holds nothing for it — of course it does not, it could not apply it — and that
    // must not be read as "the box that held this is gone".
    await beat([], { channels: [] });
    const row = await connection(id);
    assert.equal(row?.state, "failed");
    assert.equal(row?.lastError, "the box refused the token");
    await runRemoveConnection(ORG, ADMIN, id).then(({ changeId: cid }) => settle(cid, { ok: true, status: "applied", data: { tofu: true } }));
  });

  await check("tearing the firewall down orphans what it was holding", async () => {
    const { changeId: add } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A, label: "@doomed" });
    const id = (await change(add)).connectionId!;
    await settle(add, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
    assert.ok((await orphanOrgChannelConnections(ORG)) >= 1);
    assert.equal((await connection(id))?.state, "orphaned");
    // Idempotent: a second pass finds nothing left to mark.
    assert.equal(await orphanOrgChannelConnections(ORG), 0);

    await check("a last beat from the dying firewall does not put them back", async () => {
      // The teardown marks the box `deleting` before it deletes the server, and a beat the box
      // sent just before that is still in flight. Its inventory is complete and would undo the
      // sweep — with the box gone, nothing would ever correct it again.
      await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, mitmId));
      await beat([], { channels: [{ id, type: "telegram", assignedVmId: ocId }] });
      assert.equal((await connection(id))?.state, "orphaned", "a box on its way out reconciles nothing");
      await db.update(vm).set({ status: "running" }).where(eq(vm.id, mitmId));
      // The same beat from the firewall the organization actually has does put it back.
      await beat([], { channels: [{ id, type: "telegram", assignedVmId: ocId }] });
      assert.equal((await connection(id))?.state, "active");
      await beat([], { channels: [] });
      assert.equal((await connection(id))?.state, "orphaned");
    });

    await check("a local remove settles the change that connection had open", async () => {
      // A removal that never reaches a firewall used to leave the proposal `queued`, and one
      // change at a time is counted for the whole organization — so the next change was refused
      // until it expired.
      await db.insert(channelChange).values({
        id: cuid(),
        organizationId: ORG,
        vmId: null,
        connectionId: id,
        channelType: "telegram",
        kind: "assign",
        summary: "Enable Telegram @doomed on something",
        status: "queued",
      });
      await runRemoveConnection(ORG, ADMIN, id);
      const stillOpen = await db.query.channelChange.findMany({
        where: and(eq(channelChange.organizationId, ORG), inArray(channelChange.status, ["queued", "awaiting_code"])),
        columns: { id: true },
      });
      assert.deepEqual(stillOpen, [], "nothing is left blocking the organization");
      assert.equal((await connection(id))?.state, "removed");
      // And the organization can start a change again straight away.
      const { changeId: next } = await runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_B, label: "@after" });
      await settle(next, { ok: true, status: "applied", data: { tofu: true, mode: "plain" } });
      await runRemoveConnection(ORG, ADMIN, (await change(next)).connectionId!).then(({ changeId: cid }) =>
        settle(cid, { ok: true, status: "applied", data: { tofu: true } }),
      );
    });
  });

  await check("a firewall that stopped reporting refuses changes", async () => {
    await db.update(vm).set({ lastSeenAt: new Date(Date.now() - 120_000) }).where(eq(vm.id, mitmId));
    await assert.rejects(runAddConnection(ORG, ADMIN, { type: "telegram", botToken: TOKEN_A }), /hasn’t reported in/);
  });

  console.log("== teardown ==");
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  if (ORG) await deleteThrowawayOrg(ORG).catch(() => undefined);
  process.exit(1);
});
