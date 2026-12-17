/**
 * A repair started on the firewall's own page (docs/plans/doctor-rescue.md, Phase 1): the console
 * learns of it from the metadata upload, which may create the row, and only for an agent of the
 * firewall's own organization started by someone who may manage Doctor. Also: the firewall's
 * `doctor_keys` makes Doctor available on an agent whose own report lacks `doctor_v1`.
 */
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { doctorSession } from "@/lib/db/schema/doctor";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST } from "../api/vm-agent/doctor/route";
import { decodeJwt } from "jose";
import { runDoctorGet, runDoctorStart, runDoctorStartOnFirewall } from "./doctor.server";
import { llmCredential } from "@/lib/db/schema/llm";
import { firewallCommand } from "@/lib/db/schema/vm";

const keys = generateEd25519Keypair();
const users = { admin: cuid(), plain: cuid() };
let org = "", other = "";

async function main() {
  org = await createThrowawayOrg("doctor-start");
  other = await createThrowawayOrg("doctor-start-other");
  await db.insert(user).values(Object.values(users).map((id) => ({ id, name: "Doctor start test", email: `${id}@example.invalid` })));
  await db.insert(member).values([
    { id: cuid(), organizationId: org, userId: users.admin, role: "admin" },
    { id: cuid(), organizationId: org, userId: users.plain, role: "member" },
  ]);
  const firewallId = cuid(), agentId = cuid(), foreignId = cuid();
  const shared = { provider: "hetzner" as const, status: "running" as const, ramGb: 4, zone: "eu" as const, serverType: "cx23" as const, secured: true };
  await db.insert(vm).values([
    { ...shared, organizationId: org, id: firewallId, name: `ds-fw-${firewallId}`, role: "mitm", vmPublicKey: keys.publicKey, lastSeenAt: new Date(), agentsReach: { at: new Date().toISOString(), agents: {}, doctorKeys: [agentId] } },
    // An agent whose vm-agent never reported `doctor_v1` (or died before it could): only the firewall's report says Doctor reaches it.
    { ...shared, organizationId: org, id: agentId, name: `ds-agent-${agentId}`, role: "openclaw", software: { agent: null, release: null, openclaw: null, features: [] } },
    { ...shared, organizationId: other, id: foreignId, name: `ds-foreign-${foreignId}`, role: "openclaw" },
  ]);

  const view = await runDoctorGet(org, { userId: users.admin, memberRole: "admin" }, agentId);
  assert.equal(view.supported, true, "the firewall's key report makes Doctor available");
  await db.update(vm).set({ agentsReach: { at: new Date().toISOString(), agents: {}, doctorKeys: [] } }).where(eq(vm.id, firewallId));
  assert.equal((await runDoctorGet(org, { userId: users.admin, memberRole: "admin" }, agentId)).supported, false);

  const token = await signJwt({ vmId: firewallId }, keys.privateKey);
  const upload = (body: unknown) =>
    POST(new Request("http://test/api/vm-agent/doctor", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const created = (over: Record<string, unknown> = {}) => ({
    vmId: agentId, cli: "claude", credentialId: "cred-1", model: "claude-sonnet-4-6",
    summary: "Let Claude Code repair the agent with root access using Anthropic API key for up to 2 hours",
    sentVia: "recovery-key", startedBy: users.admin, endsAt: new Date(Date.now() + 7_200_000).toISOString(), ...over,
  });

  // A stale console row for the same agent: the firewall holds one repair per agent, so it is closed.
  const stale = cuid();
  await db.insert(doctorSession).values({ id: stale, organizationId: org, vmId: agentId, firewallVmId: firewallId, cli: "pi", credentialId: "c", model: "m", summary: "old", createdBy: users.admin });

  for (const [why, over] of [
    ["a member who may not manage Doctor", { startedBy: users.plain }],
    ["someone outside the organization", { startedBy: cuid() }],
    ["another organization's agent", { vmId: foreignId }],
  ] as const) {
    const refused = await upload({ sessionId: `fw-${cuid()}`, state: "running", created: created(over) });
    assert.equal(refused.status, 403, why);
    assert.equal(((await refused.json()) as { refused?: boolean }).refused, true, `${why}: the firewall is told to end it`);
  }
  assert.equal((await upload({ sessionId: `fw-${cuid()}`, state: "running", created: { ...created(), problem: "private-problem" } })).status, 400, "no content rides along");

  const id = `fw-${cuid()}`;
  assert.equal((await upload({ sessionId: id, state: "running", created: created() })).status, 200);
  assert.equal((await upload({ sessionId: id, state: "running", created: created() })).status, 200, "a retried upload is idempotent");
  const rows = await db.query.doctorSession.findMany({ where: inArray(doctorSession.id, [id, stale]) });
  const row = rows.find((r) => r.id === id)!;
  assert.equal(row.state, "running");
  assert.equal(row.createdBy, users.admin);
  assert.equal(row.sentVia, "recovery-key");
  assert.equal(row.kind, "repair-agent", "a firewall older than the field names no kind: the target says it");
  // The kind, when named, has to be the repair of that target; a field outside the list is malformed.
  for (const kind of ["repair-firewall", "template-check"]) {
    const refused = await upload({ sessionId: `fw-${cuid()}`, kind, state: "running", created: created() });
    assert.equal(refused.status, 403, `${kind} for an agent`);
    assert.equal(((await refused.json()) as { refused?: boolean }).refused, true);
  }
  assert.equal((await upload({ sessionId: `fw-${cuid()}`, kind: "surgery", state: "running", created: created() })).status, 400);
  // On a row that exists the kind is the console's own: an upload does not change it.
  assert.equal((await upload({ sessionId: id, kind: "repair-agent", state: "running" })).status, 200);
  assert.equal(rows.find((r) => r.id === stale)!.state, "ended");
  const events = await db.query.event.findMany({ where: eq(event.organizationId, org) });
  const kinds = events.map((e) => `${e.type}:${(e.payload as { sessionId?: string }).sessionId}`);
  assert.ok(kinds.includes(`doctor.started:${id}`), "Activity shows the repair started on the firewall");
  assert.ok(kinds.includes(`doctor.ended:${stale}`), "and the row it replaced as ended");
  assert.equal(kinds.filter((k) => k === `doctor.started:${id}`).length, 1, "once, though the upload was retried");
  assert.equal((await upload({ sessionId: id, state: "ended", endReason: "Stopped by the owner." })).status, 200);
  assert.equal((await db.query.doctorSession.findFirst({ where: eq(doctorSession.id, id) }))!.state, "ended");
  // Firewall Doctor (Phase 2): the firewall row is a target of its own, offered only when the firewall says so.
  const admin = { userId: users.admin, memberRole: "admin" };
  assert.equal((await runDoctorGet(org, admin, firewallId)).target, "firewall");
  assert.equal((await runDoctorGet(org, admin, firewallId)).supported, false, "a firewall without doctor_firewall_v1");
  await db.update(vm).set({ access: { at: new Date().toISOString(), open: true, doctorFirewall: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 } as never }).where(eq(vm.id, firewallId));
  assert.equal((await runDoctorGet(org, admin, firewallId)).supported, true);
  const cred = cuid();
  await db.insert(llmCredential).values({ id: cred, organizationId: org, provider: "anthropic", kind: "api_key", state: "active" });
  const base = { cli: "claude" as const, credentialId: cred, model: "claude-sonnet-5-5" };
  await assert.rejects(() => runDoctorStart(org, admin, { ...base, vmId: agentId, preset: "disk" }), /only for a firewall repair/);
  const { sessionId } = await runDoctorStart(org, admin, { ...base, vmId: firewallId, preset: "pages" });
  const queued = await db.query.firewallCommand.findFirst({ where: eq(firewallCommand.action, "doctor.propose"), orderBy: (c, { desc }) => [desc(c.createdAt)] });
  assert.equal((queued!.payload as Record<string, unknown>).preset, "pages");
  assert.equal((queued!.payload as Record<string, unknown>).vmId, firewallId);
  assert.equal((queued!.payload as Record<string, unknown>).kind, "repair-firewall");
  const started = (await db.query.doctorSession.findFirst({ where: eq(doctorSession.id, sessionId) }))!;
  assert.equal(started.vmId, firewallId);
  assert.equal(started.kind, "repair-firewall");
  assert.equal((await runDoctorGet(org, admin, firewallId)).session?.kind, "repair-firewall");
  // A repair of the firewall started on its own page creates its row the same way.
  await db.update(doctorSession).set({ state: "ended" }).where(eq(doctorSession.id, sessionId));
  const fwRow = `fw-${cuid()}`;
  assert.equal((await upload({ sessionId: `fw-${cuid()}`, kind: "repair-agent", state: "running", created: created({ vmId: firewallId }) })).status, 403, "the firewall is not repaired as an agent");
  assert.equal((await upload({ sessionId: fwRow, kind: "repair-firewall", state: "running", created: created({ vmId: firewallId }) })).status, 200);
  const fwStarted = (await db.query.doctorSession.findFirst({ where: eq(doctorSession.id, fwRow) }))!;
  assert.equal(fwStarted.vmId, firewallId);
  assert.equal(fwStarted.kind, "repair-firewall");
  // "Doctor on your firewall" from an agent's Doctor tab: the intent names that agent, to select first, and only this org's.
  await db.update(vm).set({ saasPrivateKey: keys.privateKey, lastSeenAt: new Date(), access: { at: new Date().toISOString(), open: true, doctorFirewall: true, doctorStart: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 } as never }).where(eq(vm.id, firewallId));
  const opener = { ...admin, email: null };
  const claimsOf = (url: string) => decodeJwt(decodeURIComponent(url.split("#i=")[1]!));
  const forAgent = claimsOf((await runDoctorStartOnFirewall(org, opener, agentId)).url);
  assert.equal(forAgent.next, "doctor-start");
  assert.equal(forAgent.vmId, firewallId, "the intent still names the firewall");
  assert.equal(forAgent.doctorAgent, agentId);
  assert.equal(claimsOf((await runDoctorStartOnFirewall(org, opener, firewallId)).url).doctorAgent, firewallId);
  assert.equal(claimsOf((await runDoctorStartOnFirewall(org, opener)).url).doctorAgent, undefined);
  await assert.rejects(() => runDoctorStartOnFirewall(org, opener, foreignId), /Agent not found/);
  await assert.rejects(() => runDoctorStartOnFirewall(org, { ...opener, userId: users.plain, memberRole: "member" }, agentId), /can’t manage/);
  console.log("Doctor start DB tests passed: firewall key report, row creation from the firewall, role and org checks, stale row closed, idempotent retry.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const id of [org, other]) if (id) { await db.delete(event).where(eq(event.organizationId, id)); await deleteThrowawayOrg(id); }
    await db.delete(user).where(inArray(user.id, Object.values(users)));
    await pool.end();
  });
