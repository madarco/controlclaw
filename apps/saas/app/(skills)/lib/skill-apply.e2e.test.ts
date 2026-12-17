/**
 * DB-backed test for installing a skill of the directory on agents that already run
 * (docs/features/skills.md, "Install on agents"): the agents prepare, one code for the ones that
 * are ready, each agent's result, and what is recorded.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(skills)/lib/skill-apply.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq, inArray } from "drizzle-orm";
import { cuid, db, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { agentSkill, orgSkillRate, skillApply } from "@/lib/db/schema/skills";
import { firewallCommand, vm, vmConfig } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { parseBoxSoftware } from "@/app/(vm)/lib/software.schema";
import { GET, POST } from "@/app/(vm)/api/vm-agent/template/route";
import { GET as GET_BUNDLE } from "@/app/(vm)/api/vm-agent/template/bundle/route";
import { deriveRow } from "@/app/(activity)/lib/derive";
import type { SkillFileData } from "./org-skills.schema";
import { deleteOrgSkill, saveOrgSkill } from "./org-skills.server";
import { directorySkillsOn, restoreSkillOnAgent, updatesFor } from "./skill-installs.server";
import { saveOrgNotes } from "@/app/(notes)/lib/org-notes.server";
import { cancelSkillInstall, confirmSkillInstall, onSkillApplyCommandResult, PREPARE_MS, removeSkillFromAgents, skillAgentsView, startSkillInstall } from "./skill-apply.server";

let fails = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await db.delete(orgSkillRate);
    await fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

const OWNER = `test-skapply-owner-${cuid().slice(0, 8)}`;
const FW = cuid();
const A = { id: cuid(), keys: generateEd25519Keypair() };
const B = { id: cuid(), keys: generateEd25519Keypair() };
const OLD = { id: cuid(), keys: generateEd25519Keypair() };
let ORG = "";
let ORG2 = "";
const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const NEW = parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features: ["templates", "templates_code", "skills_start", "skills_apply"] });
const BEFORE = parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features: ["templates", "skills_start"] });
assert.ok(NEW?.features?.includes("skills_apply"), "the console's parser keeps skills_apply");
const CAN = { supported: true, applyCode: true, skillsApply: true, progress: null, at: new Date().toISOString() };
const realFetch = globalThis.fetch;

const text = (path: string, content: string, executable = false): SkillFileData => ({ path, content, executable, encoding: "utf8" });
const md = (name: string, body = "Write plainly.") => `---\nname: ${name}\ndescription: A skill.\n---\n\n${body}\n`;

async function agentCall(as: typeof A, method: "GET" | "POST", body?: unknown, can = "skills_apply") {
  const token = await signJwt({ vmId: as.id }, as.keys.privateKey);
  const response = await (method === "GET" ? GET : POST)(new Request(`http://localhost:3000/api/vm-agent/template?can=${can}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}
async function bundle(as: typeof A, template: string) {
  const token = await signJwt({ vmId: as.id }, as.keys.privateKey);
  const response = await GET_BUNDLE(new Request(`http://localhost:3000/api/vm-agent/template/bundle?template=${encodeURIComponent(template)}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: response.status, body: (await response.json().catch(() => null)) as { hash?: string; skill?: { name?: string } } | null };
}
const applyOf = async (id: string) => (await db.select().from(skillApply).where(eq(skillApply.id, id)))[0]!;
const commands = (action?: string) => db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), ...(action ? [eq(firewallCommand.action, action)] : []))).orderBy(desc(firewallCommand.createdAt));
/** The firewall's answer to the last command of that kind. */
async function answer(action: "apply.propose" | "apply.confirm", result: { ok: boolean; status: string; message?: string; data?: Record<string, unknown> }, from = { id: FW, organizationId: ORG }) {
  const [row] = await commands(action);
  assert.ok(row, `no ${action} was sent`);
  await db.update(firewallCommand).set({ status: "done" as never, result: result as never }).where(eq(firewallCommand.id, row.id));
  await onSkillApplyCommandResult(from, { ...row, result: result as never });
  return row;
}
const prepared = (as: typeof A, id: string) => agentCall(as, "POST", { kind: "skills", requestId: id, prepared: true, skills: [] });
const installed = (as: typeof A, id: string, payload: string, status: "changed" | "failed" = "changed", message = "changed") =>
  agentCall(as, "POST", { kind: "skills", requestId: id, skills: [{ payload, report: { result: status, steps: [{ id: "install-skill", kind: "openclaw.skill", status: message === "kept as it is" ? "ok" : status, message }], needs: [] } }] });
async function wipe() {
  await db.delete(agentSkill).where(eq(agentSkill.organizationId, ORG));
  await db.delete(skillApply).where(eq(skillApply.organizationId, ORG));
  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, FW));
  await db.delete(event).where(eq(event.organizationId, ORG));
  await db.update(vm).set({ status: "running", lastSeenAt: new Date(), updateState: CAN as never }).where(eq(vm.id, FW));
  await db.update(vm).set({ status: "running" }).where(eq(vm.id, B.id));
}
const SENT = (over: Record<string, unknown> = {}) => ({ ok: true, status: "awaiting_code", data: { kind: "skill", summary: 'Install the skill "house-style" (files abc) on 2 agents', sentVia: "telegram:Olga", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), attemptsLeft: 5, ...over } });

async function main() {
  ORG = await createThrowawayOrg("skills-apply");
  ORG2 = await createThrowawayOrg("skills-apply-other");
  await db.insert(user).values({ id: OWNER, name: "Olga Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-skap-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), updateState: CAN as never, ...box },
    { id: A.id, organizationId: ORG, name: `skap-a-${A.id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: A.keys.publicKey, software: NEW, ...box },
    { id: B.id, organizationId: ORG, name: `skap-b-${B.id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: B.keys.publicKey, software: NEW, ...box },
    { id: OLD.id, organizationId: ORG, name: `skap-old-${OLD.id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", vmPublicKey: OLD.keys.publicKey, software: BEFORE, ...box },
  ]);
  await db.insert(vmConfig).values([A, B, OLD].map((x, i) => ({ id: cuid(), vmId: x.id, metadata: { displayName: ["Atlas", "Boris", "Olden"][i], channels: [] } })));
  // Nothing in this test reaches a box: an agent is woken with a call that goes nowhere.
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;

  const saved = await saveOrgSkill(owner(), { files: [text("SKILL.md", md("house-style")), text("scripts/check.sh", "#!/bin/sh\necho ok\n", true)] });
  assert.ok(saved.ok);
  const SKILL = saved.id;
  const view = (now = new Date()) => skillAgentsView(ORG, "owner", SKILL, now);
  const stateOf = async (id: string) => Object.fromEntries(Object.entries((await applyOf(id)).install!.agents).map(([vmId, a]) => [vmId === A.id ? "A" : vmId === B.id ? "B" : "?", a.state + (a.why ? `:${a.why}` : "")]));

  await check("who may start one, and on which agents: said before anything is asked of an agent", async () => {
    await wipe();
    await assert.rejects(() => startSkillInstall({ ...owner(), memberRole: "member" }, { skillId: SKILL, vmIds: [A.id] }), /Only owners and admins/);
    await assert.rejects(() => startSkillInstall({ ...owner(), organizationId: ORG2 }, { skillId: SKILL, vmIds: [A.id] }), /isn’t in your organization’s directory/);
    await assert.rejects(() => startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, OLD.id] }), /Update skap-old-.* first: its software cannot install a skill with a confirmation code yet/);
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, B.id));
    await assert.rejects(() => startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] }), /is not running/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, B.id));
    await db.update(vm).set({ updateState: { ...CAN, applyCode: false } as never }).where(eq(vm.id, FW));
    await assert.rejects(() => startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] }), /Update your firewall first/);
    assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
    const v = await view();
    assert.deepEqual([v.codeHow, v.agents.map((a) => [a.name, a.can])], ["firewall-old", [["Atlas", "ok"], ["Boris", "ok"], ["Olden", "old-software"]]]);
    assert.equal((await skillAgentsView(ORG, "member", SKILL)).canManage, false);
    // A firewall that sends a template's code and says nothing about skills: the same answer, before anything is asked.
    await db.update(vm).set({ updateState: { ...CAN, skillsApply: undefined } as never }).where(eq(vm.id, FW));
    await assert.rejects(() => startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] }), /Update your firewall first.*installing a skill/);
    assert.equal((await view()).codeHow, "firewall-old");
    assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
  });

  await check("one agent does not take its ticket: the others install, and that agent is the one reported", async () => {
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    await prepared(A, applyId);
    await prepared(B, applyId);
    await answer("apply.propose", SENT());
    await confirmSkillInstall(owner(), { applyId, code: "424242" });
    // The firewall gave Atlas its ticket; Boris refused its own.
    await answer("apply.confirm", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id], refused: [B.id], tofu: false } });
    const row = await applyOf(applyId);
    assert.deepEqual([row.status, row.install?.phase, row.install?.error ?? null, await stateOf(applyId)], ["live", "installing", null, { A: "installing", B: "failed:refused" }]);
    await installed(A, applyId, (await agentCall(A, "GET")).body!.install ? ((await agentCall(A, "GET")).body!.install as { payload: string }).payload : "");
    const done = await applyOf(applyId);
    assert.deepEqual([done.status, done.install?.phase, await stateOf(applyId)], ["done", "done", { A: "installed", B: "failed:refused" }]);
    const shown = (await view()).install!;
    assert.deepEqual(shown.agents.map((x) => [x.name, x.state, x.why]), [["Atlas", "installed", null], ["Boris", "failed", "the agent didn’t take the confirmation"]]);
    assert.deepEqual((await db.select({ vmId: agentSkill.vmId }).from(agentSkill).where(eq(agentSkill.organizationId, ORG))).map((r) => r.vmId), [A.id]);
    // Boris had taken its ticket after all (the firewall's call to it timed out), and installs: its
    // report counts, also now that the install is over. A report that it could not is not news.
    const payload = `sks-${done.skills[0]!.versionId}`;
    // It is still handed the install and its files, so an agent that holds the ticket can use it; Atlas, which is done, is not.
    assert.equal(((await agentCall(B, "GET")).body!.install as { id: string } | undefined)?.id, applyId);
    assert.equal((await bundle(B, payload)).status, 200);
    assert.equal((await agentCall(A, "GET")).body!.install, undefined);
    await agentCall(B, "POST", { kind: "skills", requestId: applyId, skills: [{ payload, broken: true }] });
    assert.deepEqual(await stateOf(applyId), { A: "installed", B: "failed:refused" });
    await installed(B, applyId, payload);
    assert.deepEqual([(await applyOf(applyId)).status, await stateOf(applyId)], ["done", { A: "installed", B: "installed" }]);
    assert.equal((await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG))).length, 2);
    assert.equal((await agentCall(B, "GET")).body!.install, undefined);
    // Atlas, which was never refused, is not heard twice about an install that is over.
    await installed(A, applyId, payload, "failed");
    assert.deepEqual(await stateOf(applyId), { A: "installed", B: "installed" });
  });

  await check("an update started from one agent's page leaves an install that is open for other agents", async () => {
    await wipe();
    const open = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    await assert.rejects(() => startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id], leaveOthers: true }), /on other agents is waiting for its code/);
    assert.equal((await applyOf(open.applyId)).status, "live");
    // From the skill's own page the same start takes its place, as before.
    const again = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    assert.deepEqual([(await applyOf(open.applyId)).status, (await applyOf(again.applyId)).status], ["cancelled", "live"]);
    // And from the agent's page, an install that is this agent's alone is its own to start again.
    const mine = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id], leaveOthers: true });
    assert.deepEqual([(await applyOf(again.applyId)).status, (await applyOf(mine.applyId)).status], ["cancelled", "live"]);
  });

  await check("a start that is refused ends nothing: the earlier install of the same skill is still waiting for its code", async () => {
    await wipe();
    const other = await saveOrgSkill(owner(), { files: [text("SKILL.md", md("fourth-skill"))] });
    assert.ok(other.ok);
    const first = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    await prepared(A, first.applyId);
    await answer("apply.propose", SENT());
    const held = await startSkillInstall(owner(), { skillId: other.id, vmIds: [B.id] });
    // The same skill again, for Atlas and for Boris, who is in the other install: refused, and Atlas's code still stands.
    await assert.rejects(() => startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] }), /skap-b-.* is in another install/);
    assert.deepEqual([(await applyOf(first.applyId)).status, (await applyOf(first.applyId)).install?.phase, (await applyOf(held.applyId)).status], ["live", "awaiting_code", "live"]);
    assert.equal((await commands("apply.cancel")).length, 0);
    // For Atlas alone it takes the earlier one's place.
    const second = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    assert.deepEqual([(await applyOf(first.applyId)).status, (await applyOf(second.applyId)).status], ["cancelled", "live"]);
  });

  await check("two starts at the same moment for one agent: one install, and the other is told the agent is taken", async () => {
    await wipe();
    const other = await saveOrgSkill(owner(), { files: [text("SKILL.md", md("third-skill"))] });
    assert.ok(other.ok);
    const both = await Promise.allSettled([startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] }), startSkillInstall(owner(), { skillId: other.id, vmIds: [B.id] })]);
    assert.deepEqual(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.match(String((both.find((r) => r.status === "rejected") as PromiseRejectedResult).reason?.message), /skap-b-.* is in another install that is not over yet/);
    const open = await db.select().from(skillApply).where(and(eq(skillApply.organizationId, ORG), eq(skillApply.status, "live")));
    assert.equal(open.filter((o) => o.vmIds.includes(B.id)).length, 1);
  });

  await check("a member's read of the page changes nothing: an install that is past its time is left for the agents and the owners", async () => {
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    await prepared(A, applyId);
    await db.update(skillApply).set({ createdAt: new Date(Date.now() - 4 * 60_000) }).where(eq(skillApply.id, applyId));
    const before = await applyOf(applyId);
    const seen = await skillAgentsView(ORG, "member", SKILL);
    assert.deepEqual([seen.canManage, seen.install?.phase], [false, "preparing"]);
    const after = await applyOf(applyId);
    assert.deepEqual([after.install, after.updatedAt.getTime()], [before.install, before.updatedAt.getTime()]);
    assert.equal((await db.select().from(firewallCommand).where(eq(firewallCommand.organizationId, ORG))).length, 0);
    // An owner's read moves it on: Boris never answered, and the code is asked for the one that did.
    assert.deepEqual([(await view()).install?.phase, await stateOf(applyId)], ["sending", { A: "prepared", B: "no-answer" }]);
  });

  let APPLY = "";
  let PAYLOAD = "";
  await check("the agents are asked to prepare, and each is handed the files only while it is part of the install", async () => {
    await wipe();
    ({ applyId: APPLY } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] }));
    assert.deepEqual([(await applyOf(APPLY)).install?.phase, await stateOf(APPLY)], ["preparing", { A: "asked", B: "asked" }]);
    const asked = (await agentCall(A, "GET")).body!.install as { id: string; payload: string; hash: string };
    assert.equal(asked.id, APPLY);
    PAYLOAD = asked.payload;
    assert.match(PAYLOAD, /^sks-/);
    // An agent that is not part of it is told nothing and handed nothing.
    assert.equal((await agentCall(OLD, "GET")).body!.install, undefined);
    assert.equal((await bundle(OLD, PAYLOAD)).status, 404);
    const files = await bundle(A, PAYLOAD);
    assert.deepEqual([files.status, files.body?.hash, files.body?.skill?.name], [200, asked.hash, "house-style"]);
    // No code is asked for until every agent has answered.
    assert.equal((await prepared(A, APPLY)).status, 200);
    assert.deepEqual([(await applyOf(APPLY)).install?.phase, await stateOf(APPLY), (await commands("apply.propose")).length], ["preparing", { A: "prepared", B: "asked" }, 0]);
    await prepared(B, APPLY);
    const [propose] = await commands("apply.propose");
    assert.deepEqual([(await applyOf(APPLY)).install?.phase, (propose?.payload as { changeId: string }).changeId, [...(propose?.payload as { agents: Array<{ vmId: string; ref: string }> }).agents].sort((x, y) => x.vmId.localeCompare(y.vmId))], ["sending", APPLY, [{ vmId: A.id, ref: APPLY }, { vmId: B.id, ref: APPLY }].sort((x, y) => x.vmId.localeCompare(y.vmId))]);
    // Nothing is recorded as installed, and an agent that says it installed without a ticket is not believed.
    await installed(A, APPLY, PAYLOAD);
    assert.deepEqual([(await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG))).length, await stateOf(APPLY)], [0, { A: "prepared", B: "prepared" }]);
  });

  await check("one code for the list: a wrong one counts down, the right one hands out tickets, and each agent's result is its own", async () => {
    await answer("apply.propose", SENT());
    let v = await view();
    assert.deepEqual([v.install?.phase, v.install?.sentVia, v.install?.attemptsLeft, v.install?.summary], ["awaiting_code", "telegram:Olga", 5, 'Install the skill "house-style" (files abc) on 2 agents']);
    await confirmSkillInstall(owner(), { applyId: APPLY, code: "000000" });
    assert.equal((await applyOf(APPLY)).install?.phase, "checking");
    await assert.rejects(() => confirmSkillInstall(owner(), { applyId: APPLY, code: "111111" }), /No code is waiting|already being checked/);
    await answer("apply.confirm", { ok: false, status: "invalid_code", message: "Wrong code.", data: { attemptsLeft: 4 } });
    v = await view();
    assert.deepEqual([v.install?.phase, v.install?.attemptsLeft], ["awaiting_code", 4]);
    await confirmSkillInstall(owner(), { applyId: APPLY, code: "424242" });
    const [confirm] = await commands("apply.confirm");
    assert.equal((confirm!.payload as { changeId: string }).changeId, APPLY);
    await answer("apply.confirm", { ok: true, status: "applied", data: { kind: "skill", hash: (await applyOf(APPLY)).payloadHash, vmIds: [A.id, B.id], tofu: false } });
    assert.deepEqual([(await applyOf(APPLY)).install?.phase, await stateOf(APPLY)], ["installing", { A: "installing", B: "installing" }]);
    // Still handed the files, to install them now.
    assert.equal((await bundle(A, PAYLOAD)).status, 200);
    await installed(A, APPLY, PAYLOAD);
    assert.equal((await applyOf(APPLY)).status, "live");
    await installed(B, APPLY, PAYLOAD, "failed", "could not be applied");
    const done = await applyOf(APPLY);
    assert.deepEqual([done.status, done.install?.phase, await stateOf(APPLY)], ["done", "done", { A: "installed", B: "failed:install" }]);
    // Recorded for the agent that installed it, and for no other.
    assert.deepEqual((await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG))).map((r) => [r.vmId === A.id, r.name, r.state, r.applyId === APPLY]), [[true, "house-style", "installed", true]]);
    v = await view();
    assert.deepEqual(v.install?.agents.map((a) => [a.name, a.state, a.why]), [["Atlas", "installed", null], ["Boris", "failed", "the agent couldn’t install it"]]);
    assert.deepEqual(v.agents.map((a) => [a.name, a.has, a.can]), [["Atlas", "this", "has-it"], ["Boris", "none", "ok"], ["Olden", "none", "old-software"]]);
    // Over: the files are no longer handed out, and the agents are asked nothing more.
    assert.equal((await bundle(B, PAYLOAD)).status, 404);
    assert.equal((await agentCall(B, "GET")).body!.install, undefined);
    const [row] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.installed")));
    assert.match(deriveRow(row as never)?.message ?? "", /^Installed the skill house-style on skap-a-/);
  });

  await check("an agent that does not answer is left out, and the code is asked for the ones that are ready", async () => {
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    await prepared(A, applyId);
    assert.equal((await commands("apply.propose")).length, 0);
    // Three minutes on: the firewall has checked in meanwhile, as it does every few seconds.
    const later = new Date(Date.now() + PREPARE_MS + 5000);
    await db.update(vm).set({ lastSeenAt: later }).where(eq(vm.id, FW));
    await view(later);
    const [propose] = await commands("apply.propose");
    assert.deepEqual([await stateOf(applyId), propose?.payload], [{ A: "prepared", B: "no-answer" }, { changeId: applyId, agents: [{ vmId: A.id, ref: applyId }] }]);
    // It answers late: not taken, the code is not for it.
    await prepared(B, applyId);
    assert.deepEqual(await stateOf(applyId), { A: "prepared", B: "no-answer" });
    // Nobody answers at all: over, and said.
    await wipe();
    const none = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    const v = await view(new Date(Date.now() + PREPARE_MS + 5000));
    assert.deepEqual([v.install?.phase, v.install?.error, (await applyOf(none.applyId)).status], ["failed", "None of the agents could get the skill ready. Nothing was installed.", "done"]);
  });

  await check("an agent that cannot get the files ready says so, and is not waited for", async () => {
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    await agentCall(A, "POST", { kind: "skills", requestId: applyId, skills: [{ payload: PAYLOAD, broken: true }] });
    await prepared(B, applyId);
    const [propose] = await commands("apply.propose");
    assert.deepEqual([await stateOf(applyId), (propose?.payload as { agents: unknown[] }).agents], [{ A: "failed:broken", B: "prepared" }, [{ vmId: B.id, ref: applyId }]]);
  });

  await check("nobody approved on a channel: it goes through with no code, and that is recorded and said", async () => {
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    await prepared(A, applyId);
    await answer("apply.propose", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id], tofu: true } });
    assert.deepEqual([(await applyOf(applyId)).install?.phase, (await applyOf(applyId)).install?.noCode, await stateOf(applyId)], ["installing", true, { A: "installing" }]);
    await installed(A, applyId, PAYLOAD);
    assert.deepEqual([await stateOf(applyId), (await view()).install?.noCode], [{ A: "installed" }, true]);
    const [row] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.installed")));
    assert.match(deriveRow(row as never)?.message ?? "", /No confirmation code was asked: nobody is approved on a channel$/);
  });

  await check("an agent that kept the copy it had: said as that, and the console holds no new version for it", async () => {
    await wipe();
    // The console holds version 1 for Atlas, which changed its copy; an update whose overwrite was not confirmed leaves it.
    await db.insert(agentSkill).values({ id: cuid(), organizationId: ORG, vmId: A.id, kind: "skill", name: "house-style", source: "organization", skillId: SKILL, versionId: null, hash: "a".repeat(64), state: "installed" });
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    await prepared(A, applyId);
    await answer("apply.propose", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id], tofu: true } });
    await installed(A, applyId, PAYLOAD, "changed", "kept as it is");
    assert.deepEqual([(await applyOf(applyId)).status, await stateOf(applyId)], ["done", { A: "kept" }]);
    const [row] = await db.select().from(agentSkill).where(eq(agentSkill.vmId, A.id));
    assert.deepEqual([row?.hash, row?.versionId], ["a".repeat(64), null]);
    assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.installed")))).length, 0);
    assert.equal((await view()).install!.agents[0]!.state, "kept");
  });

  await check("what the firewall says that is not a yes: refused, expired, too many wrong codes, or about something else", async () => {
    for (const [result, says] of [
      [{ ok: false, status: "failed", message: "Too many confirmation codes were asked for this agent in a short time. Wait ten minutes and try again." }, /Too many confirmation codes/],
      [{ ok: true, status: "awaiting_code", data: { kind: "template", summary: "Apply something else" } }, /something other than this skill/],
      [{ ok: true, status: "awaiting_code", data: { kind: "skill", hash: "f".repeat(64) } }, /have different files from this version/],
    ] as const) {
      await wipe();
      const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
      await prepared(A, applyId);
      await answer("apply.propose", result as never);
      const a = await applyOf(applyId);
      assert.deepEqual([a.status, a.install?.phase], ["done", "failed"]);
      assert.match(a.install?.error ?? "", says);
      assert.equal((await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG))).length, 0);
    }
    for (const [result, says] of [
      [{ ok: false, status: "expired", message: "Nothing is waiting for a code, or the code expired." }, /The code expired/],
      [{ ok: false, status: "invalid_code", data: { attemptsLeft: 0 } }, /Too many wrong codes/],
    ] as const) {
      await wipe();
      const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
      await prepared(A, applyId);
      await answer("apply.propose", SENT());
      await confirmSkillInstall(owner(), { applyId, code: "000000" });
      await answer("apply.confirm", result as never);
      assert.match((await applyOf(applyId)).install?.error ?? "", says);
    }
    // An answer from another organization's firewall, or for a change that is not an install, changes nothing.
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    await prepared(A, applyId);
    await answer("apply.propose", SENT(), { id: FW, organizationId: ORG2 });
    assert.equal((await applyOf(applyId)).install?.phase, "sending");
  });

  await check("Cancel drops the code and installs nothing; a new install ends the one before", async () => {
    await wipe();
    const first = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    await prepared(A, first.applyId);
    await answer("apply.propose", SENT());
    await cancelSkillInstall(owner(), { applyId: first.applyId });
    assert.deepEqual([(await applyOf(first.applyId)).status, (await commands("apply.cancel")).length], ["cancelled", 1]);
    // The firewall's late yes for the cancelled one hands out nothing here.
    await db.update(firewallCommand).set({ status: "done" as never }).where(eq(firewallCommand.mitmVmId, FW));
    const second = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    const third = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    assert.deepEqual([(await applyOf(second.applyId)).status, (await applyOf(third.applyId)).status], ["cancelled", "live"]);
    assert.equal(((await agentCall(A, "GET")).body!.install as { id: string }).id, third.applyId);
    await assert.rejects(() => confirmSkillInstall(owner(), { applyId: second.applyId, code: "424242" }), /No code is waiting/);
  });

  await check("an agent whose ticket arrived before this server heard the code was right: its result counts, and is kept", async () => {
    await wipe();
    const { applyId } = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    await prepared(A, applyId);
    await prepared(B, applyId);
    await answer("apply.propose", SENT());
    await confirmSkillInstall(owner(), { applyId, code: "424242" });
    // The firewall has handed out the tickets; its answer has not reached this server yet. Atlas installs and reports.
    assert.equal((await installed(A, applyId, PAYLOAD)).status, 200);
    assert.deepEqual([(await applyOf(applyId)).install?.phase, await stateOf(applyId)], ["checking", { A: "installed", B: "prepared" }]);
    await answer("apply.confirm", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id, B.id], tofu: false } });
    assert.deepEqual([(await applyOf(applyId)).install?.phase, await stateOf(applyId)], ["installing", { A: "installed", B: "installing" }]);
    await installed(B, applyId, PAYLOAD);
    assert.deepEqual([(await applyOf(applyId)).status, (await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG))).length], ["done", 2]);
  });

  await check("an agent is in one install at a time, and an install whose agent never reports ends by itself", async () => {
    await wipe();
    const other = await saveOrgSkill(owner(), { files: [text("SKILL.md", md("second-skill"))] });
    assert.ok(other.ok);
    const first = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    // Another skill for the same agent while that one is open: refused, by name. Another agent is free.
    await assert.rejects(() => startSkillInstall(owner(), { skillId: other.id, vmIds: [A.id, B.id] }), /skap-a-.* is in another install that is not over yet/);
    const second = await startSkillInstall(owner(), { skillId: other.id, vmIds: [B.id] });
    assert.equal(((await agentCall(A, "GET")).body!.install as { id: string }).id, first.applyId);
    assert.equal(((await agentCall(B, "GET")).body!.install as { id: string }).id, second.applyId);
    // Atlas gets its ticket and never reports. Nobody has the skill's page open.
    await prepared(A, first.applyId);
    await answer("apply.propose", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id], tofu: true } });
    assert.deepEqual(await stateOf(first.applyId), { A: "installing" });
    await db.update(skillApply).set({ updatedAt: new Date(Date.now() - 21 * 60_000) }).where(eq(skillApply.id, first.applyId));
    // Its next poll ends it, and it is no longer asked to install it.
    assert.equal((await agentCall(A, "GET")).body!.install, undefined);
    const ended = await applyOf(first.applyId);
    assert.deepEqual([ended.status, ended.install?.phase, await stateOf(first.applyId)], ["done", "done", { A: "failed:no-report" }]);
    // And so does the start of another install for that agent.
    await db.update(skillApply).set({ status: "live", install: { phase: "installing", agents: { [A.id]: { state: "installing", at: new Date().toISOString() } } }, updatedAt: new Date(Date.now() - 21 * 60_000) }).where(eq(skillApply.id, first.applyId));
    await cancelSkillInstall(owner(), { applyId: second.applyId });
    const third = await startSkillInstall(owner(), { skillId: other.id, vmIds: [A.id] });
    assert.equal(((await agentCall(A, "GET")).body!.install as { id: string }).id, third.applyId);
  });

  await check("Remove from agents: each agent's own answer, and no code", async () => {
    await wipe();
    await db.insert(agentSkill).values({ id: cuid(), organizationId: ORG, vmId: A.id, kind: "skill", name: "house-style", source: "organization", skillId: SKILL, versionId: null, hash: "a".repeat(64), state: "installed" });
    await assert.rejects(() => removeSkillFromAgents({ ...owner(), memberRole: "member" }, { skillId: SKILL, vmIds: [A.id] }), /Only owners and admins/);
    const out = await removeSkillFromAgents(owner(), { skillId: SKILL, vmIds: [A.id, B.id] });
    // The agent did not answer (nothing here reaches a box), and the other never had it: both said, neither removed.
    assert.deepEqual(out.map((o) => [o.vmId === A.id ? "A" : "B", o.result]), [["A", "failed"], ["B", "failed"]]);
    assert.match(out[1]!.message ?? "", /Only a skill installed from your organization’s skills can be removed here/);
    assert.equal((await commands()).length, 0);
  });

  await check("a newer version and a put back: the agent's page is told which version to update to; a put back names the recorded version and needs no code", async () => {
    await wipe();
    // Atlas gets version 1 through an install.
    const first = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
    const v1 = ((await agentCall(A, "GET")).body!.install as { payload: string; hash: string });
    await prepared(A, first.applyId);
    await answer("apply.propose", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id], tofu: true } });
    await installed(A, first.applyId, v1.payload);
    assert.deepEqual(await updatesFor(A.id, "skill"), {});
    // The files are handed to it again for a put back: the version on record, and no other agent's.
    assert.deepEqual([(await bundle(A, v1.payload)).status, (await bundle(B, v1.payload)).status], [200, 404]);
    // A put back: asked of the agent with the recorded hash and that version's id; its answer is what is said.
    await db.update(vm).set({ saasPrivateKey: generateEd25519Keypair().privateKey }).where(eq(vm.id, A.id));
    const quiet = globalThis.fetch;
    const asked: Array<{ url: string; body: unknown }> = [];
    let answerWith = { status: 200, body: { ok: true, restored: true } as unknown };
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      asked.push({ url: String(url instanceof Request ? url.url : url), body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(JSON.stringify(answerWith.body), { status: answerWith.status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      await assert.rejects(() => restoreSkillOnAgent({ ...owner(), memberRole: "member" }, { vmId: A.id, name: "house-style" }), /Only owners and admins/);
      await assert.rejects(() => restoreSkillOnAgent(owner(), { vmId: B.id, name: "house-style" }), /Only a skill installed from your organization’s skills/);
      assert.equal(asked.length, 0);
      assert.deepEqual(await restoreSkillOnAgent(owner(), { vmId: A.id, name: "house-style" }), { restored: true });
      assert.ok(asked[0]!.url.endsWith("/skills/restore"));
      assert.deepEqual(asked[0]!.body, { name: "house-style", expectedHash: v1.hash, payload: v1.payload });
      assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.restored")))).length, 1);
      // No code was asked for it: the firewall heard nothing new.
      assert.equal((await commands("apply.propose")).length, 1);
      // The agent's own record does not name that version, or its software is older.
      answerWith = { status: 409, body: { error: "not that version" } };
      await assert.rejects(() => restoreSkillOnAgent(owner(), { vmId: A.id, name: "house-style" }), /its record of the skill no longer matches this version/);
      answerWith = { status: 404, body: { error: "Not found" } };
      await assert.rejects(() => restoreSkillOnAgent(owner(), { vmId: A.id, name: "house-style" }), /Update this agent first/);
    } finally {
      globalThis.fetch = quiet;
    }
    // The organization saves version 2: the agent's page is told, and the files of version 1 are still its to put back.
    const next = await saveOrgSkill(owner(), { id: SKILL, files: [text("SKILL.md", md("house-style", "Write plainly. Short sentences."))] });
    assert.ok(next.ok);
    try {
      assert.deepEqual(await updatesFor(A.id, "skill"), { "house-style": { skillId: SKILL, has: next.version - 1, latest: next.version } });
      assert.equal((await bundle(A, v1.payload)).status, 200);
      assert.deepEqual((await view()).agents.map((a) => [a.name, a.has]).slice(0, 2), [["Atlas", "older"], ["Boris", "none"]]);
      // An update is an install of the current version: another payload, asked of the agent with a code like any other.
      const second = await startSkillInstall(owner(), { skillId: SKILL, vmIds: [A.id] });
      const v2 = ((await agentCall(A, "GET")).body!.install as { payload: string; hash: string });
      assert.notEqual(v2.payload, v1.payload);
      await prepared(A, second.applyId);
      await answer("apply.propose", { ok: true, status: "applied", data: { kind: "skill", vmIds: [A.id], tofu: true } });
      await installed(A, second.applyId, v2.payload);
      assert.deepEqual(await updatesFor(A.id, "skill"), {});
      // Version 1 is no longer what this agent has: not handed out to it again.
      assert.equal((await bundle(A, v1.payload)).status, 404);
    } finally {
      await db.update(vm).set({ saasPrivateKey: null }).where(eq(vm.id, A.id));
    }
  });

  await check("an agent that changed its copy: asked only through a firewall that can say so; no put back while an install waits, and none for a deleted skill", async () => {
    await wipe();
    const mine = await saveOrgSkill(owner(), { files: [text("SKILL.md", md("fifth-skill"))] });
    assert.ok(mine.ok);
    // The firewall here sends a skill's code and says nothing about overwrites.
    const first = await startSkillInstall(owner(), { skillId: mine.id, vmIds: [A.id, B.id] });
    await prepared(B, first.applyId);
    await agentCall(A, "POST", { kind: "skills", requestId: first.applyId, prepared: true, changed: true, skills: [] });
    const refused = await applyOf(first.applyId);
    assert.deepEqual([refused.status, refused.install?.phase, /^Update your firewall first.*an agent changed its copy of this skill.*Nothing was installed\.$/.test(refused.install?.error ?? "")], ["done", "failed", true]);
    assert.equal((await commands("apply.propose")).length, 0);
    // One that does: the code is asked, and the page says whose changes go.
    await db.update(vm).set({ updateState: { ...CAN, applyOverwrite: true } as never }).where(eq(vm.id, FW));
    const second = await startSkillInstall(owner(), { skillId: mine.id, vmIds: [A.id, B.id] });
    await prepared(B, second.applyId);
    await agentCall(A, "POST", { kind: "skills", requestId: second.applyId, prepared: true, changed: true, skills: [] });
    assert.equal((await applyOf(second.applyId)).install?.phase, "sending");
    assert.equal((await commands("apply.propose")).length, 1);
    const shown = (await skillAgentsView(ORG, "owner", mine.id)).install!.agents;
    assert.deepEqual(shown.map((x) => [x.name, x.why]), [["Atlas", "its own changes will be overwritten"], ["Boris", null]]);
    // A put back on an agent that is in an install: refused before the agent is asked.
    await db.insert(agentSkill).values({ id: cuid(), organizationId: ORG, vmId: A.id, kind: "skill", name: "fifth-skill", source: "organization", skillId: mine.id, versionId: (await applyOf(second.applyId)).skills[0]!.versionId, hash: (await applyOf(second.applyId)).skills[0]!.hash, state: "installed" });
    await assert.rejects(() => restoreSkillOnAgent(owner(), { vmId: A.id, name: "fifth-skill" }), /An install is waiting on this agent/);
    await cancelSkillInstall(owner(), { applyId: second.applyId });
    // The skill is deleted from the directory: no put back, and it is said why.
    await deleteOrgSkill(owner(), mine.id);
    await assert.rejects(() => restoreSkillOnAgent(owner(), { vmId: A.id, name: "fifth-skill" }), /was deleted from your organization's skills/);
    assert.equal((await directorySkillsOn(A.id))["fifth-skill"]?.deleted, true);
  });

  await check("a set of shared notes goes the same way: its own agent and firewall features, its own payload, one code, a notes row", async () => {
    await wipe();
    const set = await saveOrgNotes(owner(), { name: "handbook", title: "Handbook", files: [{ path: "index.md", content: "# Handbook\n" }, { path: "leave.md", content: "Leave.\n" }], always: "index.md" });
    assert.ok(set.ok);
    // The agents here take a skill with a ticket, and say nothing about notes: said by name, nothing asked.
    await assert.rejects(() => startSkillInstall(owner(), { skillId: set.id, vmIds: [A.id] }), /Update skap-a-.* first: its software cannot install shared notes with a confirmation code yet/);
    assert.deepEqual((await skillAgentsView(ORG, "owner", set.id)).agents.map((a) => a.can), ["old-software", "old-software", "old-software"]);
    const NOTES_SW = parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features: ["templates", "templates_code", "skills_start", "skills_apply", "notes_start", "notes_apply"] });
    await db.update(vm).set({ software: NOTES_SW }).where(inArray(vm.id, [A.id, B.id]));
    try {
      // A firewall that sends a skill's code and says nothing about notes.
      await assert.rejects(() => startSkillInstall(owner(), { skillId: set.id, vmIds: [A.id] }), /Update your firewall first.*shared notes/);
      const before = await skillAgentsView(ORG, "owner", set.id);
      assert.deepEqual([before.kind, before.codeHow, before.agents.map((a) => a.can)], ["notes", "firewall-old", ["ok", "ok", "old-software"]]);
      await db.update(vm).set({ updateState: { ...CAN, notesApply: true } as never }).where(eq(vm.id, FW));
      const { applyId } = await startSkillInstall(owner(), { skillId: set.id, vmIds: [A.id, B.id] });
      const asked = (await agentCall(A, "GET", undefined, "notes_apply")).body!.install as { id: string; payload: string; hash: string };
      const asked0 = asked.payload;
      const view2 = (id: string) => skillAgentsView(ORG, "owner", id);
      assert.deepEqual([asked.id, /^snt-/.test(asked.payload)], [applyId, true]);
      const files = await bundle(A, asked.payload);
      assert.deepEqual([files.status, (files.body as { kind?: string; set?: { name?: string; always?: string } }).kind, (files.body as { set?: { name?: string } }).set?.name, files.body?.hash], [200, "notes", "handbook", asked.hash]);
      await prepared(A, applyId);
      await prepared(B, applyId);
      // The firewall answers about a skill: not what was asked, so not believed.
      await answer("apply.propose", SENT());
      assert.match((await applyOf(applyId)).install?.error ?? "", /something other than these notes/);
      // Again, and it answers about the notes.
      const again = await startSkillInstall(owner(), { skillId: set.id, vmIds: [A.id, B.id] });
      await prepared(A, again.applyId);
      await prepared(B, again.applyId);
      await answer("apply.propose", SENT({ kind: "notes", summary: 'Put the shared notes "handbook" (files abc) on 2 agents' }));
      await confirmSkillInstall(owner(), { applyId: again.applyId, code: "424242" });
      await answer("apply.confirm", { ok: true, status: "applied", data: { kind: "notes", vmIds: [A.id, B.id], tofu: false } });
      const put = (as: typeof A, status: "changed" | "failed") => agentCall(as, "POST", { kind: "skills", requestId: again.applyId, skills: [{ payload: asked.payload, report: { result: status, steps: [{ id: "put-notes", kind: "openclaw.notes", status, message: status }], needs: [] } }] });
      await put(A, "changed");
      await put(B, "failed");
      const done = await applyOf(again.applyId);
      assert.deepEqual([done.status, await stateOf(again.applyId)], ["done", { A: "installed", B: "failed:install" }]);
      const rows = await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG));
      assert.deepEqual(rows.map((r) => [r.vmId === A.id ? "A" : "B", r.kind, r.name, r.state]), [["A", "notes", "handbook", "installed"]]);
      const after = await skillAgentsView(ORG, "owner", set.id);
      assert.deepEqual(after.agents.map((a) => [a.name, a.has, a.can]), [["Atlas", "this", "has-it"], ["Boris", "none", "ok"], ["Olden", "none", "old-software"]]);
      const [said] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.installed")));
      assert.equal((said?.payload as { notes?: boolean }).notes, true);
      // Remove, with no code: asked of the agent, whose answer is what is shown. Nothing reaches a box here: it does not answer.
      const out = await removeSkillFromAgents(owner(), { skillId: set.id, vmIds: [A.id] });
      assert.deepEqual([out[0]!.result, out[0]!.message], ["failed", "The agent didn’t remove the notes. Try again in a moment."]);
      const quiet = globalThis.fetch;
      const urls: string[] = [];
      // The console signs its calls to an agent with a key it keeps for it.
      await db.update(vm).set({ saasPrivateKey: generateEd25519Keypair().privateKey }).where(eq(vm.id, A.id));
      try {
        // Its disk is locked: said as that, not as something to try again.
        globalThis.fetch = (async (url: string | URL | Request) => {
          urls.push(String(url instanceof Request ? url.url : url));
          return new Response(JSON.stringify({ error: "locked" }), { status: 423, headers: { "content-type": "application/json" } });
        }) as typeof fetch;
        const locked = await removeSkillFromAgents(owner(), { skillId: set.id, vmIds: [A.id] });
        assert.deepEqual([locked[0]!.result, locked[0]!.message], ["failed", "This agent’s disk is locked, and its notes are in the locked part. Unlock the disk first."]);
        assert.ok(urls.some((u) => u.endsWith("/notes/remove")), `the agent was asked: ${urls.join(" ")}`);
        // It answers that the set is gone: removed, and the console no longer holds a version for it.
        globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
        const gone = await removeSkillFromAgents(owner(), { skillId: set.id, vmIds: [A.id] });
        assert.deepEqual([gone[0]!.result, gone[0]!.message], ["removed", null]);
        const [row] = await db.select().from(agentSkill).where(and(eq(agentSkill.vmId, A.id), eq(agentSkill.kind, "notes")));
        assert.deepEqual([row?.state, row?.versionId], ["removed", null]);
        assert.deepEqual((await skillAgentsView(ORG, "owner", set.id)).agents.map((x) => [x.name, x.has])[0], ["Atlas", "none"]);
      } finally {
        globalThis.fetch = quiet;
      }
      // An agent whose disk is locked says so when it is asked to get the set ready: no code is asked for it.
      const third = await startSkillInstall(owner(), { skillId: set.id, vmIds: [A.id, B.id] });
      await agentCall(A, "POST", { kind: "skills", requestId: third.applyId, skills: [{ payload: asked0, broken: true, locked: true }] });
      await prepared(B, third.applyId);
      assert.deepEqual([(await applyOf(third.applyId)).install?.phase, await stateOf(third.applyId)], ["sending", { A: "failed:locked", B: "prepared" }]);
      const [proposal] = await commands("apply.propose");
      assert.deepEqual((proposal!.payload as { agents: Array<{ vmId: string }> }).agents.map((x) => x.vmId), [B.id]);
      assert.equal((await view2(set.id)).install!.agents.find((x) => x.name === "Atlas")!.why, "this agent’s disk is locked, and its notes are in the locked part. Open the disk first");
    } finally {
      await db.update(vm).set({ software: NEW }).where(inArray(vm.id, [A.id, B.id]));
    }
  });
}

main()
  .catch((err) => {
    console.error(err);
    fails++;
  })
  .finally(async () => {
    globalThis.fetch = realFetch;
    if (ORG) await deleteThrowawayOrg(ORG);
    if (ORG2) await deleteThrowawayOrg(ORG2);
    await db.delete(user).where(eq(user.id, OWNER)).catch(() => undefined);
    await pool.end();
    console.log(fails ? `\n${fails} failed` : "\nall passed");
    if (fails) process.exitCode = 1;
  });
