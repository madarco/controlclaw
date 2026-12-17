/**
 * DB-backed test for the firewall control channel: the box heartbeat route and the console RPC
 * logic behind the Firewall page.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mitm)/lib/firewall.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm, firewallCommand } from "@/lib/db/schema/vm";
import { event } from "@/lib/db/schema/events";
import { and, desc, eq } from "drizzle-orm";
import { generateEd25519Keypair, signJwt, generateBootstrapToken } from "@/app/(vm)/lib/crypto";
import { POST as firewallPOST } from "@/app/(vm)/api/vm-agent/firewall/route";
import { POST as provisionPOST } from "@/app/(vm)/api/vm-agent/provision/route";
import { runFirewallCommand, runGetFirewall, runRecoverFirewallBox } from "./firewall.rpc";
import { FIREWALL_COMMAND_STALE_MS, FIREWALL_REACHABLE_MS } from "./firewall.schema";
import { handoutNextCommand, queueFirewallCommand } from "./firewall-commands.server";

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
const USER = "test-user-fw";
const ADMIN = { userId: USER, memberRole: "admin" };

function req(body: unknown, token?: string): Request {
  return new Request("http://x/api/vm-agent/firewall", {
    method: "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const beat = (proxy = "active", result?: unknown) => ({ proxy, uptime_s: 12, ...(result ? { results: [result] } : {}) });

async function row() {
  return (await db.query.vm.findFirst({ where: eq(vm.id, mitmId) }))!;
}

async function command(id: string) {
  return (await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, id) }))!;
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

async function main() {
  ORG = await createThrowawayOrg("firewall");
  console.log(`== setup: mitm + secured openclaw rows under ${ORG} ==`);
  await db.insert(vm).values([
    {
      id: mitmId,
      organizationId: ORG,
      name: `mitm-fw-${mitmId.slice(0, 6)}`,
      provider: "hetzner",
      status: "running",
      role: "mitm",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      privateIp: "10.0.0.2",
      hetznerServerId: 424242,
      vmPublicKey: mitmKeys.publicKey,
    },
    {
      id: ocId,
      organizationId: ORG,
      name: `fw-bot-${ocId.slice(0, 6)}`,
      provider: "hetzner",
      status: "running",
      role: "openclaw",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: ocKeys.publicKey,
    },
  ]);
  const mitmToken = () => signJwt({ vmId: mitmId }, mitmKeys.privateKey);
  const ocToken = await signJwt({ vmId: ocId }, ocKeys.privateKey);

  await check("401 without a token", async () => {
    assert.equal((await firewallPOST(req(beat()))).status, 401);
  });

  await check("403 for an OpenClaw box", async () => {
    assert.equal((await firewallPOST(req(beat(), ocToken))).status, 403);
  });

  await check("400 on a malformed heartbeat", async () => {
    assert.equal((await firewallPOST(req({ proxy: "on" }, await mitmToken()))).status, 400);
  });

  const running = async () => ({ status: "running" });
  // Each probe read gets a later `now` so the per-box cache (30s TTL) never serves a stale answer.
  let clock = Date.now();
  const later = () => new Date((clock += 60_000));

  await check("before any heartbeat the page reads active but not reachable, controls off", async () => {
    const v = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
    assert.equal(v.box?.server?.status, "running");
    assert.equal(v.state, "active");
    assert.equal(v.reachable, false);
    assert.equal(v.box?.lastSeenAt, null);
    assert.equal(v.securedAgents, 1);
    assert.equal(v.canManage, true);
    await assert.rejects(runFirewallCommand(ORG, "restart", ADMIN), /hasn’t reported in/);
  });

  await check("a heartbeat records lastSeenAt + serviceStatus and returns no command", async () => {
    const res = await firewallPOST(req(beat("inactive"), await mitmToken()));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { command: null });
    const r = await row();
    assert.ok(r.lastSeenAt && Date.now() - r.lastSeenAt.getTime() < 5000);
    assert.equal(r.serviceStatus, "inactive");
    const v = await runGetFirewall(ORG, "admin");
    assert.equal(v.reachable, true);
    assert.equal(v.box?.serviceStatus, "inactive");
  });

  await check("a member without the permission cannot queue a command", async () => {
    await assert.rejects(runFirewallCommand(ORG, "start", { userId: USER, memberRole: "viewer" }), /Insufficient/);
  });

  let commandId = "";
  await check("queueing a command inserts a queued row and emits firewall.command", async () => {
    ({ commandId } = await runFirewallCommand(ORG, "start", ADMIN));
    const c = await command(commandId);
    assert.equal(c.action, "start");
    assert.equal(c.status, "queued");
    assert.equal(c.requestedByUserId, USER);
    assert.equal(c.sentAt, null);
    const ev = await lastEvent("firewall.command");
    assert.equal(ev?.actorUserId, USER);
    assert.equal((ev?.payload as { action: string }).action, "start");
    const v = await runGetFirewall(ORG, "admin");
    assert.equal(v.pendingCommand?.id, commandId);
    assert.equal(v.pendingCommand?.stale, false);
  });

  await check("a second service command while one is open is refused", async () => {
    await assert.rejects(runFirewallCommand(ORG, "restart", ADMIN), /already in progress/);
  });

  await check("the next heartbeat hands the command out exactly once", async () => {
    const first = await (await firewallPOST(req(beat("inactive"), await mitmToken()))).json();
    assert.deepEqual(first, { command: { id: commandId, action: "start", payload: {} } });
    const c = await command(commandId);
    assert.equal(c.status, "sent");
    assert.ok(c.sentAt);
    const second = await (await firewallPOST(req(beat("inactive"), await mitmToken()))).json();
    assert.deepEqual(second, { command: null });
  });

  await check("a result for an unknown command id is ignored", async () => {
    await firewallPOST(
      req(beat("inactive", { command_id: "nope", ok: true, status: "active", message: "" }), await mitmToken()),
    );
    assert.equal((await command(commandId)).status, "sent");
  });

  await check("the matching result settles the command and emits firewall.result", async () => {
    const res = await firewallPOST(
      req(beat("active", { command_id: commandId, ok: true, status: "active", message: "" }), await mitmToken()),
    );
    assert.equal(res.status, 200);
    const c = await command(commandId);
    assert.equal(c.status, "done");
    assert.equal(c.result?.ok, true);
    assert.equal((await row()).serviceStatus, "active");
    const ev = await lastEvent("firewall.result");
    const p = ev?.payload as { action: string; ok: boolean; commandId: string };
    assert.equal(p.commandId, commandId);
    assert.equal(p.action, "start");
    assert.equal(p.ok, true);
    assert.equal(ev?.actorUserId, USER);
    assert.equal((await runGetFirewall(ORG, "admin")).pendingCommand, null);
  });

  await check("a failed result is recorded as such", async () => {
    const { commandId: id } = await runFirewallCommand(ORG, "restart", ADMIN);
    await firewallPOST(req(beat("active"), await mitmToken())); // hand out
    await firewallPOST(
      req(beat("failed", { command_id: id, ok: false, status: "failed", message: "sudo: no" }), await mitmToken()),
    );
    const ev = await lastEvent("firewall.result");
    const p = ev?.payload as { ok: boolean; message: string };
    assert.equal(p.ok, false);
    assert.equal(p.message, "sudo: no");
    assert.equal((await command(id)).status, "failed");
    assert.equal((await row()).serviceStatus, "failed");
  });

  await check("a stale command reads as stale, is expired at the next beat, and can be replaced", async () => {
    const { commandId: id } = await runFirewallCommand(ORG, "stop", ADMIN);
    const old = new Date(Date.now() - FIREWALL_COMMAND_STALE_MS - 1000);
    await db.update(firewallCommand).set({ createdAt: old }).where(eq(firewallCommand.id, id));
    const v = await runGetFirewall(ORG, "admin");
    assert.equal(v.pendingCommand, null, "stale rows are expired on read");
    assert.equal((await command(id)).status, "expired");
    const handout = await (await firewallPOST(req(beat("active"), await mitmToken()))).json();
    assert.deepEqual(handout, { command: null });
    const { commandId: fresh } = await runFirewallCommand(ORG, "restart", ADMIN);
    assert.notEqual(fresh, id);
    assert.equal((await runGetFirewall(ORG, "admin")).pendingCommand?.id, fresh);
    await db.update(firewallCommand).set({ status: "done" }).where(eq(firewallCommand.id, fresh));
  });

  await check("a command secret is handed out decrypted once and wiped from the row", async () => {
    const { id } = await queueFirewallCommand({
      organizationId: ORG,
      mitmVmId: mitmId,
      action: "channels.propose",
      payload: { changeId: "c1", vmId: ocId },
      secret: { secret: { botToken: "123:abc" } },
    });
    const stored = await command(id);
    assert.equal(stored.payloadCiphertext !== null, true);
    assert.ok(!stored.payloadCiphertext!.includes("123:abc"));
    assert.deepEqual(stored.payload, { changeId: "c1", vmId: ocId });
    const handout = await handoutNextCommand(mitmId, new Date());
    assert.deepEqual(handout, { id, action: "channels.propose", payload: { changeId: "c1", vmId: ocId, secret: { botToken: "123:abc" } } });
    assert.equal((await command(id)).payloadCiphertext, null);
    assert.equal(await handoutNextCommand(mitmId, new Date()), null);
    await db.update(firewallCommand).set({ status: "done" }).where(eq(firewallCommand.id, id));
  });

  await check("channel commands do not block service commands", async () => {
    const { id } = await queueFirewallCommand({ organizationId: ORG, mitmVmId: mitmId, action: "channels.push", payload: { vmId: ocId } });
    const { commandId: svc } = await runFirewallCommand(ORG, "restart", ADMIN);
    const first = await (await firewallPOST(req(beat("active"), await mitmToken()))).json();
    assert.equal((first as { command: { id: string } }).command.id, id, "oldest first");
    const second = await (await firewallPOST(req(beat("active"), await mitmToken()))).json();
    assert.equal((second as { command: { id: string } }).command.id, svc);
    await firewallPOST(
      req(
        {
          proxy: "active",
          results: [
            { command_id: id, ok: true, status: "applied", message: "", data: { vmId: ocId, applied: [], failed: [] } },
            { command_id: svc, ok: true, status: "active", message: "" },
          ],
        },
        await mitmToken(),
      ),
    );
    assert.equal((await command(id)).status, "done");
    assert.equal((await command(svc)).status, "done");
  });

  await check("no heartbeat for a while makes the box unreachable again", async () => {
    const past = new Date(Date.now() - FIREWALL_REACHABLE_MS - 1000);
    await db.update(vm).set({ lastSeenAt: past }).where(eq(vm.id, mitmId));
    const v = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
    assert.equal(v.reachable, false);
    await assert.rejects(runFirewallCommand(ORG, "start", ADMIN), /hasn’t reported in/);
  });

  await check("while not reporting, Hetzner is asked about the server (cached) and the answer is shown", async () => {
    let calls = 0;
    const probe = async () => {
      calls++;
      return { status: "off" };
    };
    const at = later();
    const v1 = await runGetFirewall(ORG, "admin", { probe, now: at });
    assert.equal(v1.reachable, false);
    assert.equal(v1.box?.server?.status, "off");
    const v2 = await runGetFirewall(ORG, "admin", { probe, now: new Date(at.getTime() + 5000) });
    assert.equal(v2.box?.server?.status, "off");
    assert.equal(calls, 1, "second read within the TTL is served from the cache");
    // A reporting box is never probed.
    await firewallPOST(req(beat("active"), await mitmToken()));
    const v3 = await runGetFirewall(ORG, "admin", { probe });
    assert.equal(v3.reachable, true);
    assert.equal(v3.box?.server, null);
  });

  await check("a probe failure reads as unknown, never throws", async () => {
    const past = new Date(Date.now() - FIREWALL_REACHABLE_MS - 1000);
    await db.update(vm).set({ lastSeenAt: past }).where(eq(vm.id, mitmId));
    const v = await runGetFirewall(ORG, "admin", {
      now: later(),
      probe: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(v.box?.server?.status, "unknown");
  });

  await check("the view says what Restart would do to the server", async () => {
    const past = new Date(Date.now() - FIREWALL_REACHABLE_MS - 1000);
    await db.update(vm).set({ lastSeenAt: past }).where(eq(vm.id, mitmId));
    const off = await runGetFirewall(ORG, "admin", { probe: async () => ({ status: "off" }), now: later() });
    assert.equal(off.box?.recovery, "power_on");
    const up = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
    assert.equal(up.box?.recovery, "reboot");
    const gone = await runGetFirewall(ORG, "admin", { probe: async () => "missing" as const, now: later() });
    assert.equal(gone.box?.recovery, "rebuild");
    const busy = await runGetFirewall(ORG, "admin", { probe: async () => ({ status: "starting" }), now: later() });
    assert.equal(busy.box?.recovery, null);
  });

  await check("recover is refused for members, reporting boxes, and busy servers", async () => {
    const calls: string[] = [];
    const deps = {
      probe: async () => ({ status: "off" }),
      powerOn: async () => {
        calls.push("powerOn");
      },
    };
    await assert.rejects(runRecoverFirewallBox(ORG, { userId: USER, memberRole: "viewer" }, deps), /Insufficient/);
    await firewallPOST(req(beat("active"), await mitmToken()));
    await assert.rejects(runRecoverFirewallBox(ORG, ADMIN, deps), /is reporting/);
    const past = new Date(Date.now() - FIREWALL_REACHABLE_MS - 1000);
    await db.update(vm).set({ lastSeenAt: past }).where(eq(vm.id, mitmId));
    await assert.rejects(
      runRecoverFirewallBox(ORG, ADMIN, { ...deps, probe: async () => ({ status: "stopping" }) }),
      /busy with the server/,
    );
    assert.deepEqual(calls, []);
  });

  await check("recover powers on an off server, reboots a quiet one, rebuilds a missing one", async () => {
    const calls: string[] = [];
    const base = {
      powerOn: async (id: number) => {
        calls.push(`powerOn:${id}`);
      },
      reboot: async (id: number) => {
        calls.push(`reboot:${id}`);
      },
      rebuild: async () => {
        calls.push("rebuild");
      },
    };
    // Recorded as stopped unexpectedly (docs/features/stop-reasons.md): Power on runs it again.
    await db.update(vm).set({ status: "off", stopReason: { kind: "unexpected", layer: "server", at: new Date().toISOString(), how: "inside" } }).where(eq(vm.id, mitmId));
    const r1 = await runRecoverFirewallBox(ORG, ADMIN, { ...base, probe: async () => ({ status: "off" }) });
    assert.equal(r1.action, "power_on");
    const on = await db.query.vm.findFirst({ where: eq(vm.id, mitmId), columns: { status: true, stopReason: true } });
    assert.deepEqual([on?.status, on?.stopReason], ["running", null]);
    const r2 = await runRecoverFirewallBox(ORG, ADMIN, { ...base, probe: async () => ({ status: "running" }) });
    assert.equal(r2.action, "reboot");
    const r3 = await runRecoverFirewallBox(ORG, ADMIN, { ...base, probe: async () => "missing" as const });
    assert.equal(r3.action, "rebuild");
    assert.deepEqual(calls, ["powerOn:424242", "reboot:424242", "rebuild"]);
    const ev = await lastEvent("firewall.server");
    assert.equal((ev?.payload as { action: string }).action, "rebuild");
    assert.equal(ev?.actorUserId, USER);
  });

  await check("a failing recovery surfaces a plain error", async () => {
    await assert.rejects(
      runRecoverFirewallBox(ORG, ADMIN, {
        probe: async () => ({ status: "off" }),
        powerOn: async () => {
          throw new Error("hetzner down");
        },
      }),
      /Could not power the server on/,
    );
  });

  await check("provisioning reports: token auth, progress, failure marks the row error with the log tail", async () => {
    const tok = generateBootstrapToken();
    const otherId = cuid();
    await db.insert(vm).values({
      id: otherId,
      organizationId: ORG,
      name: `prov-${otherId.slice(0, 6)}`,
      provider: "hetzner",
      status: "initializing",
      role: "openclaw",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      provisionTokenHash: tok.hash,
      provisionTokenExpiresAt: tok.expiresAt,
    });
    const post = (body: unknown, bearer = tok.token) =>
      provisionPOST(
        new Request("http://x/api/vm-agent/provision", {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    assert.equal((await post({ vm_id: otherId, stage: "started" }, "wrong")).status, 401);
    assert.equal((await post({ vm_id: otherId, stage: "started" })).status, 200);
    assert.equal((await post({ vm_id: otherId, stage: "running", task: "controlclaw : Install Docker" })).status, 200);
    let r = (await db.query.vm.findFirst({ where: eq(vm.id, otherId) }))!;
    assert.equal(r.provision?.stage, "running");
    assert.equal(r.provision?.task, "controlclaw : Install Docker");
    assert.equal(r.status, "initializing");
    // Success keeps the row bootstrapping (ready flips it to running later) and drops the tail.
    assert.equal(
      (await post({ vm_id: otherId, stage: "finished", rc: 0, tail: ["PLAY RECAP", "ok=100"] })).status,
      200,
    );
    r = (await db.query.vm.findFirst({ where: eq(vm.id, otherId) }))!;
    assert.equal(r.provision?.stage, "done");
    assert.equal(r.provision?.tail, undefined);
    // Failure marks the row error with the task and keeps the tail.
    await db.update(vm).set({ status: "initializing" }).where(eq(vm.id, otherId));
    const res = await post({
      vm_id: otherId,
      stage: "finished",
      rc: 2,
      task: "controlclaw : Enable and start dnsmasq",
      tail: ["fatal: nope", "PLAY RECAP"],
    });
    assert.equal(res.status, 200);
    r = (await db.query.vm.findFirst({ where: eq(vm.id, otherId) }))!;
    assert.equal(r.status, "error");
    assert.equal(r.provision?.stage, "failed");
    assert.deepEqual(r.provision?.tail, ["fatal: nope", "PLAY RECAP"]);
    assert.match(r.errorMessage ?? "", /dnsmasq/);
    const ev = await lastEvent("vm.provision_failed");
    assert.equal((ev?.payload as { vmId: string }).vmId, otherId);
    // Expired token is refused.
    await db
      .update(vm)
      .set({ provisionTokenExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(vm.id, otherId));
    assert.equal((await post({ vm_id: otherId, stage: "running" })).status, 401);
    await db.delete(vm).where(eq(vm.id, otherId));
  });

  await check(
    "a provisioning proxy reads as provisioning, failed/stalled unlock rebuild (replacing the server)",
    async () => {
      await db
        .update(vm)
        .set({
          status: "initializing",
          lastSeenAt: null,
          provision: { stage: "running", at: new Date().toISOString(), task: "controlclaw : Install mitmproxy" },
        })
        .where(eq(vm.id, mitmId));
      let v = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
      assert.equal(v.state, "starting");
      assert.equal(v.box?.provision?.stage, "running");
      assert.equal(v.box?.provision?.task, "controlclaw : Install mitmproxy");
      assert.equal(v.box?.recovery, null);
      await assert.rejects(runRecoverFirewallBox(ORG, ADMIN, { probe: running }), /still being provisioned/);
      // Quiet for too long: stalled.
      const old = new Date(Date.now() - 11 * 60_000).toISOString();
      await db
        .update(vm)
        .set({ provision: { stage: "running", at: old, task: "controlclaw : Install Docker" } })
        .where(eq(vm.id, mitmId));
      v = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
      assert.equal(v.box?.provision?.stage, "stalled");
      assert.equal(v.box?.recovery, "rebuild");
      // Failed with a tail.
      await db
        .update(vm)
        .set({
          status: "error",
          provision: { stage: "failed", at: new Date().toISOString(), task: "x", rc: 2, tail: ["fatal"] },
        })
        .where(eq(vm.id, mitmId));
      v = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
      assert.equal(v.box?.provision?.stage, "failed");
      assert.deepEqual(v.box?.provision?.tail, ["fatal"]);
      assert.equal(v.box?.recovery, "rebuild");
      const calls: string[] = [];
      const r = await runRecoverFirewallBox(ORG, ADMIN, {
        probe: running,
        rebuild: async () => {
          calls.push("rebuild");
        },
      });
      assert.equal(r.action, "rebuild");
      assert.deepEqual(calls, ["rebuild"]);
      // A box provisioned before progress reports existed: silent, then stalled after 10 min.
      await db.update(vm).set({ status: "initializing", provision: null }).where(eq(vm.id, mitmId));
      v = await runGetFirewall(ORG, "admin", { probe: running, now: later() });
      assert.equal(v.box?.provision?.stage, "stalled", "updatedAt is old in this test row, so stalled");
      await db.update(vm).set({ status: "running", provision: null }).where(eq(vm.id, mitmId));
    },
  );

  await check("an org with only unsecured agents reads inactive and refuses commands", async () => {
    const other = await createThrowawayOrg("firewall-other");
    try {
      await db.insert(vm).values({
        id: cuid(),
        organizationId: other,
        name: `dev-${cuid().slice(0, 6)}`,
        provider: "hetzner",
        status: "running",
        role: "openclaw",
        secured: false,
        ramGb: 4,
        zone: "eu",
        serverType: "cx23",
      });
      const v = await runGetFirewall(other, "owner");
      assert.equal(v.state, "inactive");
      assert.equal(v.box, null);
      assert.equal(v.securedAgents, 0);
      await assert.rejects(runFirewallCommand(other, "start", { userId: USER, memberRole: "owner" }), /isn’t running/);
    } finally {
      await deleteThrowawayOrg(other);
    }
  });

  console.log("== teardown ==");
  await db.delete(event).where(eq(event.organizationId, ORG));
  await deleteThrowawayOrg(ORG);
  console.log(fails === 0 ? "\n🎉 firewall control tests passed" : `\n💥 ${fails} failed`);
  process.exit(fails);
}

void main();
