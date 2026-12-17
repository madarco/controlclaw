/**
 * DB-backed tests for adopting a firewall and agents the console did not create
 * (docs/plans/byoc.md, control-plane-contract.md "Adopted firewalls").
 * Run: node scripts/run-tests.mjs db "app/(vm)/lib/adopt"
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { organization } from "@/lib/db/schema/auth";
import { contactRateLimit } from "@/lib/db/schema/contact";
import { egressRule } from "@/lib/db/schema/mitm";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "./crypto";
import { adoptedAgentView } from "./adopted";
import { hmacHex, normalizeAdoptCode, REQUEST_TAG, RESPONSE_TAG } from "./adopt-code";
import {
  adoptFirewall,
  adoptedFirewallOf,
  confirmAdoptedFirewall,
  createAdoptedAgent,
  createFirewallAdoptCode,
  readAgentPairCode,
  rejectAdoptedFirewall,
  approvePairedAgents,
  removeAdoptedFirewall,
  readAdoptionState,
  pairUrlOf,
  pairCodeExpiry,
  sweepUnpairedAgents,
  renewAgentPairCode,
  stashPairCode,
  consoleUrl,
  markUnpairedAgents,
  UNPAIRED_AFTER_MS,
} from "./adopt.server";
import { adoptedFirewallView, recordFirewallHeartbeat, runGetFirewall } from "@/app/(mitm)/lib/firewall.rpc";
import { channelConnection } from "@/lib/db/schema/channels";
import { onAgentCallResult } from "./agent-call.server";
import { runGetKillSwitch } from "@/app/(kill)/lib/kill-switch.server";
import { forgetAdoptedRelease } from "./adopted-release.server";
import { handoutNextCommand, queueFirewallCommand, settleFirewallResult } from "@/app/(mitm)/lib/firewall-commands.server";
import { agentBehindFirewall } from "@/app/(mitm)/lib/auto-approve.server";
import { hashIp } from "@/lib/client-ip";
import { billing } from "@/lib/billing/server";
import { orgBilling } from "@/lib/db/schema/payments";
import { organizationLimitOverride } from "@/lib/db/schema/admin";
import { agentUpdateChange } from "@/lib/db/schema/agent-updates";
import { runCancelFirewallUpdate, runConfirmFirewallUpdate, runGetFirewallUpdate, runGetFirewallUpdateChange, runStartFirewallUpdate } from "@/app/(mitm)/lib/firewall-update.server";
import { codeBeingChecked, resultIsFor, runConfirmUpdate, runGetAgentUpdate, runStartUpdate } from "@/app/(agents)/lib/agent-update.server";
import { runGetUpdatePlan } from "@/app/(vm)/lib/update-all.server";
import { GET as identitiesGET } from "@/app/(vm)/api/vm-agent/identities/route";
import { adoptedFirewallBlocksCreate } from "./provisioning";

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

const orgs: string[] = [];
async function freshOrg(): Promise<string> {
  const id = `byoc-${cuid()}`;
  await db.insert(organization).values({ id, name: `BYOC ${id.slice(-6)}`, slug: id, createdAt: new Date() });
  orgs.push(id);
  return id;
}

/** A firewall's request, as `mitm-agent adopt` builds it. */
function adoptBody(code: string, opts: { publicKey?: string; nonce?: string } = {}) {
  const keys = generateEd25519Keypair();
  const request = JSON.stringify({
    v: 1,
    nonce: opts.nonce ?? randomBytes(32).toString("hex"),
    role: "mitm",
    public_key: opts.publicKey ?? keys.publicKey,
    ca_fingerprint: "ab".repeat(32),
    facts: { hostname: "fw-office", os: "linux", arch: "x86_64", version: "1.60.0", install: "docker", standalone: false },
  });
  const key = normalizeAdoptCode(code)!;
  return { body: { request, proof: hmacHex(key, REQUEST_TAG, request) }, request: JSON.parse(request) as { nonce: string; public_key: string }, key };
}

/** A different address per test, so the per-address limit of one does not touch another. */
/**
 * The addresses adopt requests come from: the three documentation networks, a different one each call
 * in a run. Ten wrong tries from one address block it for a minute ("ten wrong tries from one address,
 * then 429"); with a random one, a later test now and then drew that address and was refused, and
 * read the refusal as an adoption ("undefined" is not valid JSON).
 */
const IP_NETS = ["203.0.113", "198.51.100", "192.0.2"];
const IP_COUNT = IP_NETS.length * 250;
const ipAt = (n: number) => `${IP_NETS[Math.floor(n / 250)]}.${(n % 250) + 1}`;
let ipNext = Math.floor(Math.random() * IP_COUNT);
let ipsUsed = 0;
const ip = () => {
  if (++ipsUsed > IP_COUNT) throw new Error("adopt.e2e: out of test addresses");
  return ipAt(ipNext++ % IP_COUNT);
};
/** The failure counts earlier runs left on those addresses, within their minute. */
async function clearAdoptFailures() {
  const hashes = Array.from({ length: IP_COUNT }, (_, n) => hashIp(ipAt(n), "adopt"));
  await db.delete(contactRateLimit).where(inArray(contactRateLimit.ipHash, hashes));
}

async function main() {
  await clearAdoptFailures();
  await check("a good proof adopts the firewall and the answer's MAC checks", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const { body, request, key } = adoptBody(code);
    const from = ip();
    const r = await adoptFirewall(body, from);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const text = r.body.adoption as string;
    assert.equal(r.body.mac, hmacHex(key, RESPONSE_TAG, text));
    const a = JSON.parse(text) as { nonce: string; vm_id: string; organization_id: string; saas_public_key: string; pages_address: string };
    assert.equal(a.nonce, request.nonce);
    assert.equal(a.organization_id, org);
    assert.match(a.saas_public_key, /BEGIN PUBLIC KEY/);
    assert.equal(a.pages_address, from);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) });
    assert.equal(row?.provider, "adopted");
    assert.equal(row?.role, "mitm");
    assert.equal(row?.vmPublicKey?.trim(), request.public_key.trim());
    assert.equal(row?.adoption?.confirmedAt, undefined);
    assert.equal(row?.adoption?.seenFrom, from);
    assert.match(row?.adoption?.fingerprint ?? "", /^[0-9a-f]{4}( [0-9a-f]{4}){7}$/);
  });

  await check("a wrong proof is 401 and adopts nothing", async () => {
    const org = await freshOrg();
    await createFirewallAdoptCode(org, null);
    const { body } = adoptBody("AAAA-BBBB-CCCC");
    const r = await adoptFirewall(body, ip());
    assert.equal(r.status, 401);
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.organizationId, org) }), undefined);
  });

  await check("an expired code is 401", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null, new Date(Date.now() - 11 * 60_000));
    const r = await adoptFirewall(adoptBody(code).body, ip());
    assert.equal(r.status, 401);
  });

  await check("a spent code is 401 the second time", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    assert.equal((await adoptFirewall(adoptBody(code).body, ip())).status, 200);
    assert.equal((await adoptFirewall(adoptBody(code).body, ip())).status, 401);
  });

  await check("two uses at once: exactly one firewall", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const results = await Promise.all([adoptFirewall(adoptBody(code).body, ip()), adoptFirewall(adoptBody(code).body, ip())]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
    const rows = await db.query.vm.findMany({ where: and(eq(vm.organizationId, org), eq(vm.role, "mitm")) });
    assert.equal(rows.length, 1);
  });

  await check("an organization with a firewall: the code is refused, and a matched one is 409 and spent", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    // A firewall appears meanwhile (another code used first).
    const { code: other } = await createFirewallAdoptCode(org, null);
    assert.equal((await adoptFirewall(adoptBody(other).body, ip())).status, 200);
    await assert.rejects(createFirewallAdoptCode(org, null), /firewall already/);
    const r = await adoptFirewall(adoptBody(code).body, ip());
    assert.equal(r.status, 409);
    assert.equal((await adoptFirewall(adoptBody(code).body, ip())).status, 401);
  });

  await check("ten wrong tries from one address, then 429", async () => {
    const from = ip();
    await db.delete(contactRateLimit).where(eq(contactRateLimit.ipHash, hashIp(from, "adopt")));
    for (let i = 0; i < 10; i++) assert.equal((await adoptFirewall(adoptBody("ZZZZ-ZZZZ-ZZZZ").body, from)).status, 401);
    assert.equal((await adoptFirewall(adoptBody("ZZZZ-ZZZZ-ZZZZ").body, from)).status, 429);
  });

  await check("a malformed request is 400 and not counted", async () => {
    assert.equal((await adoptFirewall({ request: "{}", proof: "00".repeat(32) }, ip())).status, 400);
    assert.equal((await adoptFirewall({ nope: true }, ip())).status, 400);
  });

  await check("an unconfirmed firewall's beat gets no command; confirmed, it does", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const a = JSON.parse((await adoptFirewall(adoptBody(code).body, ip())).body.adoption as string) as { vm_id: string };
    const box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    await db.insert(firewallCommand).values({ id: cuid(), organizationId: org, mitmVmId: box.id, action: "pages.address", payload: { name: "fw.example.com" } });
    const r1 = await recordFirewallHeartbeat(box, { proxy: "active", adopted: { version: "1.60.0", install: "docker", updater: true } } as never);
    assert.equal(r1.command, null);
    const after = await db.query.vm.findFirst({ where: eq(vm.id, box.id) });
    assert.equal(after?.adoption?.updater, true);
    await confirmAdoptedFirewall(org, "u1");
    const confirmed = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    const r2 = await recordFirewallHeartbeat(confirmed, { proxy: "active" } as never);
    assert.equal(r2.command?.action, "pages.address");
  });

  await check("an agent you run: the pairing code is stashed, shown once, and the paired key is taken once", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const a = JSON.parse((await adoptFirewall(adoptBody(code).body, ip())).body.adoption as string) as { vm_id: string };
    await confirmAdoptedFirewall(org, "u1");
    const box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    const slug = `sales-${cuid().slice(0, 8)}`;
    const added = await createAdoptedAgent(org, null, { name: "Sales", slug });
    const handed = await handoutNextCommand(box.id, new Date());
    assert.equal(handed?.action, "agents.pair-code");
    assert.equal(handed?.payload.vmId, added.vmId);
    // The firewall names the agent by its pairing name in a code's message: the short name, not "Sales".
    assert.equal(handed?.payload.name, slug);
    const result = { command_id: handed!.id, ok: true, status: "done", data: { code: "4F7K-92QD-XM3P", expiresAt: Math.floor(Date.now() / 1000) + 600 } };
    const stripped = await stashPairCode(box, result);
    assert.equal(stripped.data?.code, undefined);
    await settleFirewallResult(box.id, stripped);
    const stored = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, handed!.id) });
    assert.equal(JSON.stringify(stored?.result).includes("4F7K"), false);
    const first = await readAgentPairCode(org, added.vmId, handed!.id);
    assert.deepEqual(first.state === "ready" ? first.code : null, "4F7K-92QD-XM3P");
    assert.equal((await readAgentPairCode(org, added.vmId, handed!.id)).state, "shown");

    const agentKeys = generateEd25519Keypair();
    const other = generateEd25519Keypair();
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", agents_paired: [{ vm_id: added.vmId, public_key: agentKeys.publicKey, agent_addr: "10.77.0.2:3100", private_ip: "10.77.0.2", mode: "remote" }] } as never);
    const paired = await db.query.vm.findFirst({ where: eq(vm.id, added.vmId) });
    assert.equal(paired?.status, "running");
    assert.equal(paired?.vmPublicKey?.trim(), agentKeys.publicKey.trim());
    assert.equal(paired?.agentAddr, "10.77.0.2:3100");
    assert.equal(paired?.adoption?.egress, "capture");
    await recordFirewallHeartbeat(fresh, { proxy: "active", agents_paired: [{ vm_id: added.vmId, public_key: other.publicKey, agent_addr: "10.77.0.9:3100", private_ip: "10.77.0.9", mode: "remote" }] } as never);
    const again = await db.query.vm.findFirst({ where: eq(vm.id, added.vmId) });
    assert.equal(again?.vmPublicKey?.trim(), agentKeys.publicKey.trim(), "a second key is never taken");
    assert.equal(again?.agentAddr, "10.77.0.2:3100");
  });

  await check("an unconfirmed firewall's results and snapshots are not taken", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const a = JSON.parse((await adoptFirewall(adoptBody(code).body, ip())).body.adoption as string) as { vm_id: string };
    const box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    const id = cuid();
    await db.insert(firewallCommand).values({ id, organizationId: org, mitmVmId: box.id, action: "pages.address", payload: { name: "fw.example.com" }, status: "sent" });
    await recordFirewallHeartbeat(box, { proxy: "active", results: [{ command_id: id, ok: true, status: "done" }] } as never);
    const row = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, id) });
    assert.equal(row?.status, "sent");
  });

  await check("a late answer to a replaced pairing request is not kept", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const a = JSON.parse((await adoptFirewall(adoptBody(code).body, ip())).body.adoption as string) as { vm_id: string };
    await confirmAdoptedFirewall(org, "u1");
    const box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    const slug = `late-${cuid().slice(0, 8)}`;
    const added = await createAdoptedAgent(org, null, { name: "Late", slug });
    await db.update(firewallCommand).set({ status: "expired" }).where(eq(firewallCommand.id, added.commandId));
    const renewed = await renewAgentPairCode(org, added.vmId, null);
    assert.notEqual(renewed.commandId, added.commandId);
    assert.equal((await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.id, renewed.commandId) }))?.payload.name, slug, "a new code keeps the short name");
    await stashPairCode(box, { command_id: added.commandId, ok: true, status: "done", data: { code: "OLDC-ODE0-0000" } });
    assert.equal((await readAgentPairCode(org, added.vmId, renewed.commandId)).state, "waiting");
    const again = await renewAgentPairCode(org, added.vmId, null);
    assert.equal(again.commandId, renewed.commandId, "an open request is reused, not replaced");
  });

  await check("a firewall's beat cannot pair an agent row it was not asked to pair", async () => {
    const orgA = await freshOrg();
    const { code } = await createFirewallAdoptCode(orgA, null);
    const a = JSON.parse((await adoptFirewall(adoptBody(code).body, ip())).body.adoption as string) as { vm_id: string };
    await confirmAdoptedFirewall(orgA, "u1");
    const box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    const added = await createAdoptedAgent(orgA, null, { name: "X", slug: `x-${cuid().slice(0, 8)}` });
    await db.update(vm).set({ adoption: { level: "limited", pairingFirewallId: "someone-else" } }).where(eq(vm.id, added.vmId));
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [{ vm_id: added.vmId, public_key: generateEd25519Keypair().publicKey, agent_addr: "10.77.0.3:3100", mode: "remote" }] } as never);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, added.vmId) });
    assert.equal(row?.vmPublicKey, null);
    assert.equal(row?.status, "creating");
  });

  await check("a standalone firewall's rules, sent before confirmation, are imported once on confirmation", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const { body } = adoptBody(code);
    const req = JSON.parse(body.request as string);
    req.facts.standalone = true;
    const request = JSON.stringify(req);
    const r = await adoptFirewall({ request, proof: hmacHex(normalizeAdoptCode(code)!, REQUEST_TAG, request) }, ip());
    const a = JSON.parse(r.body.adoption as string) as { vm_id: string };
    const rules = [{ name: "GitHub", match_domain: "github.com", effect: "allow" as const, priority: 10 }];
    let box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    await recordFirewallHeartbeat(box, { proxy: "active", import: { rules } } as never);
    assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, org))).length, 0, "not before confirmation");
    await confirmAdoptedFirewall(org, "u1");
    assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, org))).length, 1, "on confirmation, from the beat before it");
    box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    await recordFirewallHeartbeat(box, { proxy: "active", import: { rules } } as never);
    box = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    await recordFirewallHeartbeat(box, { proxy: "active", import: { rules } } as never);
    assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, org))).length, 1);
  });

  /** An adopted, optionally confirmed firewall for `org`. */
  async function adoptedBox(org: string, opts: { confirm?: boolean; standalone?: boolean } = {}) {
    const { code } = await createFirewallAdoptCode(org, null);
    const { body } = adoptBody(code);
    const req = JSON.parse(body.request as string);
    if (opts.standalone) req.facts.standalone = true;
    const request = JSON.stringify(req);
    const r = await adoptFirewall({ request, proof: hmacHex(normalizeAdoptCode(code)!, REQUEST_TAG, request) }, ip());
    const a = JSON.parse(r.body.adoption as string) as { vm_id: string };
    if (opts.confirm) await confirmAdoptedFirewall(org, "u1");
    return (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
  }
  /** A plan with `n` included agents and no extras (a trial's shape). */
  async function planWith(org: string, n: number) {
    await db.insert(organizationLimitOverride).values({ organizationId: org, includedAgents: n, note: "byoc test" }).onConflictDoNothing();
    await db.insert(orgBilling).values({ organizationId: org, complimentaryUntil: new Date(Date.now() + 30 * 86_400_000), complimentaryPlan: "team" }).onConflictDoNothing();
  }
  const firewallAgent = (id: string) => ({ vm_id: id, public_key: generateEd25519Keypair().publicKey, agent_addr: "172.31.252.1:3100", private_ip: "172.31.251.10", mode: "docker" as const, origin: "firewall" as const, paired_at: Math.floor(Date.now() / 1000) });

  await check("an agent the firewall paired itself becomes an adopted agent on a confirmed firewall", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const id = `agent_${randomBytes(8).toString("hex")}`;
    const p = firewallAgent(id);
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [p] } as never);
    const row = await db.query.vm.findFirst({ where: eq(vm.id, id) });
    assert.equal(row?.provider, "adopted");
    assert.equal(row?.status, "running");
    assert.equal(row?.vmPublicKey, p.public_key);
    assert.equal(row?.agentAddr, "172.31.252.1:3100");
    assert.equal(row?.adoption?.level, "limited");
    assert.equal(row?.adoption?.mode, "docker");
    assert.match(row?.name ?? "", /^agent-[0-9a-f]{8}$/);
    // A second key under the same id is never taken.
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [{ ...p, public_key: generateEd25519Keypair().publicKey }] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, id) }))?.vmPublicKey, p.public_key);
  });

  await check("an agent paired again under a new id: the old row is marked, linked to the new one, and its place freed by removing it (F3)", async () => {
    const org = await freshOrg();
    await planWith(org, 1);
    const box = await adoptedBox(org, { confirm: true });
    const oldId = `agent_${randomBytes(8).toString("hex")}`;
    const newId = `agent_${randomBytes(8).toString("hex")}`;
    const adopted = { version: "0.15.1", install: "docker", updater: true };
    const first = { ...firewallAgent(oldId), paired_at: Math.floor(Date.now() / 1000) - 600 };
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [first] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, oldId) }))?.adoption?.unpairedAt, undefined, "listed: not marked");
    // disconnect, then up --all: the firewall lists only the new id, at the same address.
    const newcomer = firewallAgent(newId);
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [newcomer] } as never);
    // One beat that leaves it out does not mark it (a beat built before a pairing was written).
    const once = await db.query.vm.findFirst({ where: eq(vm.id, oldId) });
    assert.equal(once?.adoption?.unpairedAt, undefined);
    assert.ok(once?.adoption?.missingSince);
    // Left out again a minute later: marked, with the new pairing told on the first miss.
    await markUnpairedAgents(box, [newcomer], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const old = await db.query.vm.findFirst({ where: eq(vm.id, oldId) });
    assert.ok(old?.adoption?.unpairedAt);
    assert.equal(old?.adoption?.replacedBy, newId);
    assert.equal(old?.adoption?.replacedHow, "address");
    const view = adoptedAgentView(old!, null, "https://console.example");
    assert.match(view?.unpaired?.line ?? "", new RegExp(`paired again, as a new agent \\(${newId}\\)`));
    assert.equal(view?.updates, null, "no update help on a row that is gone");
    // The plan's one place is the old row's: the new one is not added until it is removed.
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, newId) }), undefined);
    await db.delete(vm).where(eq(vm.id, oldId));
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [firewallAgent(newId)] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.status, "running");
    // A beat with no list says nothing (the firewall leaves it out when it cannot read its store).
    await recordFirewallHeartbeat(box, { proxy: "active", adopted } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.unpairedAt, undefined);
    // An empty list (0.15.2 on: none paired any more, only disconnected): marked, no replacement (review finding 7).
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.unpairedAt, undefined, "not on one beat");
    await markUnpairedAgents(box, [], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const gone = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.ok(gone?.adoption?.unpairedAt);
    assert.equal(gone?.adoption?.replacedBy, null);
    assert.match(adoptedAgentView(gone!, null, "https://console.example")?.unpaired?.line ?? "", /no longer has this agent paired/);
    // Another agent paired at another address before it is not its replacement.
    const other = `agent_${randomBytes(8).toString("hex")}`;
    await markUnpairedAgents(box, [{ ...firewallAgent(other), agent_addr: "172.31.252.9:3100", paired_at: 1 }], new Date());
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.replacedBy, null);
    // The only newcomer, at another address: named, but as a guess (review N4); in another mode, not at all.
    await markUnpairedAgents(box, [firewallAgent(newId)], new Date());
    const guessed = `agent_${randomBytes(8).toString("hex")}`;
    const third = `agent_${randomBytes(8).toString("hex")}`;
    await db.update(vm).set({ agentAddr: "172.31.252.1:3100" }).where(eq(vm.id, newId));
    await markUnpairedAgents(box, [{ ...firewallAgent(third), mode: "remote", agent_addr: "10.77.0.7:3100" }], new Date());
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.replacedBy, null, "another mode is not its replacement");
    await markUnpairedAgents(box, [firewallAgent(newId)], new Date());
    await markUnpairedAgents(box, [{ ...firewallAgent(guessed), agent_addr: "172.31.252.9:3100" }], new Date());
    await markUnpairedAgents(box, [{ ...firewallAgent(guessed), agent_addr: "172.31.252.9:3100" }], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const maybe = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.equal(maybe?.adoption?.replacedBy, guessed);
    assert.equal(maybe?.adoption?.replacedHow, "only-new");
    assert.match(adoptedAgentView(maybe!, null, "https://console.example")?.unpaired?.line ?? "", /if that is this machine paired again/);
    // A match at its address stays: on the next beat that newcomer has its own row, so is no longer
    // new, and another machine paired meanwhile never takes its place as a guess (review 899, 2).
    await markUnpairedAgents(box, [firewallAgent(newId)], new Date());
    await db.update(organizationLimitOverride).set({ includedAgents: 5 }).where(eq(organizationLimitOverride.organizationId, org));
    const sameMachine = firewallAgent(`agent_${randomBytes(8).toString("hex")}`);
    const otherMachine = { ...firewallAgent(`agent_${randomBytes(8).toString("hex")}`), agent_addr: "172.31.252.9:3100" };
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [sameMachine] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.replacedHow, "address");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, sameMachine.vm_id) }))?.status, "running", "the newcomer has its row");
    // A beat with no list in between: the first miss goes, the match at its address stays.
    await recordFirewallHeartbeat(box, { proxy: "active", adopted } as never);
    const between = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.equal(between?.adoption?.missingSince, undefined);
    assert.equal(between?.adoption?.replacedBy, sameMachine.vm_id);
    await markUnpairedAgents(box, [sameMachine, otherMachine], new Date());
    await markUnpairedAgents(box, [sameMachine, otherMachine], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const sure = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.ok(sure?.adoption?.unpairedAt);
    assert.equal(sure?.adoption?.replacedBy, sameMachine.vm_id);
    assert.equal(sure?.adoption?.replacedHow, "address");
    // Not kept once the firewall no longer lists it: then the only newcomer is named, as a guess.
    await markUnpairedAgents(box, [firewallAgent(newId)], new Date());
    await markUnpairedAgents(box, [sameMachine], new Date());
    await markUnpairedAgents(box, [otherMachine], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const gone2 = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.equal(gone2?.adoption?.replacedBy, otherMachine.vm_id);
    assert.equal(gone2?.adoption?.replacedHow, "only-new");
    // An earlier guess is dropped when a second newcomer makes it one of several.
    const a1 = { ...firewallAgent(`agent_${randomBytes(8).toString("hex")}`), mode: "remote" as const, agent_addr: "10.77.0.8:3100" };
    const a2 = { ...firewallAgent(`agent_${randomBytes(8).toString("hex")}`), mode: "remote" as const, agent_addr: "10.77.0.9:3100" };
    await db.update(vm).set({ adoption: sql`${vm.adoption} || '{"mode":"remote"}'::jsonb`, agentAddr: "10.77.0.2:3100" }).where(eq(vm.id, newId));
    await markUnpairedAgents(box, [firewallAgent(newId)], new Date());
    // As a real beat: a1 is named on the first miss, then gets its own row; a2 pairs before the second.
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [sameMachine, a1] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.replacedBy, a1.vm_id);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, a1.vm_id) }))?.status, "running", "a1 has its row");
    await markUnpairedAgents(box, [sameMachine, a1, a2], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const several = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.ok(several?.adoption?.unpairedAt);
    assert.equal(several?.adoption?.replacedBy, null);
    await db.update(vm).set({ adoption: sql`${vm.adoption} || '{"mode":"docker"}'::jsonb`, agentAddr: "172.31.252.1:3100" }).where(eq(vm.id, newId));
    // Listed again: the mark goes, and so does the first miss.
    await markUnpairedAgents(box, [firewallAgent(newId)], new Date());
    const back = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.equal(back?.adoption?.unpairedAt, undefined);
    assert.equal(back?.adoption?.missingSince, undefined);
    assert.equal(back?.adoption?.replacedHow, undefined);
    // A miss, then beats with no list, then a miss: two single misses far apart do not mark (review N5).
    await recordFirewallHeartbeat(box, { proxy: "active", adopted, agents_paired: [] } as never);
    assert.ok((await db.query.vm.findFirst({ where: eq(vm.id, newId) }))?.adoption?.missingSince);
    await recordFirewallHeartbeat(box, { proxy: "active", adopted } as never);
    const forgot = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.equal(forgot?.adoption?.missingSince, undefined, "a beat with no list forgets the first miss");
    assert.equal(forgot?.adoption?.replacedBy ?? null, null, "none was named on it");
    await markUnpairedAgents(box, [], new Date(Date.now() + UNPAIRED_AFTER_MS + 1000));
    const single = await db.query.vm.findFirst({ where: eq(vm.id, newId) });
    assert.equal(single?.adoption?.unpairedAt, undefined, "counted as a first miss again");
    assert.ok(single?.adoption?.missingSince);
  });

  await check("before confirmation they are held, then added on confirmation, within the plan's limit", async () => {
    const org = await freshOrg();
    await planWith(org, 1);
    const box = await adoptedBox(org);
    const ids = [`agent_${randomBytes(8).toString("hex")}`, `agent_${randomBytes(8).toString("hex")}`];
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: ids.map(firewallAgent) } as never);
    assert.equal((await db.query.vm.findMany({ where: inArray(vm.id, ids) })).length, 0, "nothing before confirmation");
    await confirmAdoptedFirewall(org, "u1");
    assert.equal((await db.query.vm.findMany({ where: inArray(vm.id, ids) })).length, 1, "one, the plan's limit");
    const after = await db.query.vm.findFirst({ where: eq(vm.id, box.id) });
    assert.equal(after?.adoption?.notAdded?.count, 1);
    assert.equal(after?.adoption?.pendingPaired, undefined);
  });

  await check("a standalone firewall's import is acknowledged with adopted.imported", async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org, { standalone: true, confirm: true });
    await recordFirewallHeartbeat(box, { proxy: "active", import: { rules: [{ name: "A", match_domain: "a.example", effect: "allow" }] } } as never);
    const acks = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "adopted.imported")) });
    assert.equal(acks.length, 1);
    // Sent again before the ack was taken: one ack is enough.
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", import: { rules: [{ name: "A", match_domain: "a.example", effect: "allow" }] } } as never);
    assert.equal((await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "adopted.imported")) })).length, 1);
    assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, org))).length, 1);
  });

  await check("an adopted firewall's update: refused without the update unit or on an older firewall; on the code, running, then applied", async () => {
    process.env.ADOPTED_RELEASE_VERSION = "1.61.0";
    const org = await freshOrg();
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    await assert.rejects(runStartFirewallUpdate(org, actor), /update unit/);
    // The unit, on a firewall that cannot send the code: refused, and nothing queued.
    await recordFirewallHeartbeat(box, { proxy: "active", adopted: { version: "0.14.0", install: "docker", updater: true } } as never);
    await assert.rejects(runStartFirewallUpdate(org, actor), /updated on its machine/);
    assert.equal((await runGetFirewallUpdate(org, actor)).supported, false);
    assert.equal(await handoutNextCommand(box.id, new Date()), null);
    let fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", features: ["adopted_update_code"], adopted: { version: "1.60.0", install: "docker", updater: true } } as never);
    assert.equal((await runGetFirewallUpdate(org, actor)).supported, true);
    const { changeId } = await runStartFirewallUpdate(org, actor);
    const proposed = await handoutNextCommand(box.id, new Date());
    assert.equal(proposed?.action, "adopted-update.propose");
    assert.deepEqual(proposed?.payload, { changeId, version: "1.61.0" });
    fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: proposed!.id, ok: true, status: "awaiting_code", data: { changeId, sentVia: "telegram:Marco", attemptsLeft: 5, expiresAt: new Date(Date.now() + 600_000).toISOString() } }] } as never);
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status, "awaiting_code");
    await runConfirmFirewallUpdate(org, actor, changeId, "424242");
    // The code is on its way to the firewall: too late to cancel.
    await assert.rejects(runCancelFirewallUpdate(org, actor, changeId), /being checked/);
    const confirm = await handoutNextCommand(box.id, new Date());
    assert.equal(confirm?.action, "adopted-update.confirm");
    assert.deepEqual(confirm?.payload, { changeId, code: "424242" });
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: confirm!.id, ok: true, status: "running", data: { changeId, tofu: false } }] } as never);
    // Installing: still open, so a second update does not start and cancel is refused.
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status, "running");
    assert.equal((await runGetFirewallUpdate(org, actor)).updating, true);
    await assert.rejects(runStartFirewallUpdate(org, actor), /in progress/);
    await assert.rejects(runCancelFirewallUpdate(org, actor, changeId), /already installing/);
    // A host answer that names no change (a request written by hand) does not settle it; the answer
    // naming this change does.
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:1.61.0", ok: false, status: "failed", message: "by hand" }] } as never);
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status, "running");
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:1.61.0", ok: false, status: "failed", message: "not signed", data: { changeId } }] } as never);
    const change = await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) });
    assert.equal(change?.status, "failed");
    assert.equal(change?.error, "not signed");
    // Settled once: a later report for the same release changes nothing.
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:1.61.0", ok: true, status: "applied", data: { changeId } }] } as never);
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status, "failed");
    // Update everything is not offered for machines you run.
    const plan = await runGetUpdatePlan(org, actor);
    assert.equal(plan.supported, false);
    assert.match(plan.unsupportedReason!, /one at a time/);
  });

  await check("an adopted firewall's update: the host's answer settles the change the firewall names, even when its running answer was lost; a pinned release must be major.minor.patch", async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    await recordFirewallHeartbeat(box, { proxy: "active", features: ["adopted_update_code"], adopted: { version: "0.14.0", install: "docker", updater: true } } as never);
    // Not a release the host's unit takes: Update refuses before a code is asked for.
    for (const bad of ["0.15", "0.15.0-rc1", "latest"]) {
      process.env.ADOPTED_RELEASE_VERSION = bad;
      await assert.rejects(runStartFirewallUpdate(org, actor), /No release to update to/, bad);
    }
    process.env.ADOPTED_RELEASE_VERSION = "v0.15.0";
    const { changeId } = await runStartFirewallUpdate(org, actor);
    const proposed = await handoutNextCommand(box.id, new Date());
    assert.deepEqual(proposed?.payload, { changeId, version: "0.15.0" });
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    const summary = "Update to 0.15.0: the software on your firewall";
    const status = async () => (await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status;
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: proposed!.id, ok: true, status: "awaiting_code", data: { changeId, summary, sentVia: "telegram:Marco", attemptsLeft: 5, expiresAt: new Date(Date.now() + 600_000).toISOString() } }] } as never);
    // An answer that names no change (a request written by hand on the machine, after a wrong code) leaves it waiting.
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.0", ok: true, status: "applied" }] } as never);
    assert.equal(await status(), "awaiting_code");
    // The code went out, the host restarted the firewall before its `running` answer, and the code's
    // time ran out meanwhile: the host's answer names the change and settles it.
    await db.update(agentUpdateChange).set({ status: "expired", error: "The code expired" }).where(eq(agentUpdateChange.id, changeId));
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.0", ok: true, status: "applied", data: { changeId } }] } as never);
    assert.equal(await status(), "applied");
    // A cancel that came too late: the host's answer naming the change holds.
    await db.update(agentUpdateChange).set({ status: "cancelled" }).where(eq(agentUpdateChange.id, changeId));
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.0", ok: false, status: "failed", message: "not signed", data: { changeId } }] } as never);
    assert.equal(await status(), "failed");
    // An `adopted.update` a console before the code queued, past its command's two minutes (`expired`):
    // the host's answer settles it, also on a firewall that names changes (the update brought the feature).
    const legacyCommand = await queueFirewallCommand({ organizationId: org, mitmVmId: box.id, action: "adopted.update", payload: { version: "0.15.1" }, requestedByUserId: null });
    const legacy = cuid();
    await db.insert(agentUpdateChange).values({ id: legacy, organizationId: org, vmId: box.id, summary: "Update your firewall to 0.15.1", status: "expired", commandId: legacyCommand.id, createdAt: new Date() });
    // The same summary with no `adopted.update` behind it is not one: left as it is.
    const stray = cuid();
    await db.insert(agentUpdateChange).values({ id: stray, organizationId: org, vmId: box.id, summary: "Update your firewall to 0.15.2", status: "expired", createdAt: new Date() });
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.1", ok: false, status: "failed", message: "not signed" }, { command_id: "adopted.updated:0.15.2", ok: true, status: "applied" }] } as never);
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, legacy) }))?.status, "failed");
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, stray) }))?.status, "expired");
    delete process.env.ADOPTED_RELEASE_VERSION;
  });

  await check("an adopted firewall's code reached the firewall and no answer came: past the code's time it waits for the host, not expired; Cancel is refused only while the code is being checked", async () => {
    process.env.ADOPTED_RELEASE_VERSION = "0.15.0";
    const org = await freshOrg();
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    await recordFirewallHeartbeat(box, { proxy: "active", features: ["adopted_update_code"], adopted: { version: "0.14.0", install: "docker", updater: true } } as never);
    const { changeId } = await runStartFirewallUpdate(org, actor);
    const proposed = await handoutNextCommand(box.id, new Date());
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: proposed!.id, ok: true, status: "awaiting_code", data: { changeId, sentVia: "telegram:Marco", attemptsLeft: 5, expiresAt: new Date(Date.now() + 600_000).toISOString() } }] } as never);
    await runConfirmFirewallUpdate(org, actor, changeId, "424242");
    const confirm = await handoutNextCommand(box.id, new Date());
    assert.equal(confirm?.action, "adopted-update.confirm");
    // Handed out, never answered (the firewall restarted), and the code's time is up.
    await db.update(agentUpdateChange).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(agentUpdateChange.id, changeId));
    assert.equal((await runGetFirewallUpdateChange(org, actor, changeId)).status, "running");
    assert.equal((await runGetFirewallUpdate(org, actor)).updating, true);
    // A confirm nobody answered for two minutes no longer counts as being checked; `running` still refuses.
    await db.update(firewallCommand).set({ createdAt: new Date(Date.now() - 10 * 60_000) }).where(eq(firewallCommand.id, confirm!.id));
    assert.equal(await codeBeingChecked(org, changeId, new Date()), false);
    await assert.rejects(runCancelFirewallUpdate(org, actor, changeId), /already installing/);
    delete process.env.ADOPTED_RELEASE_VERSION;
  });

  await check("an adopted agent's update: refused on an older firewall; else the firewall's code, then the agent takes it", async () => {
    process.env.ADOPTED_RELEASE_VERSION = "1.61.0";
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    const id = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [firewallAgent(id)] } as never);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, id));
    await assert.rejects(runStartUpdate(org, actor, id), /updated on its machine/);
    const off = await runGetAgentUpdate(org, id);
    assert.equal(off.supported, false);
    assert.match(off.offReason!, /updated on its machine/);
    let fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", features: ["adopted_update_code"] } as never);
    assert.equal((await runGetAgentUpdate(org, id)).supported, true);
    // After paid time the firewall takes no changes: Update is off, and says why.
    const realStopped = billing.isStopped;
    billing.isStopped = async () => true;
    try {
      const unpaid = await runGetAgentUpdate(org, id);
      assert.equal(unpaid.supported, false);
      assert.match(unpaid.offReason!, /paid time has ended/);
      await assert.rejects(runStartUpdate(org, actor, id), /paid time has ended/);
    } finally {
      billing.isStopped = realStopped;
    }
    // The firewall card says nothing about the code until a beat said what the firewall can do.
    assert.equal(adoptedFirewallView({ provider: "adopted", adoption: { level: "limited" }, pagesAddress: null, updateState: null })?.updateCode, null);
    const { changeId } = await runStartUpdate(org, actor, id);
    const proposed = await handoutNextCommand(box.id, new Date());
    assert.equal(proposed?.action, "adopted-update.propose");
    assert.equal(proposed?.payload.version, "1.61.0");
    // The agent by its id alone: the firewall names it from its own pairing record.
    assert.deepEqual(proposed?.payload.agent, { vmId: id });
    fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: proposed!.id, ok: true, status: "awaiting_code", data: { changeId, sentVia: "telegram:Marco", attemptsLeft: 5, expiresAt: new Date(Date.now() + 600_000).toISOString() } }] } as never);
    await runConfirmUpdate(org, actor, changeId, "424242");
    const confirm = await handoutNextCommand(box.id, new Date());
    assert.equal(confirm?.action, "adopted-update.confirm");
    assert.deepEqual(confirm?.payload, { changeId, vmId: id, code: "424242" });
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: confirm!.id, ok: true, status: "applied", data: { changeId, tofu: false } }] } as never);
    assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status, "applied");
    // No `agent.call update` from this console.
    const calls = await db.query.firewallCommand.findMany({ where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "agent.call")) });
    assert.ok(calls.every((c) => c.payload.route !== "update"));
  });

  await check("an agent update its vm-agent refused (no update unit) is shown on its page, with the command that fixes it (F1, F2)", async () => {
    process.env.ADOPTED_RELEASE_VERSION = "1.61.0";
    try {
      const org = await freshOrg();
      await planWith(org, 5);
      const box = await adoptedBox(org, { confirm: true });
      const actor = { userId: "u1", memberRole: "owner" };
      const id = `agent_${randomBytes(8).toString("hex")}`;
      await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [firewallAgent(id)], features: ["adopted_update_code"] } as never);
      const { changeId } = await runStartUpdate(org, actor, id);
      const proposed = await handoutNextCommand(box.id, new Date());
      const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
      // The firewall relays the vm-agent's 409: the change fails before the unit runs, so no answer comes.
      await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: proposed!.id, ok: false, status: "failed", message: "agent 409: This machine has no update unit: run …", data: { changeId } }] } as never);
      assert.equal((await db.query.agentUpdateChange.findFirst({ where: eq(agentUpdateChange.id, changeId) }))?.status, "failed");
      const view = await runGetAgentUpdate(org, id);
      assert.equal(view.outcome?.text, "The update to 1.61.0 failed. The agent said: This machine has no update unit: run …");
      const row = (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;
      assert.equal(row.adoption?.updateBlocked, "no-unit");
      assert.equal(adoptedAgentView(row, null, "https://console.example")?.updates?.command, "sudo controlclaw connect --console https://console.example");
    } finally {
      delete process.env.ADOPTED_RELEASE_VERSION;
    }
  });

  await check("an adopted-update answer settles only the change of the box it names", async () => {
    const fw = "fw_1";
    const row = (action: string, payload: Record<string, unknown>) => ({ action, payload });
    assert.equal(resultIsFor(row("adopted-update.propose", { changeId: "c" }), fw, fw), true);
    assert.equal(resultIsFor(row("adopted-update.propose", { changeId: "c" }), "agent_1", fw), false);
    assert.equal(resultIsFor(row("adopted-update.propose", { changeId: "c", agent: { vmId: "agent_1" } }), "agent_1", fw), true);
    assert.equal(resultIsFor(row("adopted-update.confirm", { changeId: "c", vmId: "agent_2" }), "agent_1", fw), false);
    assert.equal(resultIsFor(row("adopted-update.confirm", { changeId: "c", vmId: "agent_1" }), fw, fw), false);
    assert.equal(resultIsFor(row("firewall-update.confirm", { changeId: "c" }), fw, fw), true);
    assert.equal(resultIsFor(row("update.confirm", { changeId: "c" }), fw, fw), false);
  });

  await check("confirmation and a beat at once import the held rules once", async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org, { standalone: true });
    const rules = [{ name: "B", match_domain: "b.example", effect: "allow" as const }];
    await recordFirewallHeartbeat(box, { proxy: "active", import: { rules } } as never);
    // The beat as one read just after the confirmation: it imports too, unless the claim stops it.
    const asConfirmed = { ...box, adoption: { ...(box.adoption ?? { level: "limited" as const }), standalone: true, confirmedAt: new Date().toISOString() } };
    await Promise.all([confirmAdoptedFirewall(org, "u1"), recordFirewallHeartbeat(asConfirmed, { proxy: "active", import: { rules } } as never)]);
    assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, org))).length, 1);
  });

  await check("a replayed pair-code result does not show the code again", async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org, { confirm: true });
    const added = await createAdoptedAgent(org, null, { name: "Replay", slug: `replay-${cuid().slice(0, 8)}` });
    const handed = await handoutNextCommand(box.id, new Date());
    const result = { command_id: handed!.id, ok: true, status: "done", data: { code: "7H2M-Q9XR-4KDT", expiresAt: Math.floor(Date.now() / 1000) + 600 } };
    await settleFirewallResult(box.id, await stashPairCode(box, result));
    assert.equal((await readAgentPairCode(org, added.vmId, handed!.id)).state, "ready");
    // The same result on a later beat: the command is settled, and the code was shown.
    await settleFirewallResult(box.id, await stashPairCode(box, result));
    assert.equal((await readAgentPairCode(org, added.vmId, handed!.id)).state, "shown");
  });

  await check("Not mine removes an unconfirmed firewall only", async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org);
    await confirmAdoptedFirewall(org, "u1");
    await assert.rejects(rejectAdoptedFirewall(org), /confirmed already/);
    assert.ok(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }));
    const org2 = await freshOrg();
    const box2 = await adoptedBox(org2);
    await rejectAdoptedFirewall(org2);
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, box2.id) }), undefined);
  });

  await check("identities list an adopted agent by its pairing address alone, IPv6 included", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const id = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [{ vm_id: id, public_key: generateEd25519Keypair().publicKey, agent_addr: "[fd00::5]:3100", private_ip: null, mode: "remote", origin: "firewall" }] } as never);
    const keys = generateEd25519Keypair();
    await db.update(vm).set({ vmPublicKey: keys.publicKey }).where(eq(vm.id, box.id));
    const token = await signJwt({ vmId: box.id }, keys.privateKey);
    const res = await identitiesGET(new Request("http://x/api/vm-agent/identities", { headers: { authorization: `Bearer ${token}` } }));
    const body = (await res.json()) as { identities: Array<{ vm_id: string; hostname: string; agent_addr?: string; private_ip: string }> };
    const it = body.identities.find((i) => i.vm_id === id);
    assert.ok(it, "listed");
    assert.equal(it?.agent_addr, "[fd00::5]:3100");
    assert.equal(it?.hostname, "fd00::5");
  });

  await check("every box route refuses an unconfirmed adopted firewall but its heartbeat", async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org);
    const keys = generateEd25519Keypair();
    await db.update(vm).set({ vmPublicKey: keys.publicKey }).where(eq(vm.id, box.id));
    const routes: Array<[string, () => Promise<Record<string, unknown>>]> = [
      ["/api/vm-agent/doctor", () => import("@/app/(doctor)/api/vm-agent/doctor/route")],
      ["/api/vm-agent/template-capture-draft", () => import("@/app/(templates)/api/vm-agent/template-capture-draft/route")],
      ["/api/vm-agent/template-proposal", () => import("@/app/(templates)/api/vm-agent/template-proposal/route")],
      ["/api/vm-agent/activity", () => import("@/app/(vm)/api/vm-agent/activity/route")],
      ["/api/vm-agent/adopt", () => import("@/app/(vm)/api/vm-agent/adopt/route")],
      ["/api/vm-agent/ca", () => import("@/app/(vm)/api/vm-agent/ca/route")],
      ["/api/vm-agent/config", () => import("@/app/(vm)/api/vm-agent/config/route")],
      ["/api/vm-agent/disk", () => import("@/app/(vm)/api/vm-agent/disk/route")],
      ["/api/vm-agent/doctor-pin", () => import("@/app/(vm)/api/vm-agent/doctor-pin/route")],
      ["/api/vm-agent/egress-rules?auto_approve=unseeded", () => import("@/app/(vm)/api/vm-agent/egress-rules/route")],
      ["/api/vm-agent/handle-certificate", () => import("@/app/(vm)/api/vm-agent/handle-certificate/route")],
      ["/api/vm-agent/identities", () => import("@/app/(vm)/api/vm-agent/identities/route")],
      ["/api/vm-agent/permission", () => import("@/app/(vm)/api/vm-agent/permission/route")],
      ["/api/vm-agent/provision", () => import("@/app/(vm)/api/vm-agent/provision/route")],
      ["/api/vm-agent/ready", () => import("@/app/(vm)/api/vm-agent/ready/route")],
      ["/api/vm-agent/register", () => import("@/app/(vm)/api/vm-agent/register/route")],
      ["/api/vm-agent/store", () => import("@/app/(vm)/api/vm-agent/store/route")],
      ["/api/vm-agent/template/bundle", () => import("@/app/(vm)/api/vm-agent/template/bundle/route")],
      ["/api/vm-agent/template/capture", () => import("@/app/(vm)/api/vm-agent/template/capture/route")],
      ["/api/vm-agent/template", () => import("@/app/(vm)/api/vm-agent/template/route")],
      ["/api/vm-agent/webhooks", () => import("@/app/(webhooks)/api/vm-agent/webhooks/route")],
      ["/api/mcp/agent", () => import("@/app/(mcp)/api/mcp/agent/route")],
    ];
    const allowed: string[] = [];
    for (const [path, load] of routes) {
      const mod = await load();
      for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
        const handler = mod[method] as ((r: Request) => Promise<Response>) | undefined;
        if (typeof handler !== "function") continue;
        const token = await signJwt({ vmId: box.id }, keys.privateKey);
        const body = method === "GET" ? undefined : JSON.stringify({ proxy: "active", permission_id: "x", records: [], version: 1, vm_id: box.id });
        const res = await handler(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body }));
        if (res.status < 400) allowed.push(`${method} ${path} ${res.status}`);
      }
    }
    assert.deepEqual(allowed, [], "no route but the heartbeat answers an unconfirmed firewall");
    const { POST: beat } = await import("@/app/(vm)/api/vm-agent/firewall/route");
    const token = await signJwt({ vmId: box.id }, keys.privateKey);
    const res = await beat(new Request("http://x/api/vm-agent/firewall", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ proxy: "active" }) }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { command: null });
  });

  await check("agents the firewall paired itself: past a plan's limit they are not added; ones waiting for a person are added on approval", async () => {
    const org = await freshOrg();
    await planWith(org, 1);
    const box = await adoptedBox(org, { confirm: true });
    const ids = [`agent_${randomBytes(8).toString("hex")}`, `agent_${randomBytes(8).toString("hex")}`];
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: ids.map(firewallAgent) } as never);
    assert.equal((await db.query.vm.findMany({ where: inArray(vm.id, ids) })).length, 1);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))?.adoption?.notAdded?.count, 1);
    // On a plan that bills extras the second would wait instead (the test database has no paying
    // plan): approving what waits adds it.
    const org2 = await freshOrg();
    await planWith(org2, 5);
    const box2 = await adoptedBox(org2, { confirm: true });
    const waitingId = `agent_${randomBytes(8).toString("hex")}`;
    const w = firewallAgent(waitingId);
    await db.update(vm).set({ adoption: { ...box2.adoption!, waitingPaired: [{ vm_id: w.vm_id, public_key: w.public_key, agent_addr: w.agent_addr, private_ip: w.private_ip, mode: w.mode, paired_at: w.paired_at }] } }).where(eq(vm.id, box2.id));
    assert.equal((await readAdoptionState(org2, "owner")).waiting?.count, 1);
    assert.equal((await readAdoptionState(org2, "member")).waiting, null);
    const r = await approvePairedAgents(org2);
    assert.equal(r.added, 1);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, waitingId) }))?.provider, "adopted");
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, box2.id) }))?.adoption?.waitingPaired, undefined);
  });

  await check("Remove this firewall: refused with agents, then with them; the firewall takes its unpairs and its row goes; a created agent can follow", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const id = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [firewallAgent(id)] } as never);
    await assert.rejects(removeAdoptedFirewall(org, "u1"), /agent you run behind it/);
    const r = await removeAdoptedFirewall(org, "u1", { withAgents: true });
    assert.equal(r.removedAgents, 1);
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, id) }), undefined, "the agent's row is gone");
    const removing = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    assert.equal(removing.status, "deleting");
    const beat1 = await recordFirewallHeartbeat(removing, { proxy: "active" } as never);
    assert.equal(beat1.command?.action, "agents.unpair");
    assert.equal(beat1.command?.payload.vmId, id);
    await recordFirewallHeartbeat(removing, { proxy: "active", results: [{ command_id: beat1.command!.id, ok: true, status: "done", data: { removed: true } }] } as never);
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, box.id) }), undefined, "the firewall's row is gone");
    const state = await readAdoptionState(org, "owner");
    assert.equal(state.firewall, "none");
    assert.equal(await adoptedFirewallBlocksCreate(org), false, "a created agent can be made");
  });

  await check("a pairing code's expiry is a number within the hour, or nothing; the sweep survives a bad row", async () => {
    const now = Date.now();
    assert.equal(pairCodeExpiry(Math.floor(now / 1000) + 600, now), new Date((Math.floor(now / 1000) + 600) * 1000).toISOString());
    assert.equal(pairCodeExpiry("2026-12-02T14:00:00Z", now), null);
    assert.equal(pairCodeExpiry(Math.floor(now / 1000) + 86_400, now), null);
    assert.equal(pairCodeExpiry(Number.NaN, now), null);
    const org = await freshOrg();
    const bad = cuid();
    await db.insert(vm).values({ id: bad, organizationId: org, name: `bad-${cuid().slice(0, 8)}`, provider: "adopted", status: "creating", role: "openclaw", adoption: { level: "limited", pairingExpiresAt: "not a time" }, createdAt: new Date(now - 3 * 3_600_000) });
    const removed = await sweepUnpairedAgents(new Date(now));
    assert.ok(removed >= 1);
    assert.equal(await db.query.vm.findFirst({ where: eq(vm.id, bad) }), undefined);
  });

  await check("the adopt endpoint is 404 with BYOC off", async () => {
    const before = process.env.BYOC_ENABLED;
    process.env.BYOC_ENABLED = "false";
    try {
      const { POST } = await import("@/app/(vm)/api/vm-agent/adopt/route");
      const res = await POST(new Request("http://x/api/vm-agent/adopt", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
      assert.equal(res.status, 404);
    } finally {
      if (before === undefined) delete process.env.BYOC_ENABLED;
      else process.env.BYOC_ENABLED = before;
    }
  });

  await check("the firewall's address goes only to those who can add an agent", async () => {
    const org = await freshOrg();
    await adoptedBox(org, { confirm: true });
    assert.ok((await readAdoptionState(org, "owner")).pairUrl);
    assert.equal((await readAdoptionState(org, "member")).pairUrl, null);
  });

  await check("an unchecked address is said so and not made the pages address; a large import is not parked", async () => {
    const org = await freshOrg();
    const { code } = await createFirewallAdoptCode(org, null);
    const r = await adoptFirewall(adoptBody(code).body, ip(), new Date(), { ipTrusted: false });
    const a = JSON.parse(r.body.adoption as string) as { vm_id: string; pages_address: string | null };
    assert.equal(a.pages_address, null);
    const row = (await db.query.vm.findFirst({ where: eq(vm.id, a.vm_id) }))!;
    assert.equal(row.pagesAddress, null);
    assert.equal(row.adoption?.seenFromTrusted, false);
    await db.update(vm).set({ adoption: { ...row.adoption!, standalone: true } }).where(eq(vm.id, row.id));
    const big = Array.from({ length: 900 }, (_, i) => ({ name: `r${i}`, match_domain: `d${i}.example`, effect: "allow" as const, ai_policy: "x".repeat(400) }));
    await recordFirewallHeartbeat({ ...row, adoption: { ...row.adoption!, standalone: true } }, { proxy: "active", import: { rules: big } } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, row.id) }))?.adoption?.pendingImport, undefined);
  });

  await check("with BYOC off the adoption tools are on no surface", async () => {
    const { catalog } = await import("@/lib/tools/catalog");
    const names = catalog.map((t) => t.name);
    for (const name of ["adoption_state", "firewall_adopt_code", "firewall_adopt_confirm", "firewall_adopt_reject", "firewall_adopt_remove", "firewall_pages_address", "agents_adopt_code", "agents_adopt_pair_code", "agents_adopt_paired_add"]) {
      assert.ok(!names.includes(name), name);
    }
  });

  await check("removing an adopted agent forgets its yes; a new code waits while a firewall is removed", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const id = `agent_${randomBytes(8).toString("hex")}`;
    await db.update(vm).set({ adoption: { ...box.adoption!, approvedPaired: [id] } }).where(eq(vm.id, box.id));
    await recordFirewallHeartbeat((await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!, { proxy: "active", agents_paired: [firewallAgent(id)] } as never);
    const agent = (await db.query.vm.findFirst({ where: eq(vm.id, id) }))!;
    const { teardownAgentVm } = await import("./vm-teardown");
    await db.update(vm).set({ status: "deleting" }).where(eq(vm.id, id));
    await teardownAgentVm({ ...agent, status: "deleting" }, "u1");
    const fw = await db.query.vm.findFirst({ where: eq(vm.id, box.id) });
    assert.deepEqual(fw?.adoption?.approvedPaired, []);
    const unpair = await db.query.firewallCommand.findFirst({ where: and(eq(firewallCommand.mitmVmId, box.id), eq(firewallCommand.action, "agents.unpair")) });
    assert.equal(unpair?.payload.vmId, id);
    await removeAdoptedFirewall(org, "u1");
    await assert.rejects(createFirewallAdoptCode(org, null), /still being removed/);
  });

  await check("an agent past the included ones is not added without the adopted line's price", async () => {
    const org = await freshOrg();
    await planWith(org, 1);
    const box = await adoptedBox(org, { confirm: true });
    const first = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [firewallAgent(first)] } as never);
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    const w = firewallAgent(`agent_${randomBytes(8).toString("hex")}`);
    await db.update(vm).set({ adoption: { ...fresh.adoption!, waitingPaired: [{ vm_id: w.vm_id, public_key: w.public_key, agent_addr: w.agent_addr, private_ip: w.private_ip, mode: w.mode, paired_at: w.paired_at }] } }).where(eq(vm.id, box.id));
    // Whether the adopted line has a price comes from the billing seam, answered here rather than by
    // whichever Stripe account the box has (the sandbox has the prices since 2026-12-03).
    const real = billing.adoptedAgentPrice;
    billing.adoptedAgentPrice = async () => ({ perAgent: 10, currency: "USD", available: false });
    try {
      await assert.rejects(approvePairedAgents(org), /can't bill/);
      await assert.rejects(createAdoptedAgent(org, null, { name: "Past", slug: `past-${cuid().slice(0, 8)}` }), /can't bill/);
    } finally {
      billing.adoptedAgentPrice = real;
    }
  });

  await check("the pairing URL does not fall back to an unchecked address", async () => {
    assert.equal(pairUrlOf({ pagesAddress: null, adoption: { level: "limited", seenFrom: "203.0.113.9", seenFromTrusted: false } }), null);
    assert.equal(pairUrlOf({ pagesAddress: null, adoption: { level: "limited", seenFrom: "203.0.113.9" } }), "http://203.0.113.9:8801");
  });

  await check("two boxes with no network are not behind each other's firewall", async () => {
    const org = await freshOrg();
    const fw = cuid();
    const agent = cuid();
    await db.insert(vm).values([
      { id: fw, organizationId: org, name: `mitm-${fw.slice(0, 8)}`, provider: "hetzner", status: "running", role: "mitm", ramGb: 4, zone: "eu", serverType: "cx23" },
      { id: agent, organizationId: org, name: `a-${agent.slice(0, 8)}`, provider: "hetzner", status: "running", role: "openclaw", ramGb: 4, zone: "eu", serverType: "cx23" },
    ]);
    assert.equal(await agentBehindFirewall({ id: fw, organizationId: org, hetznerNetworkId: null, provider: "hetzner" }, agent), null);
    await db.update(vm).set({ hetznerNetworkId: 7 }).where(inArray(vm.id, [fw, agent]));
    assert.deepEqual(await agentBehindFirewall({ id: fw, organizationId: org, hetznerNetworkId: 7, provider: "hetzner" }, agent), { id: agent });
  });

  /** A check that pins ADOPTED_RELEASE_VERSION: the pin goes afterwards, also when it failed. */
  async function pinned(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } finally {
      delete process.env.ADOPTED_RELEASE_VERSION;
      forgetAdoptedRelease();
    }
  }

  await check("an older release, or the one installed, is never offered (B3); Already on and a failure's reason show (B6)", () => pinned(async () => {
    const org = await freshOrg();
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    await recordFirewallHeartbeat(box, { proxy: "active", features: ["adopted_update_code"], adopted: { version: "0.15.0", install: "host", updater: true } } as never);
    for (const named of ["0.14.0", "0.15.0"]) {
      process.env.ADOPTED_RELEASE_VERSION = named;
      const view = await runGetFirewallUpdate(org, actor);
      assert.equal(view.available?.state, "current", named);
      assert.equal(view.newerOnly, true);
      await assert.rejects(runStartFirewallUpdate(org, actor), /on 0\.15\.0, the newest release/, named);
      assert.equal(await handoutNextCommand(box.id, new Date()), null, "no code spent");
    }
    process.env.ADOPTED_RELEASE_VERSION = "0.15.1";
    const offered = await runGetFirewallUpdate(org, actor);
    assert.equal(offered.available?.state, "available");
    assert.equal(offered.available?.toVersion, "0.15.1");
    const { changeId } = await runStartFirewallUpdate(org, actor);
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.1", ok: true, status: "applied", message: "Already on 0.15.1.", data: { changeId } }] } as never);
    const already = await runGetFirewallUpdate(org, actor);
    assert.equal(already.outcome?.tone, "info");
    assert.match(already.outcome!.text, /^Already on 0\.15\.1: .*nothing was installed/);
    // A firewall on 0.15.1 says what happened (PR 888, `data.outcome`): believed over the message.
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.1", ok: true, status: "applied", message: "The firewall runs 0.15.1.", data: { outcome: "installed" } }] } as never);
    assert.equal((await runGetFirewallUpdate(org, actor)).outcome?.text, "Updated to 0.15.1.");
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.1", ok: false, status: "failed", message: "0.15.1 is older than the 0.15.2 installed: an update never goes back.", data: { outcome: "failed" } }] } as never);
    const failed = await runGetFirewallUpdate(org, actor);
    assert.equal(failed.outcome?.tone, "bad");
    assert.match(failed.outcome!.text, /an update never goes back/);
  }));

  await check("a firewall on 0.15.0 beats 0.1.0: not shown nor compared as its release; its host's answer is (PR 888)", () => pinned(async () => {
    process.env.ADOPTED_RELEASE_VERSION = "0.15.0";
    const org = await freshOrg();
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    await recordFirewallHeartbeat(box, { proxy: "active", features: ["adopted_update_code"], adopted: { version: "0.1.0", install: "host", updater: true } } as never);
    let fw = await runGetFirewall(org, "owner", { probe: async () => null } as never);
    assert.equal(fw.box?.adopted?.version, null);
    assert.equal((await runGetFirewallUpdate(org, actor)).available?.state, "unknown");
    const fresh = (await db.query.vm.findFirst({ where: eq(vm.id, box.id) }))!;
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.0", ok: true, status: "applied", message: "Already on 0.15.0." }] } as never);
    fw = await runGetFirewall(org, "owner", { probe: async () => null } as never);
    assert.equal(fw.box?.adopted?.version, "0.15.0");
    // Known only from that answer: shown, but Update is not taken away (REVIEW-890 #6, a reinstall by hand).
    const view = await runGetFirewallUpdate(org, actor);
    assert.equal(view.available?.state, "unknown");
    assert.match(view.available!.reason!, /does not report it itself/);
    await runStartFirewallUpdate(org, actor);
    // A later failure keeps the release the answer named.
    await recordFirewallHeartbeat(fresh, { proxy: "active", results: [{ command_id: "adopted.updated:0.15.1", ok: false, status: "failed", message: "bad signature" }] } as never);
    assert.equal((await runGetFirewall(org, "owner", { probe: async () => null } as never)).box?.adopted?.version, "0.15.0");
  }));

  await check("an adopted agent's /status gives its OpenClaw and its release; once current, Update is not offered (B7)", () => pinned(async () => {
    process.env.ADOPTED_RELEASE_VERSION = "0.15.0";
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const actor = { userId: "u1", memberRole: "owner" };
    const id = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", features: ["adopted_update_code"], agents_paired: [firewallAgent(id)] } as never);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, id));
    // Before any update it has not named its release: not claimed to be behind, and Update stays.
    const before = await runGetAgentUpdate(org, id);
    assert.equal(before.available?.state, "unknown");
    assert.equal(before.supported, true);
    const status = (data: Record<string, unknown>) =>
      onAgentCallResult(box, { organizationId: org, payload: { vmId: id, route: "status" }, status: "done", result: { ok: true, status: "done", data } } as never);
    await status({ state: "running", install: { version: "2026.12.1" }, update: { version: "0.15.0", ok: true, message: "Already on 0.15.0." } });
    const row = await db.query.vm.findFirst({ where: eq(vm.id, id) });
    assert.equal(row?.adoption?.openclaw, "2026.12.1");
    assert.equal(row?.adoption?.version, "0.15.0");
    const view = await runGetAgentUpdate(org, id);
    assert.equal(view.available?.state, "current");
    assert.equal(view.outcome?.tone, "info");
    await assert.rejects(runStartUpdate(org, actor, id), /on 0\.15\.0, the newest release/);
  }));

  await check("an agent waiting for its pairing code is not protected nor running normally (B9)", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const paired = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [firewallAgent(paired)] } as never);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, paired));
    const waiting = await createAdoptedAgent(org, null, { name: "Waiting", slug: `waiting-${cuid().slice(0, 8)}` });
    assert.equal((await runGetFirewall(org, "owner", { probe: async () => null } as never)).securedAgents, 1);
    const kill = await runGetKillSwitch(org, "owner");
    assert.equal(kill.agents.find((a) => a.vmId === waiting.vmId)?.pairing, true);
    assert.equal(kill.agents.find((a) => a.vmId === paired)?.pairing, undefined);
  });

  await check("removing a firewall you run leaves no channel active with no agent and no firewall (B9)", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    const box = await adoptedBox(org, { confirm: true });
    const id = `agent_${randomBytes(8).toString("hex")}`;
    await recordFirewallHeartbeat(box, { proxy: "active", agents_paired: [firewallAgent(id)] } as never);
    const channel = cuid();
    await db.insert(channelConnection).values({ id: channel, organizationId: org, vmId: id, type: "telegram", state: "active" });
    await removeAdoptedFirewall(org, "u1", { withAgents: true });
    const after = await db.query.channelConnection.findFirst({ where: eq(channelConnection.id, channel) });
    assert.notEqual(after?.state, "active");
  });

  await check("a created firewall's result named adopted.updated gets no adoption record (REVIEW-890 #3)", async () => {
    const org = await freshOrg();
    const fw = cuid();
    await db.insert(vm).values({ id: fw, organizationId: org, name: `mitm-${fw.slice(0, 8)}`, provider: "hetzner", status: "running", role: "mitm", ramGb: 4, zone: "eu", serverType: "cx23" });
    const box = (await db.query.vm.findFirst({ where: eq(vm.id, fw) }))!;
    await recordFirewallHeartbeat(box, { proxy: "active", results: [{ command_id: "adopted.updated:1.2.3", ok: true, status: "applied", message: "x" }] } as never);
    assert.equal((await db.query.vm.findFirst({ where: eq(vm.id, fw) }))?.adoption, null);
  });

  await check("the pairing commands: another machine in remote mode with sudo; the firewall's own machine gets no code, and none beside install.sh (D5)", async () => {
    const org = await freshOrg();
    await planWith(org, 5);
    await adoptedBox(org, { confirm: true });
    const added = await createAdoptedAgent(org, null, { name: "Where", slug: `where-${cuid().slice(0, 8)}` });
    assert.match(added.command, /^sudo controlclaw connect --mode remote --firewall http:\/\/\S+:8801 --console \S+ --code -$/);
    // The firewall's own machine gets no code; while it has not said how it is installed, no commands.
    const fwId = (await adoptedFirewallOf(org)).id;
    await db.update(vm).set({ adoption: sql`${vm.adoption} - 'install'` }).where(eq(vm.id, fwId));
    const unknown = await renewAgentPairCode(org, added.vmId, null);
    assert.equal(unknown.here.supported, false);
    assert.deepEqual(unknown.here.commands, []);
    await db.update(vm).set({ adoption: sql`coalesce(${vm.adoption}, '{}'::jsonb) || '{"install":"docker"}'::jsonb` }).where(eq(vm.id, fwId));
    const docker = await renewAgentPairCode(org, added.vmId, null);
    assert.equal(docker.here.supported, true);
    // One command, with --console: the agent gets its update unit (F1).
    assert.deepEqual(docker.here.commands, [`sudo controlclaw up --all --console ${consoleUrl()}`]);
    await db.update(vm).set({ adoption: sql`coalesce(${vm.adoption}, '{}'::jsonb) || '{"install":"host"}'::jsonb` }).where(eq(vm.id, fwId));
    const script = await renewAgentPairCode(org, added.vmId, null);
    assert.equal(script.here.supported, false);
    assert.deepEqual(script.here.commands, []);
    assert.equal((await readAdoptionState(org, "owner")).here?.supported, false);
  });

  // Clean up: the organizations cascade to their boxes, codes and commands.
  await db.delete(organization).where(inArray(organization.id, orgs));
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
