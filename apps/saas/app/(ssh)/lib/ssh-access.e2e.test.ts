/**
 * DB-backed test for rescue shell access: the consent round trip, where the key does and does not
 * go, the Hetzner rule, expiry, and what an operator taking the key costs them. Hetzner is faked;
 * nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(ssh)/lib/ssh-access.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { and, desc, eq, like } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { adminAudit } from "@/lib/db/schema/admin";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { sshGrant } from "@/lib/db/schema/ssh";
import { agentActivity } from "@/lib/db/schema/activity";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { POST as readyPOST } from "@/app/(vm)/api/vm-agent/ready/route";
import { decryptSecret } from "@/lib/secrets-crypto";
import {
  BOX_CLOSED_REASON,
  runCloseSupportAccess,
  runConfirmSupportAccess,
  runGetSshAccess,
  runStartSupportAccess,
  splitSshSecret,
  sweepExpiredSshGrants,
} from "./ssh-access.server";
import { getSupportKey, listSupportAccess } from "./ssh-admin.server";

process.env.VM_PROXY_IP ??= "203.0.113.9";
process.env.CONTROLCLAW_HCLOUD_TOKEN ??= "fake";
process.env.SIMULATE_EMAIL = "true";
// /ready also re-applies the egress lockdown, which is a different feature with its own Hetzner
// calls. Off here so the fake provider below only ever sees this feature's three.
process.env.ENABLE_MITM_PROVISIONING = "false";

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
// Kept, not discarded: the reboot test signs a ready report as this box.
const agentKeys = generateEd25519Keypair();
const mitmId = cuid();
const agentId = cuid();
const AGENT_SERVER_ID = 991001;
const OWNER = { userId: cuid(), memberRole: "owner" };
const MEMBER = { userId: cuid(), memberRole: "member" };
const SYSADMIN = cuid();

// ---- fake Hetzner ----
// Only the three calls this feature makes. Everything else is a 404, so a stray call is loud.
const hetzner: string[] = [];
const firewalls = new Map<number, { applied: number[] }>();
let hetznerCreateFails = false;
let nextFirewallId = 5000;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  const href = String(url instanceof Request ? url.url : url);
  if (!href.startsWith("https://api.hetzner.cloud")) return realFetch(url as never, init);
  const path = new URL(href).pathname.replace("/v1", "");
  const method = init?.method ?? "GET";
  hetzner.push(`${method} ${path}`);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (path === "/firewalls" && method === "POST") {
    if (hetznerCreateFails) return json(500, { error: { code: "nope" } });
    const body = JSON.parse(String(init?.body)) as { name: string; rules: Array<{ direction: string; port: string; source_ips?: string[] }> };
    assert.equal(body.rules.length, 1, "the grant firewall carries exactly one rule");
    assert.deepEqual({ direction: body.rules[0]!.direction, port: body.rules[0]!.port }, { direction: "in", port: "22" });
    const id = ++nextFirewallId;
    firewalls.set(id, { applied: [] });
    return json(201, { firewall: { id } });
  }
  const m = /^\/firewalls\/(\d+)(\/actions\/(apply_to_resources|remove_from_resources))?$/.exec(path);
  if (m) {
    const id = Number(m[1]);
    if (m[3] === "apply_to_resources") {
      firewalls.get(id)!.applied.push(AGENT_SERVER_ID);
      return json(201, { actions: [] });
    }
    if (m[3] === "remove_from_resources") {
      firewalls.set(id, { applied: [] });
      return json(201, { actions: [] });
    }
    if (method === "DELETE") {
      firewalls.delete(id);
      return new Response(null, { status: 204 });
    }
    // A delete reads the firewall back first to check its labels (deleteOwned).
    if (method === "GET" && !m[2] && firewalls.has(id)) return json(200, { firewall: { id, labels: {} } });
  }
  return json(404, { error: { code: "not_found" } });
}) as unknown as typeof fetch;

function request(body: unknown, token: string): Request {
  return new Request("http://x/api/vm-agent/firewall", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** One heartbeat, optionally carrying results, returning the command handed out. */
async function beat(results: unknown[] = []) {
  const token = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const res = await firewallPOST(request({ proxy: "active", ...(results.length ? { results } : {}) }, token));
  assert.equal(res.status, 200, `heartbeat: ${res.status}`);
  return (await res.json()) as { command: { id: string; action: string; payload: Record<string, unknown> } | null };
}

const grantRow = (id: string) => db.query.sshGrant.findFirst({ where: eq(sshGrant.id, id) });
const eventsOf = (type: string) => db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, type)));

/** Everything the control plane wrote about this organization, as one searchable blob. */
async function everythingWritten(): Promise<string> {
  const [events, commands, grants, activity] = await Promise.all([
    db.select().from(event).where(eq(event.organizationId, ORG)),
    db.select().from(firewallCommand).where(eq(firewallCommand.organizationId, ORG)),
    db.select().from(sshGrant).where(eq(sshGrant.organizationId, ORG)),
    db.select().from(agentActivity).where(eq(agentActivity.organizationId, ORG)),
  ]);
  // The grant's sealed column is excluded on purpose: it is the ONE place a key may be, and
  // sealed at that. Everything else must be clean.
  return JSON.stringify([events, commands, grants.map(({ privateKey, ...rest }) => rest), activity]);
}

/** Drive a whole grant to `open`, the way a real firewall and box would. */
async function openGrant(vmId: string, hours = 24, note = "The agent stopped answering.") {
  const { grantId } = await runStartSupportAccess(ORG, OWNER, { vmId, hours, note });
  const proposed = await beat();
  assert.equal(proposed.command?.action, "ssh.propose");
  await beat([
    {
      command_id: proposed.command!.id,
      ok: true,
      status: "awaiting_code",
      message: "",
      data: { changeId: grantId, summary: `Let ControlClaw support open a shell for ${hours} hours`, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 },
    },
  ]);
  await runConfirmSupportAccess(ORG, OWNER, grantId, "246810");
  const confirm = await beat();
  assert.equal(confirm.command?.action, "ssh.confirm");
  assert.equal(confirm.command!.payload.code, "246810", "the code rides the encrypted part of the payload");
  const endsAt = new Date(Date.now() + hours * 3600_000).toISOString();
  await beat([
    {
      command_id: confirm.command!.id,
      ok: true,
      status: "opened",
      message: "",
      data: {
        changeId: grantId,
        summary: `Let ControlClaw support open a shell for ${hours} hours`,
        sentVia: "telegram:Marco",
        vmId: vmId === mitmId ? null : vmId,
        user: "ccsupport",
        fingerprint: "SHA256:testfingerprint",
        publicKey: "ssh-ed25519 AAAAtest x",
        privateKey: PRIVATE_KEY,
        endsAt,
        sudo: true,
      },
    },
  ]);
  return grantId;
}

const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA-not-a-real-key\n-----END OPENSSH PRIVATE KEY-----\n";

async function main() {
  ORG = await createThrowawayOrg("ssh");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    {
      id: mitmId,
      organizationId: ORG,
      name: `mitm-ssh-${mitmId.slice(0, 6)}`,
      status: "running",
      role: "mitm",
      privateIp: "10.0.0.2",
      ipv4: "203.0.113.20",
      hetznerServerId: 991000,
      vmPublicKey: mitmKeys.publicKey,
      lastSeenAt: new Date(),
      ...box,
    },
    {
      id: agentId,
      organizationId: ORG,
      name: `ssh-bot-${agentId.slice(0, 6)}`,
      status: "running",
      role: "openclaw",
      privateIp: "10.0.0.3",
      ipv4: "203.0.113.30",
      hetznerServerId: AGENT_SERVER_ID,
      vmPublicKey: agentKeys.publicKey,
      ...box,
    },
  ]);
  await db.insert(user).values([
    { id: OWNER.userId, name: "Owner", email: `owner-${OWNER.userId}@test.local`, emailVerified: true },
    { id: MEMBER.userId, name: "Member", email: `member-${MEMBER.userId}@test.local`, emailVerified: true },
    { id: SYSADMIN, name: "Sysadmin", email: `sys-${SYSADMIN}@test.local`, emailVerified: true, role: "owner" },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER.userId, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER.userId, role: "member", createdAt: new Date() },
  ]);

  console.log("shell access (control plane)");

  await check("a member cannot let support in, and an owner can", async () => {
    await assert.rejects(() => runStartSupportAccess(ORG, MEMBER, { vmId: agentId, hours: 24, note: "x" }), /permission/i);
    const view = await runGetSshAccess(ORG, MEMBER, agentId);
    assert.equal(view.canManage, false, "a member still reads the record");
    assert.equal(view.supported, true);
    assert.equal(view.boxKind, "agent");
  });

  await check("a window longer than three days is refused", async () => {
    await assert.rejects(() => runStartSupportAccess(ORG, OWNER, { vmId: agentId, hours: 96, note: "x" }), /between 1 and 72/);
  });

  await check("without an approved sender the firewall refuses, and nothing is opened", async () => {
    const { grantId } = await runStartSupportAccess(ORG, OWNER, { vmId: agentId, hours: 24, note: "no channel yet" });
    const proposed = await beat();
    assert.equal(proposed.command?.action, "ssh.propose");
    assert.equal(proposed.command!.payload.seconds, 24 * 3600);
    assert.deepEqual(proposed.command!.payload.agent, {
      vmId: agentId,
      name: (await db.query.vm.findFirst({ where: eq(vm.id, agentId) }))!.name,
      hostname: `${(await db.query.vm.findFirst({ where: eq(vm.id, agentId) }))!.name}.vm.controlclaw.com`,
    });
    // The refusal a firewall with no code route sends back (rust/bins/mitm-agent/src/core/ssh.rs).
    await beat([
      {
        command_id: proposed.command!.id,
        ok: false,
        status: "failed",
        // T-83's wording: the old one was a dead end on a box where the agent approved people itself.
        message: "Nobody is set to get confirmation codes. 2 people the agent approved can be added on the Firewall page. Letting support in has no first-use shortcut.",
        data: { changeId: grantId },
      },
    ]);
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "failed");
    assert.match(row.error!, /Nobody is set to get confirmation codes/);
    assert.equal(row.privateKey, null);
    assert.equal(firewalls.size, 0, "no port was opened at the provider");
    const failed = await eventsOf("ssh.failed");
    assert.equal(failed.length, 1);
  });

  await check("a wrong code counts down without opening anything", async () => {
    const { grantId } = await runStartSupportAccess(ORG, OWNER, { vmId: agentId, hours: 24, note: "typo run" });
    const proposed = await beat();
    await beat([
      { command_id: proposed.command!.id, ok: true, status: "awaiting_code", message: "", data: { changeId: grantId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } },
    ]);
    await runConfirmSupportAccess(ORG, OWNER, grantId, "000000");
    const confirm = await beat();
    await beat([{ command_id: confirm.command!.id, ok: false, status: "invalid_code", message: "Wrong code.", data: { changeId: grantId, attemptsLeft: 4 } }]);
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "awaiting_code");
    assert.equal(row.attemptsLeft, 4);
    assert.equal(firewalls.size, 0);
    await runCloseSupportAccess(ORG, OWNER, grantId);
    await beat(); // drain the cancel
    assert.equal((await grantRow(grantId))!.status, "cancelled");
  });

  await check("the right code opens it: the key is sealed, the port is opened, the page can say so", async () => {
    const grantId = await openGrant(agentId);
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "open");
    assert.equal(row.fingerprint, "SHA256:testfingerprint");
    assert.equal(row.sshUser, "ccsupport", "the support account, never the one the agent runs as");
    assert.equal(row.host, "203.0.113.30", "the box's own address, not the proxied hostname");
    assert.equal(row.sudo, true, "a grant is full root for the length of the window (T-70)");
    assert.ok(row.endsAt && row.endsAt.getTime() > Date.now());
    assert.ok(row.privateKey, "the control plane holds the key");
    assert.notEqual(row.privateKey, PRIVATE_KEY, "and holds it sealed, not in the clear");
    assert.equal(decryptSecret(JSON.parse(row.privateKey!)), PRIVATE_KEY);
    assert.equal(firewalls.size, 1, "one port-22 firewall exists");
    assert.deepEqual([...firewalls.values()][0]!.applied, [AGENT_SERVER_ID], "and it is applied to that box");
    assert.ok(hetzner.includes("POST /firewalls") && hetzner.includes("POST /firewalls/5001/actions/apply_to_resources"));

    const view = await runGetSshAccess(ORG, MEMBER, agentId);
    assert.equal(view.active?.status, "open");
    assert.equal(view.active?.fingerprint, "SHA256:testfingerprint");
    assert.equal(view.active?.readCount, 0);
    assert.ok(!JSON.stringify(view).includes("PRIVATE KEY"), "no view ever carries the key");
  });

  await check("the key reached no event, no log table and no command row", async () => {
    const written = await everythingWritten();
    assert.ok(!written.includes("PRIVATE KEY"), "the key is nowhere but the grant's sealed column");
    assert.ok(!written.includes("b3BlbnNzaC1rZXktdjEAAAAA"), "not even the body of it");
    // The command row that carried it is settled and its result kept everything else.
    const settled = (await db.query.firewallCommand.findFirst({
      where: and(eq(firewallCommand.organizationId, ORG), eq(firewallCommand.action, "ssh.confirm")),
      orderBy: [desc(firewallCommand.createdAt)],
    }))!;
    assert.equal(settled.status, "done");
    const data = (settled.result!.data ?? {}) as Record<string, unknown>;
    assert.equal(data.privateKey, undefined, "stripped before the result was written");
    assert.equal(data.fingerprint, "SHA256:testfingerprint", "the rest of the result survived");
    assert.equal(settled.payloadCiphertext, null, "the code was wiped at hand-out");
  });

  await check("`splitSshSecret` takes the key out of any result, leaving the rest alone", () => {
    const { result, privateKey } = splitSshSecret({ command_id: "c", ok: true, status: "opened", data: { privateKey: "k", fingerprint: "f" } });
    assert.equal(privateKey, "k");
    assert.deepEqual(result.data, { fingerprint: "f" });
    assert.equal(splitSshSecret({ command_id: "c", ok: true, status: "done" }).privateKey, null);
    return Promise.resolve();
  });

  await check("the operator page lists it, and only a system owner sees a key button", async () => {
    const asOwner = await listSupportAccess("owner", {});
    const mine = asOwner.rows.find((r) => r.organizationId === ORG && r.status === "open")!;
    assert.ok(mine, "the open grant is listed");
    assert.equal(mine.hasKey, true);
    assert.equal(mine.boxKind, "agent");
    assert.equal(mine.grantedBy, `owner-${OWNER.userId}@test.local`);
    assert.equal(asOwner.canReadKey, true);
    assert.ok(!JSON.stringify(asOwner).includes("PRIVATE KEY"));
    assert.equal((await listSupportAccess("admin", {})).canReadKey, false);
  });

  await check("a system admin asking for the key is refused, and the attempt is logged", async () => {
    const grant = (await db.query.sshGrant.findFirst({ where: and(eq(sshGrant.organizationId, ORG), eq(sshGrant.status, "open")) }))!;
    await assert.rejects(() => getSupportKey({ userId: SYSADMIN, email: "sys@x", role: "admin" }, { grantId: grant.id }), /system owner/);
    const denied = await db.select().from(adminAudit).where(eq(adminAudit.action, "ssh.key_read.denied"));
    assert.ok(denied.length >= 1);
  });

  await check("'Get the key' hands it over once, writes an audit row and tells the organization", async () => {
    const grant = (await db.query.sshGrant.findFirst({ where: and(eq(sshGrant.organizationId, ORG), eq(sshGrant.status, "open")) }))!;
    const key = await getSupportKey({ userId: SYSADMIN, email: "sys@x", role: "owner" }, { grantId: grant.id });
    assert.equal(key.privateKey, PRIVATE_KEY);
    assert.equal(key.command, `ssh -i ./cc-rescue-${grant.id.slice(0, 8)} ccsupport@203.0.113.30`);
    assert.equal(key.sudo, true);

    const audit = (await db.select().from(adminAudit).where(and(eq(adminAudit.action, "ssh.key_read"), eq(adminAudit.organizationId, ORG))))[0]!;
    assert.equal(audit.result, "ok");
    assert.equal(audit.actorUserId, SYSADMIN);
    assert.ok(!JSON.stringify(audit).includes("PRIVATE KEY"), "the audit row keeps the fingerprint, not the key");
    assert.equal((audit.after as Record<string, unknown>).fingerprint, "SHA256:testfingerprint");

    // The customer's own feed, not only ours (`ssh.accessed` is deliberately not an `admin.*`
    // event, which customers never see).
    const accessed = await eventsOf("ssh.accessed");
    assert.equal(accessed.length, 1);

    const after = (await grantRow(grant.id))!;
    assert.equal(after.readCount, 1);
    assert.ok(after.lastReadAt);
    assert.equal(after.lastReadByUserId, SYSADMIN);
    const view = await runGetSshAccess(ORG, MEMBER, agentId);
    assert.equal(view.active?.readCount, 1, "the customer is shown that we looked");
  });

  await check("a login on the box shows up on the Activity page, key fingerprint and all", async () => {
    const token = await signJwt({ vmId: agentId }, agentKeys.privateKey);
    const res = await activityPOST(
      new Request("http://x/api/vm-agent/activity", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          records: [{ source: "ssh_login", login_id: "login-1", ts: Date.now() / 1000, user: "controlclaw", fingerprint: "SHA256:testfingerprint", from_ip: "198.51.100.7" }],
        }),
      }),
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).accepted, 1);
    const logins = await eventsOf("ssh.login");
    assert.equal(logins.length, 1);
    assert.equal((logins[0]!.payload as Record<string, unknown>).fingerprint, "SHA256:testfingerprint");
    assert.equal((logins[0]!.payload as Record<string, unknown>).fromIp, "198.51.100.7");
    // At-least-once shipping must not report the same session twice.
    const again = await activityPOST(
      new Request("http://x/api/vm-agent/activity", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ records: [{ source: "ssh_login", login_id: "login-1", ts: Date.now() / 1000, user: "controlclaw", fingerprint: "SHA256:testfingerprint", from_ip: "198.51.100.7" }] }),
      }),
    );
    assert.equal((await again.json()).accepted, 0);
    assert.equal((await eventsOf("ssh.login")).length, 1);
  });

  await check("when the window ends the key is deleted and the port is shut, with no `close` needed", async () => {
    const grant = (await db.query.sshGrant.findFirst({ where: and(eq(sshGrant.organizationId, ORG), eq(sshGrant.status, "open")) }))!;
    // Wind the deadline back, as if three days had passed. Nothing else changes.
    await db.update(sshGrant).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(sshGrant.id, grant.id));
    const swept = await sweepExpiredSshGrants();
    assert.ok(swept.closed >= 1);
    const after = (await grantRow(grant.id))!;
    assert.equal(after.status, "expired");
    assert.equal(after.privateKey, null, "the control plane no longer holds a key");
    assert.ok(after.privateKeyDeletedAt);
    assert.equal(after.hetznerFirewallId, null);
    assert.equal(firewalls.size, 0, "the port-22 firewall is gone from the provider");
    assert.equal((await eventsOf("ssh.expired")).length, 1);
    await assert.rejects(() => getSupportKey({ userId: SYSADMIN, email: "sys@x", role: "owner" }, { grantId: grant.id }), /expired/);
  });

  await check("a grant past its deadline is settled on read too, not only by the sweep", async () => {
    const grantId = await openGrant(agentId, 24, "second run");
    await db.update(sshGrant).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(sshGrant.id, grantId));
    const view = await runGetSshAccess(ORG, OWNER, agentId);
    assert.equal(view.active, null, "nothing is shown as open");
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "expired");
    assert.equal(row.privateKey, null, "and the key is gone even though no cron ran");
    assert.equal(firewalls.size, 0);
  });

  await check("'Close now' shuts the port and forgets the key before the box is even told", async () => {
    const grantId = await openGrant(agentId, 24, "closing early");
    assert.equal(firewalls.size, 1);
    await runCloseSupportAccess(ORG, OWNER, grantId);
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "closed");
    assert.equal(row.privateKey, null);
    assert.equal(firewalls.size, 0);
    const queued = await beat();
    assert.equal(queued.command?.action, "ssh.close", "the box is asked to take the key out as well");
    await beat([{ command_id: queued.command!.id, ok: true, status: "closed", message: "", data: { changeId: grantId, closed: true } }]);
  });

  await check("a grant on the firewall box names no agent and is root there too", async () => {
    const { grantId } = await runStartSupportAccess(ORG, OWNER, { vmId: mitmId, hours: 24, note: "the proxy is wedged" });
    const proposed = await beat();
    assert.equal(proposed.command?.action, "ssh.propose");
    assert.equal(proposed.command!.payload.agent, undefined, "the firewall opens itself; there is nothing to point at");
    await beat([{ command_id: proposed.command!.id, ok: true, status: "awaiting_code", message: "", data: { changeId: grantId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } }]);
    await runConfirmSupportAccess(ORG, OWNER, grantId, "246810");
    const confirm = await beat();
    assert.equal(confirm.command!.payload.vmId, undefined, "and the confirm is scoped to the firewall's own pending code");
    await beat([
      {
        command_id: confirm.command!.id,
        ok: true,
        status: "opened",
        message: "",
        data: { changeId: grantId, sentVia: "telegram:Marco", vmId: null, user: "ccsupport", fingerprint: "SHA256:fw", privateKey: PRIVATE_KEY, endsAt: new Date(Date.now() + 86_400_000).toISOString(), sudo: true },
      },
    ]);
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "open");
    assert.equal(row.sudo, true, "the firewall used to be the one box a grant was not root on; since T-70 it is");
    assert.equal(row.host, "203.0.113.20");
    const view = await runGetSshAccess(ORG, OWNER, mitmId);
    assert.equal(view.boxKind, "firewall");
    await runCloseSupportAccess(ORG, OWNER, grantId);
    await beat();
  });

  await check("a provider that refuses the port leaves nothing open and says so", async () => {
    hetznerCreateFails = true;
    const { grantId } = await runStartSupportAccess(ORG, OWNER, { vmId: agentId, hours: 24, note: "provider down" });
    const proposed = await beat();
    await beat([{ command_id: proposed.command!.id, ok: true, status: "awaiting_code", message: "", data: { changeId: grantId, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } }]);
    await runConfirmSupportAccess(ORG, OWNER, grantId, "246810");
    const confirm = await beat();
    // The undo is queued while this very beat is being handled, so it is handed out ON this beat.
    const undo = await beat([
      {
        command_id: confirm.command!.id,
        ok: true,
        status: "opened",
        message: "",
        data: { changeId: grantId, vmId: agentId, user: "ccsupport", fingerprint: "SHA256:x", privateKey: PRIVATE_KEY, endsAt: new Date(Date.now() + 3600_000).toISOString(), sudo: true },
      },
    ]);
    hetznerCreateFails = false;
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "failed");
    assert.match(row.error!, /provider/i);
    assert.equal(row.privateKey, null, "a session nobody can reach keeps no key");
    assert.equal(undo.command?.action, "ssh.close", "the box is told to take its key out again");
    await beat([{ command_id: undo.command!.id, ok: true, status: "closed", message: "", data: { changeId: grantId } }]);
  });

  await check("two grants on the same box at once are refused", async () => {
    const grantId = await openGrant(agentId, 24, "one at a time");
    await assert.rejects(() => runStartSupportAccess(ORG, OWNER, { vmId: agentId, hours: 24, note: "again" }), /already has shell access/);
    await runCloseSupportAccess(ORG, OWNER, grantId);
    await beat();
  });

  // ---- a reboot ends the session, and the console has to say so (T-63) ----
  //
  // `cc-ssh-close-at-boot` takes the key out and shuts port 22 on every boot, because a window
  // the customer agreed to must not be extended across a restart. The box's ready report is what
  // tells the control plane, and before it did the grant sat "open" in the console — with a
  // "Get the key" button — until its window ran out.

  /** A ready report as this box would send it. `at` is stamped by the agent, so tests stamp it too. */
  async function ready(body: unknown) {
    const token = await signJwt({ vmId: agentId }, agentKeys.privateKey);
    const res = await readyPOST(
      new Request("http://x/api/vm-agent/ready", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    assert.equal(res.status, 200, `ready: ${res.status}`);
  }

  await check("a rebooted box closes its grant, shuts the port and says why", async () => {
    const closedBefore = (await eventsOf("ssh.closed")).length;
    const grantId = await openGrant(agentId, 24, "about to be rebooted");
    const opened = (await grantRow(grantId))!.hetznerFirewallId!;
    assert.ok(firewalls.has(opened), "the port-22 rule is at the provider to begin with");
    await ready({ ssh: { open: false, user: "controlclaw", grantId: null, fingerprint: null, endsAt: null, at: new Date().toISOString() } });
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "closed");
    assert.equal(row.error, BOX_CLOSED_REASON, "and the reason is kept with the grant");
    assert.equal(row.privateKey, null, "the control plane no longer holds a key that opens nothing");
    assert.equal(row.hetznerFirewallId, null);
    assert.equal(firewalls.has(opened), false, "the port-22 rule is gone from the provider");
    const view = await runGetSshAccess(ORG, OWNER, agentId);
    assert.equal(view.active, null, "nothing is offered as open any more");
    assert.equal(view.recent[0]!.error, BOX_CLOSED_REASON, "and the page shows why");
    assert.equal((await eventsOf("ssh.closed")).length, closedBefore + 1, "the organization is told, once");
    await assert.rejects(() => getSupportKey({ userId: SYSADMIN, email: "sys@x", role: "owner" }, { grantId }), /closed|expired|no key/i);
  });

  await check("a box that still holds the session keeps it, and a box too old to say changes nothing", async () => {
    const grantId = await openGrant(agentId, 24, "an ordinary agent restart");
    const endsAt = (await grantRow(grantId))!.endsAt!.toISOString();
    // The agent process restarted; the box did not reboot, so the key and the timer are still there.
    await ready({ ssh: { open: true, user: "controlclaw", grantId, fingerprint: "SHA256:testfingerprint", endsAt, at: new Date().toISOString() } });
    assert.equal((await grantRow(grantId))!.status, "open", "an agent restart is not a reboot");
    // A box built before this reports no `ssh` key at all. Silence is not evidence.
    await ready({ software: { openclaw: "2026.9.5" } });
    assert.equal((await grantRow(grantId))!.status, "open");
    await runCloseSupportAccess(ORG, OWNER, grantId);
    await beat();
  });

  await check("a reading taken before the grant existed cannot close it", async () => {
    // The box's HTTP server answers while its bootstrap is still running, so the firewall can open
    // a grant on it after the reading was taken and before the report lands. Closing that one
    // would delete the only copy of a key nobody can get back.
    const takenAt = new Date(Date.now() - 60_000).toISOString();
    const grantId = await openGrant(agentId, 24, "opened while a report was in flight");
    await ready({ ssh: { open: false, user: "controlclaw", grantId: null, fingerprint: null, endsAt: null, at: takenAt } });
    const row = (await grantRow(grantId))!;
    assert.equal(row.status, "open", "a reading older than the grant says nothing about it");
    assert.ok(row.privateKey, "and the key is still there");
    await runCloseSupportAccess(ORG, OWNER, grantId);
    await beat();
  });

  await check("a grant still waiting for its code is not closed by a box that has nothing open", async () => {
    const { grantId } = await runStartSupportAccess(ORG, OWNER, { vmId: agentId, hours: 24, note: "not opened yet" });
    await beat();
    await ready({ ssh: { open: false, user: "controlclaw", grantId: null, fingerprint: null, endsAt: null, at: new Date().toISOString() } });
    assert.equal((await grantRow(grantId))!.status, "queued", "the box does not know about it yet");
    await runCloseSupportAccess(ORG, OWNER, grantId);
    await beat();
  });

  await check("a box with no server, and an unsecured box, are both refused with a reason", async () => {
    const devId = cuid();
    await db.insert(vm).values({
      id: devId,
      organizationId: ORG,
      name: `dev-${devId.slice(0, 6)}`,
      status: "running",
      role: "openclaw",
      provider: "hetzner",
      secured: false,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      hetznerServerId: 991002,
    });
    const view = await runGetSshAccess(ORG, OWNER, devId);
    assert.equal(view.supported, false);
    assert.match(view.unsupportedReason!, /unsecured development box/);
    await assert.rejects(() => runStartSupportAccess(ORG, OWNER, { vmId: devId, hours: 24, note: "x" }), /unsecured development box/);
  });

  await db.delete(adminAudit).where(eq(adminAudit.organizationId, ORG));
  await db.delete(adminAudit).where(like(adminAudit.action, "ssh.key_read%"));
  await deleteThrowawayOrg(ORG);
  console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
  process.exit(fails ? 1 : 0);
}

void main();
