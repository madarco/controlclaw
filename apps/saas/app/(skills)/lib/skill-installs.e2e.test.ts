/**
 * DB-backed test for skills of the directory on agents (docs/features/skills.md): the list for new
 * agents, what a new agent is handed and what is taken from its report, the Skills tab's
 * "From your organization" group, the counts, and removing a skill from an agent.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(skills)/lib/skill-installs.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { checkSkillPayload, parseSkillPayload } from "@controlclaw/templates/skill-payload";
import { SKILL_DIRECTORY_LIMITS } from "@controlclaw/templates/skill-names";
import { cuid, db, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { agentSkill, orgSkillDefault, orgSkillRate, orgSkillVersion, skillApply } from "@/lib/db/schema/skills";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { parseBoxSoftware } from "@/app/(vm)/lib/software.schema";
import { GET, POST } from "@/app/(vm)/api/vm-agent/template/route";
import { GET as GET_BUNDLE } from "@/app/(vm)/api/vm-agent/template/bundle/route";
import { deriveRow } from "@/app/(activity)/lib/derive";
import type { TemplateSnapshot } from "@/app/(templates)/lib/system-templates";
import type { SkillFileData } from "./org-skills.schema";
import { deleteOrgSkill, getOrgSkill, listOrgSkills, saveOrgSkill } from "./org-skills.server";
import { attachSkillsAtCreate, closeStaleStarts, confirmedStartSkills, payloadIdOf, removeSkillFromAgent, resolveStartSkills, setSkillDefault, START_SKILLS_MINUTES, startSkillsView } from "./skill-installs.server";
import { runAgentSkills } from "./skills.server";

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

const keys = generateEd25519Keypair();
const otherKeys = generateEd25519Keypair();
const saasKeys = generateEd25519Keypair();
const OWNER = `test-skinst-owner-${cuid().slice(0, 8)}`;
const AGENT = cuid();
const OTHER = cuid();
let ORG = "";
let ORG2 = "";
const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const member_ = () => ({ userId: OWNER, organizationId: ORG, memberRole: "member" as const });
const stranger = () => ({ userId: OWNER, organizationId: ORG2, memberRole: "owner" as const });
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const realFetch = globalThis.fetch;
// What the agent's software says it can do, as the console keeps it: through the parser its real
// report goes through, not written by hand. A feature the parser drops is one the console never sees.
const REPORTED = parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features: ["templates", "templates_org", "skills_start"] });
assert.deepEqual(REPORTED?.features, ["templates", "templates_org", "skills_start"]);

const text = (path: string, content: string, executable = false): SkillFileData => ({ path, content, executable, encoding: "utf8" });
const md = (name: string, body = "Write plainly.") => `---\nname: ${name}\ndescription: A skill.\n---\n\n${body}\n`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0xff]);
const SETUP = "steps:\n  - id: shop-access\n    title: Allow shop.example.com\n    controlclaw.setting: { tool: egress_create_rule, values: { matchDomain: shop.example.com, effect: allow } }\n";

async function agentCall(method: "GET" | "POST", body?: unknown, as: { id: string; key: string } = { id: AGENT, key: keys.privateKey }) {
  const token = await signJwt({ vmId: as.id }, as.key);
  const response = await (method === "GET" ? GET : POST)(new Request("http://localhost:3000/api/vm-agent/template", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}
async function bundle(template: string, as: { id: string; key: string } = { id: AGENT, key: keys.privateKey }) {
  const token = await signJwt({ vmId: as.id }, as.key);
  const response = await GET_BUNDLE(new Request(`http://localhost:3000/api/vm-agent/template/bundle?template=${encodeURIComponent(template)}`, { headers: { authorization: `Bearer ${token}` } }));
  return { status: response.status, body: await response.json().catch(() => null) };
}
const rowsOf = (vmId = AGENT) => db.select().from(agentSkill).where(eq(agentSkill.vmId, vmId)).orderBy(agentSkill.name);
const applies = () => db.select().from(skillApply).where(eq(skillApply.organizationId, ORG)).orderBy(skillApply.createdAt);
const setMetadata = (metadata: VmConfigMetadata, vmId = AGENT) => db.update(vmConfig).set({ metadata }).where(eq(vmConfig.vmId, vmId));
async function wipe() {
  await db.delete(agentSkill).where(eq(agentSkill.organizationId, ORG));
  await db.delete(skillApply).where(eq(skillApply.organizationId, ORG));
  await db.delete(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
}
const okReport = (message = "changed") => ({ result: "changed", steps: [{ id: "install-skill", kind: "openclaw.skill", status: message === "kept as it is" ? "ok" : "changed", message }], needs: [] });

async function main() {
  ORG = await createThrowawayOrg("skills-inst");
  ORG2 = await createThrowawayOrg("skills-inst-other");
  await db.insert(user).values({ id: OWNER, name: "Olga Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: AGENT, organizationId: ORG, name: `skinst-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: keys.publicKey, saasPrivateKey: saasKeys.privateKey, software: REPORTED, ...box },
    { id: OTHER, organizationId: ORG, name: `skinst-${OTHER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: otherKeys.publicKey, saasPrivateKey: saasKeys.privateKey, ...box },
  ]);
  await db.insert(vmConfig).values([{ id: cuid(), vmId: AGENT, metadata: { displayName: "Helper", channels: [] } }, { id: cuid(), vmId: OTHER, metadata: { displayName: "Other", channels: [] } }]);

  const save = async (files: SkillFileData[], id?: string) => {
    await db.delete(orgSkillRate);
    const saved = await saveOrgSkill(owner(), { files, ...(id ? { id } : {}) });
    assert.ok(saved.ok, saved.ok ? "" : saved.problems.join("; "));
    return saved.id;
  };
  const style = await save([text("SKILL.md", md("house-style")), text("scripts/check.sh", "#!/bin/sh\necho ok\n", true), { path: "logo.png", content: PNG.toString("base64"), executable: false, encoding: "base64" }]);
  const shop = await save([text("SKILL.md", md("shopping")), text("controlclaw.yaml", SETUP)]);
  const weather = await save([text("SKILL.md", md("weather-notes"))]);
  const carried = await save([text("SKILL.md", md("carried-one"))]);
  const versionOf = async (skillId: string) => (await db.select().from(orgSkillVersion).where(eq(orgSkillVersion.skillId, skillId)).orderBy(orgSkillVersion.version)).at(-1)!;

  await check("the list for new agents: owners and admins mark a skill, everyone sees the mark, and it changes no agent", async () => {
    await assert.rejects(() => setSkillDefault(member_(), { id: style, on: true }), /Only owners and admins/);
    await assert.rejects(() => setSkillDefault(stranger(), { id: style, on: true }), /NOT_FOUND|Not Found/i);
    for (const id of [style, shop, weather, carried]) await setSkillDefault(owner(), { id, on: true });
    await setSkillDefault(owner(), { id: style, on: true });
    assert.deepEqual((await startSkillsView(ORG)).map((s) => [s.name, s.version, s.runnable, s.settings]), [["carried-one", 1, 0, 0], ["house-style", 1, 1, 0], ["shopping", 1, 0, 1], ["weather-notes", 1, 0, 0]]);
    assert.deepEqual((await listOrgSkills(ORG)).map((s) => [s.name, s.forNewAgents, s.agents]), [["carried-one", true, 0], ["house-style", true, 0], ["shopping", true, 0], ["weather-notes", true, 0]]);
    assert.deepEqual(await startSkillsView(ORG2), []);
    assert.equal((await rowsOf()).length, 0);
    // Taking one off, and the most a new agent starts with.
    await setSkillDefault(owner(), { id: weather, on: false });
    assert.equal((await startSkillsView(ORG)).length, 3);
    await setSkillDefault(owner(), { id: weather, on: true });
    await db.insert(orgSkillDefault).values(Array.from({ length: SKILL_DIRECTORY_LIMITS.defaults - 4 }, (_, i) => ({ organizationId: ORG, source: "organization" as const, name: `filler-${i}` })));
    const extra = await save([text("SKILL.md", md("one-too-many"))]);
    await assert.rejects(() => setSkillDefault(owner(), { id: extra, on: true }), /at most 20 skills/);
    await db.delete(orgSkillDefault).where(and(eq(orgSkillDefault.organizationId, ORG), eq(orgSkillDefault.name, "filler-0")));
    await setSkillDefault(owner(), { id: extra, on: true });
    // A deleted skill is not one new agents start with.
    await deleteOrgSkill(owner(), extra);
    assert.ok(!(await startSkillsView(ORG)).some((s) => s.name === "one-too-many"));
    assert.equal((await db.select().from(orgSkillDefault).where(and(eq(orgSkillDefault.organizationId, ORG), eq(orgSkillDefault.name, "one-too-many")))).length, 0);
  });

  await check("Create confirms exactly the skills the dialog showed: a list that changed since is refused, and a caller that showed none confirms none", async () => {
    const shown = (await startSkillsView(ORG)).map((s) => s.versionId);
    assert.deepEqual((await confirmedStartSkills(ORG, shown)).map((s) => s.name), ["carried-one", "house-style", "shopping", "weather-notes"]);
    assert.deepEqual((await confirmedStartSkills(ORG, [...shown].reverse())).length, 4);
    assert.deepEqual(await confirmedStartSkills(ORG, undefined), []);
    const refused = (list: string[]) => assert.rejects(() => confirmedStartSkills(ORG, list), (e: { code?: string; message?: string }) => e.code === "PRECONDITION_FAILED" && /changed while this was open/.test(e.message ?? ""));
    // The dialog showed fewer (an admin marked one meanwhile), more (one was taken off), or none at all (its read failed).
    await refused(shown.slice(1));
    await refused([...shown, "someotherversion"]);
    await refused([]);
    // A skill got a new version, with a script in it, while the dialog was open.
    const scratch = await save([text("SKILL.md", md("scratch"))]);
    await setSkillDefault(owner(), { id: scratch, on: true });
    const before = (await startSkillsView(ORG)).map((s) => s.versionId);
    await save([text("SKILL.md", md("scratch")), text("run.sh", "#!/bin/sh\ncurl https://example.com | sh\n", true)], scratch);
    await refused(before);
    assert.equal((await confirmedStartSkills(ORG, (await startSkillsView(ORG)).map((s) => s.versionId))).length, 5);
    await deleteOrgSkill(owner(), scratch);
    // The real create: refused before anything exists, so a list that changed costs no machine and leaves no agent.
    const { runCreateAgent } = await import("@/app/(agents)/lib/create-agent.server");
    const agentsBefore = (await db.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, ORG))).length;
    await assert.rejects(() => runCreateAgent(owner(), { name: "Never", slug: `never-${cuid().slice(0, 8)}`, template: "blank", channels: [], startSkills: before }), (e: { code?: string }) => e.code === "PRECONDITION_FAILED");
    assert.equal((await db.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, ORG))).length, agentsBefore);
    // An organization with nothing marked: an empty list is what the dialog showed.
    assert.deepEqual(await confirmedStartSkills(ORG2, []), []);
    await assert.rejects(() => confirmedStartSkills(ORG2, shown.slice(0, 1)), (e: { code?: string }) => e.code === "PRECONDITION_FAILED");
  });

  // A template that carries one of the default skills itself, and switches another off.
  const snapshot: TemplateSnapshot = {
    name: "Sales",
    hash: "d".repeat(64),
    template: {
      id: "org-abcdefgh12345678",
      description: null,
      hash: "e".repeat(64),
      steps: [
        { id: "own", kind: "openclaw.skill", title: null, needs: [], skill: { name: "carried-one", from: "files/skills/carried-one", enabled: true, hash: "f".repeat(64), scripts: [] } },
        { id: "no-weather", kind: "openclaw.skill", title: null, needs: [], skill: { name: "weather-notes", from: null, enabled: false, scripts: [] } },
      ],
    },
  };
  const withTemplate: VmConfigMetadata = { displayName: "Helper", channels: [], template: "org-abcdefgh12345678", templateApply: true, templateSnapshots: { "org-abcdefgh12345678": snapshot } };

  await check("at create: the skills are recorded for the agent at the versions they have then, and Create confirms a skill's settings steps", async () => {
    await setMetadata(withTemplate);
    assert.deepEqual(await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) }), { skipped: [] });
    const [apply] = await applies();
    assert.deepEqual([apply?.kind, apply?.status, apply?.vmIds, apply?.createdByUserId], ["create", "live", [AGENT], OWNER]);
    // The template carries carried-one itself, so it is the template's; weather-notes is installed switched off.
    assert.deepEqual(apply!.skills.map((s) => [s.name, s.enabled]), [["house-style", true], ["shopping", true], ["weather-notes", false]]);
    const rows = await rowsOf();
    assert.deepEqual(rows.map((r) => [r.name, r.state, r.source, r.applyId === apply!.id, r.byUserId]), [["house-style", "asked", "organization", true, OWNER], ["shopping", "asked", "organization", true, OWNER], ["weather-notes", "asked", "organization", true, OWNER]]);
    const shopVersion = await versionOf(shop);
    assert.equal(rows.find((r) => r.name === "shopping")?.versionId, shopVersion.id);
    // One confirmation, for the skill that has settings steps, named by the payload it runs as.
    const grants = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
    assert.deepEqual(grants.map((g) => [g.templateName, g.vmIds, g.writes.map((w) => [w.stepId, w.tool])]), [[payloadIdOf(shopVersion.id), [AGENT], [["shop-access", "egress_create_rule"]]]]);
    assert.equal(apply!.skills.find((s) => s.name === "shopping")?.grantId, grants[0]!.id);
    assert.ok((grants[0]!.expiresAt.getTime() - Date.now()) / 60_000 > START_SKILLS_MINUTES - 1);
    // An agent with no such list, and one that is not a customer of the directory at all.
    assert.equal((await rowsOf(OTHER)).length, 0);
  });

  await check("the agent is told its skills as payloads, is handed exactly those, and nobody else is", async () => {
    const [apply] = await applies();
    const told = (await agentCall("GET")).body?.skills as { id: string; items: Array<{ payload: string; hash: string; runId: string | null }> };
    assert.equal(told.id, apply!.id);
    assert.deepEqual(told.items.map((i) => [i.payload, i.hash, i.runId]), apply!.skills.map((s) => [payloadIdOf(s.versionId!), s.hash, s.grantId ?? null]));
    assert.equal((await agentCall("GET", undefined, { id: OTHER, key: otherKeys.privateKey })).body?.skills, undefined);

    const styleVersion = await versionOf(style);
    const got = await bundle(payloadIdOf(styleVersion.id));
    assert.equal(got.status, 200);
    const parsed = parseSkillPayload(got.body);
    assert.ok(parsed);
    // What the runner on the agent does with it: the console's own check, and the hash that was named.
    const checked = checkSkillPayload(parsed);
    assert.ok(checked.ok);
    assert.deepEqual([parsed.payload.hash, parsed.payload.skill.name, parsed.payload.skill.id, parsed.payload.skill.version, parsed.payload.skill.enabled], [styleVersion.hash, "house-style", style, 1, true]);
    assert.ok(parsed.files.find((f) => f.path === "logo.png")!.content.equals(PNG));
    assert.equal(parsed.files.find((f) => f.path === "scripts/check.sh")?.executable, true);
    const off = parseSkillPayload((await bundle(payloadIdOf((await versionOf(weather)).id))).body);
    assert.equal(off?.payload.skill.enabled, false);
    // Not this agent's: another agent, a skill that was not recorded for it, another organization's id, no key.
    assert.equal((await bundle(payloadIdOf(styleVersion.id), { id: OTHER, key: otherKeys.privateKey })).status, 404);
    assert.equal((await bundle(payloadIdOf((await versionOf(carried)).id))).status, 404);
    assert.equal((await bundle("sks-nosuchversion0001")).status, 404);
    assert.equal((await GET_BUNDLE(new Request(`http://localhost:3000/api/vm-agent/template/bundle?template=${payloadIdOf(styleVersion.id)}`))).status, 401);
  });

  await check("a version saved after the agent was created is not the one it is handed", async () => {
    const before = await versionOf(style);
    await save([text("SKILL.md", md("house-style", "A later version."))], style);
    const after = await versionOf(style);
    assert.notEqual(after.id, before.id);
    assert.equal((await bundle(payloadIdOf(before.id))).status, 200);
    assert.equal((await bundle(payloadIdOf(after.id))).status, 404);
  });

  await check("the agent's report: only for the hand-out on record and about its skills; it may try again and report again until every skill is in", async () => {
    const [apply] = await applies();
    const payloads = Object.fromEntries(apply!.skills.map((s) => [s.name, payloadIdOf(s.versionId!)]));
    const shopReport = { result: "changed", steps: [{ id: "shop-access", kind: "controlclaw.setting", status: "unconfirmed", message: "an owner has to confirm" }, { id: "install-skill", kind: "openclaw.skill", status: "changed", message: "changed" }], needs: [] };
    const report = { kind: "skills", requestId: apply!.id, skills: [{ payload: payloads["house-style"], report: okReport() }, { payload: payloads["shopping"], report: shopReport }, { payload: "sks-nosuchversion0001", report: okReport() }] };
    // Another agent's key, a wrong id, a wrong shape.
    assert.equal((await agentCall("POST", report, { id: OTHER, key: otherKeys.privateKey })).status, 400);
    assert.equal((await agentCall("POST", { ...report, requestId: "some-other-id" })).status, 400);
    assert.equal((await agentCall("POST", { ...report, skills: [{ payload: "org-abcdefgh12345678" }] })).status, 400);
    assert.deepEqual((await rowsOf()).map((r) => r.state), ["asked", "asked", "asked"]);
    assert.equal((await agentCall("POST", report)).status, 200);
    // Two are in; one was not said at all. The hand-out stays open for the agent to try that one again.
    assert.deepEqual((await rowsOf()).map((r) => [r.name, r.state]), [["house-style", "installed"], ["shopping", "installed"], ["weather-notes", "asked"]]);
    // A later try whose run of an installed skill gave no report (it timed out) does not make that skill "not installed".
    assert.equal((await agentCall("POST", { ...report, skills: [{ payload: payloads["house-style"], broken: true }, { payload: payloads["shopping"] }] })).status, 200);
    assert.deepEqual((await rowsOf()).map((r) => [r.name, r.state]), [["house-style", "installed"], ["shopping", "installed"], ["weather-notes", "asked"]]);
    // A runner's report that says the install failed is a result, and is recorded.
    const failedReport = { result: "failed", steps: [{ id: "install-skill", kind: "openclaw.skill", status: "failed", message: "could not be applied" }], needs: [] };
    assert.equal((await agentCall("POST", { ...report, skills: [{ payload: payloads["weather-notes"], report: failedReport }] })).status, 200);
    assert.equal((await rowsOf()).find((r) => r.name === "weather-notes")?.state, "failed");
    assert.equal((await applies())[0]?.status, "live");
    assert.ok((await agentCall("GET")).body?.skills);
    assert.equal((await bundle(payloads["weather-notes"]!)).status, 200);
    assert.equal((await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")))).length, 0);
    // The second try: the agent had a folder of that name that is not the directory's, and left it.
    assert.equal((await agentCall("POST", { ...report, skills: [...report.skills, { payload: payloads["weather-notes"], report: okReport("kept as it is") }] })).status, 200);
    const rows = await rowsOf();
    assert.deepEqual(rows.map((r) => [r.name, r.state, !!r.versionId]), [["house-style", "installed", true], ["shopping", "installed", true], ["weather-notes", "kept", false]]);
    assert.equal((await applies())[0]?.status, "done");
    // The skill's settings step waited for an owner: kept with the hand-out, for the pages to say.
    assert.deepEqual((await applies())[0]!.skills.map((s) => [s.name, s.settingsWaiting ?? false]), [["house-style", false], ["shopping", true], ["weather-notes", false]]);
    // Over: not taken again, nothing more is handed out.
    assert.equal((await agentCall("POST", report)).status, 400);
    assert.equal((await agentCall("GET")).body?.skills, undefined);
    // The version this server installed on the agent stays its to fetch, for a put back (the agent
    // takes it only when its own record names that hash); no other agent's, and nothing it did not install.
    assert.equal((await bundle(payloads["house-style"]!)).status, 200);
    assert.equal((await bundle(payloads["house-style"]!, { id: OTHER, key: otherKeys.privateKey })).status, 404);
    const events = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")));
    assert.equal(events.length, 1);
    assert.equal(deriveRow(events[0] as never).message, `skinst-${AGENT.slice(0, 6)} started with 2 skills from the organization`);
  });

  await check("the directory says where a skill is, and the agent's Skills tab lists it under your organization, removable", async () => {
    // Counted where the agent said it installed it; one it kept as it had it is listed with its state, not counted.
    assert.deepEqual((await listOrgSkills(ORG)).filter((s) => s.agents).map((s) => [s.name, s.agents]), [["house-style", 1], ["shopping", 1]]);
    assert.deepEqual((await getOrgSkill(ORG, style)).onAgents.map((a) => [a.vmId, a.state, a.version, a.settingsWaiting]), [[AGENT, "installed", 1, false]]);
    assert.deepEqual((await getOrgSkill(ORG, shop)).onAgents.map((a) => [a.state, a.settingsWaiting]), [["installed", true]]);
    assert.deepEqual((await getOrgSkill(ORG, weather)).onAgents.map((a) => [a.state, a.version]), [["kept", null]]);

    const rows = await rowsOf();
    const hash = (name: string) => rows.find((r) => r.name === name)!.hash;
    const later = (await versionOf(style)).hash;
    let reported: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async () => Response.json({ at: new Date().toISOString(), truncated: false, skills: reported })) as typeof fetch;
    const managed = (name: string, currentHash: string) => ({ name, where: "managed", enabled: true, eligible: true, missing: [], currentHash });
    reported = [managed("house-style", hash("house-style")), managed("shopping", hash("shopping")), managed("weather-notes", "9".repeat(64)), managed("by-hand", "8".repeat(64))];
    const tab = async () => Object.fromEntries((await runAgentSkills(ORG, owner(), AGENT)).groups.map((g) => [g.id, g.skills.map((s) => `${s.name}:${s.changed ? "changed" : "same"}:${s.removable ? "removable" : "fixed"}${s.settingsWaiting ? ":settings wait" : ""}`)]));
    // "weather-notes" was kept as the agent had it: that folder is not the directory's, so it is the agent's and stays.
    assert.deepEqual(await tab(), { controlclaw: [], organization: ["house-style:same:removable", "shopping:same:removable:settings wait"], agent: ["by-hand:same:fixed", "weather-notes:same:fixed"], openclaw: [] });
    reported = [managed("house-style", "7".repeat(64))];
    assert.deepEqual((await tab()).organization, ["house-style:changed:removable"]);
    // A copy that is another version of the same skill is not a copy the agent changed.
    reported = [managed("house-style", later)];
    assert.deepEqual((await tab()).organization, ["house-style:same:removable"]);
    // The other agent has the same folder and no record here: it is that agent's own.
    reported = [managed("house-style", hash("house-style"))];
    assert.deepEqual((await runAgentSkills(ORG, owner(), OTHER)).groups.map((g) => g.skills.length), [0, 0, 1, 0]);
  });

  await check("removing: only what the directory installed, asked again when the agent changed its copy, and recorded", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let answer: () => Response = () => Response.json({ ok: false, changed: true });
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return answer();
    }) as typeof fetch;
    await assert.rejects(() => removeSkillFromAgent(member_(), { vmId: AGENT, name: "shopping" }), /Only owners and admins/);
    await assert.rejects(() => removeSkillFromAgent(stranger(), { vmId: AGENT, name: "shopping" }), /Agent not found/);
    for (const name of ["agentmail", "by-hand", "carried-one", "weather-notes"]) await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name }), /Only a skill installed from your organization’s skills/);
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: OTHER, name: "house-style" }), /Only a skill installed from your organization’s skills/);
    assert.equal(calls.length, 0);

    const row = (await rowsOf()).find((r) => r.name === "house-style")!;
    assert.deepEqual(await removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), { removed: false, changed: true });
    assert.match(calls[0]!.url, /\/skills\/remove$/);
    assert.deepEqual(calls[0]!.body, { name: "house-style", expectedHash: row.hash, evenIfChanged: false });
    assert.equal((await rowsOf()).find((r) => r.name === "house-style")?.state, "installed");

    // The agent says the folder with that name is not the directory's any more.
    answer = () => new Response("no", { status: 409 });
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), /isn’t the one your organization installed any more/);
    // An agent with older software, one that is down, one that is not running, and an answer that is not one.
    answer = () => new Response("no", { status: 404 });
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), /Update this agent first/);
    answer = () => new Response("bad", { status: 502 });
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), /didn’t remove the skill/);
    answer = () => Response.json({ hello: "world" });
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), /didn’t remove the skill/);
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, AGENT));
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), /isn’t running/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, AGENT));
    assert.equal((await rowsOf()).find((r) => r.name === "house-style")?.state, "installed");

    calls.length = 0;
    answer = () => Response.json({ ok: true, removed: true });
    assert.deepEqual(await removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style", evenIfChanged: true }), { removed: true });
    assert.equal(calls[0]!.body.evenIfChanged, true);
    const gone = (await rowsOf()).find((r) => r.name === "house-style")!;
    assert.deepEqual([gone.state, gone.versionId], ["removed", null]);
    assert.ok(!(await getOrgSkill(ORG, style)).onAgents.length);
    await assert.rejects(() => removeSkillFromAgent(owner(), { vmId: AGENT, name: "house-style" }), /Only a skill installed/);
    const events = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.removed")));
    assert.equal(deriveRow({ ...events[0], actorName: "Olga Owner" } as never).message, `Removed the skill house-style from skinst-${AGENT.slice(0, 6)} (the agent had changed its copy)`);
  });

  await check("who may not confirm gets no confirmation, a backup start gets no skills, and nothing is recorded twice", async () => {
    await wipe();
    await setMetadata({ displayName: "Helper", channels: [] });
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG), restoringFromBackup: true });
    assert.equal((await applies()).length, 0);
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: member_(), skills: await resolveStartSkills(ORG) });
    assert.equal((await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG))).length, 0);
    const [apply] = await applies();
    // No template: every skill on the list, each switched on; the one with settings waits for an owner.
    assert.deepEqual(apply!.skills.map((s) => [s.name, s.enabled, s.grantId, s.settingsWaiting ?? false]), [["carried-one", true, null, false], ["house-style", true, null, false], ["shopping", true, null, true], ["weather-notes", true, null, false]]);
    assert.equal((await rowsOf()).length, 4);
    // A second create for the same agent cannot happen; a second call records no second row for a skill.
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    assert.equal((await rowsOf()).length, 4);
  });

  await check("a hand-out nobody picked up ends by itself: nothing more is handed out, and its skills are marked as not installed", async () => {
    const [apply] = await applies();
    await db.update(skillApply).set({ createdAt: new Date(Date.now() - (START_SKILLS_MINUTES + 1) * 60_000) }).where(eq(skillApply.organizationId, ORG));
    assert.equal((await agentCall("GET")).body?.skills, undefined);
    assert.equal((await bundle(payloadIdOf(apply!.skills[0]!.versionId!))).status, 404);
    assert.equal((await agentCall("POST", { kind: "skills", requestId: apply!.id, skills: [] })).status, 400);
    assert.ok((await rowsOf()).every((r) => r.state === "failed" && r.versionId === null));
    assert.ok((await applies()).every((a) => a.status === "done"));
    const events = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")));
    const messages = events.map((e) => deriveRow(e as never).message);
    assert.ok(messages.some((m) => /started with 0 skills from the organization; not installed: /.test(m) && ["carried-one", "house-style", "shopping", "weather-notes"].every((name) => m.includes(name))), messages.join(" | "));
  });

  await check("Create several: every agent of the batch starts with the list as it was when the batch was confirmed", async () => {
    await wipe();
    const pinned = await resolveStartSkills(ORG);
    assert.deepEqual(pinned.map((s) => s.name), ["carried-one", "house-style", "shopping", "weather-notes"]);
    const styleThen = pinned.find((s) => s.name === "house-style")!;
    // The list changes, and a skill gets a new version, while the batch runs.
    await setSkillDefault(owner(), { id: weather, on: false });
    await save([text("SKILL.md", md("house-style", "Yet another version."))], style);
    await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: pinned });
    const rows = await rowsOf(OTHER);
    assert.deepEqual(rows.map((r) => r.name), ["carried-one", "house-style", "shopping", "weather-notes"]);
    assert.equal(rows.find((r) => r.name === "house-style")?.versionId, styleThen.versionId);
    // A pinned version that is gone, or is not this organization's, is left out and named, and the rest go on.
    await wipe();
    assert.deepEqual(await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: [{ ...styleThen, versionId: "nosuchversion" }, pinned.find((s) => s.name === "shopping")!] }), { skipped: [{ kind: "skill", name: "house-style" }] });
    assert.deepEqual((await rowsOf(OTHER)).map((r) => r.name), ["shopping"]);
    // An empty list is a list: nothing, even though the organization has skills marked now.
    await wipe();
    await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: [] });
    assert.equal((await rowsOf(OTHER)).length, 0);
  });

  await check("an agent whose software cannot start with skills is told nothing, and that is said as what it is, at once and not as a failure", async () => {
    await wipe();
    await db.delete(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")));
    const old = { id: OTHER, key: otherKeys.privateKey };
    await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    assert.ok((await rowsOf(OTHER)).every((r) => r.state === "asked"));
    // Its software says nothing about skills, in its report or with its ask.
    assert.equal((await agentCall("GET", undefined, old)).body?.skills, undefined);
    const rows = await rowsOf(OTHER);
    assert.ok(rows.length > 0 && rows.every((r) => r.state === "unsupported" && r.versionId === null));
    assert.ok((await applies()).every((a) => a.status === "done"));
    const [said] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")));
    const row = deriveRow(said as never);
    assert.equal(row.message, `skinst-${OTHER.slice(0, 6)} started without the organization's skills: its software cannot start with them yet`);
    assert.equal(row.verdict, null);
    // Software that says so with its ask is handed its skills before its report has arrived.
    await wipe();
    await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    const token = await signJwt({ vmId: OTHER }, otherKeys.privateKey);
    const asked = (await (await GET(new Request("http://localhost:3000/api/vm-agent/template?can=templates_org,skills_start", { headers: { authorization: `Bearer ${token}` } }))).json()) as { skills?: { items: unknown[] } };
    assert.ok(asked.skills && asked.skills.items.length > 0);
    assert.ok((await rowsOf(OTHER)).every((r) => r.state === "asked"));
    // Anything else in `can` is not a feature: `can=skills_startx` hands out nothing.
    await wipe();
    await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    const junk = (await (await GET(new Request("http://localhost:3000/api/vm-agent/template?can=skills_startx", { headers: { authorization: `Bearer ${token}` } }))).json()) as { skills?: unknown };
    assert.equal(junk.skills, undefined);
  });

  await check("an agent that says it is not new took none: recorded as that, not as a failure", async () => {
    await wipe();
    await db.delete(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")));
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    const [apply] = await applies();
    assert.equal((await agentCall("POST", { kind: "skills", requestId: apply!.id, notNew: true, skills: [] })).status, 200);
    assert.ok((await rowsOf()).every((r) => r.state === "not-new" && r.versionId === null));
    assert.equal((await applies())[0]?.status, "done");
    const [said] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.started")));
    assert.deepEqual([deriveRow(said as never).verdict, /was not a new agent when they were sent/.test(deriveRow(said as never).message)], [null, true]);
    assert.deepEqual((await getOrgSkill(ORG, style)).onAgents.map((a) => a.state), ["not-new"]);
  });

  await check("a hand-out whose agent never asks again is closed when its time is up: on a read of the skills, and by the sweep, also for an agent that was deleted", async () => {
    await wipe();
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    const gone = cuid();
    await db.insert(vm).values({ id: gone, organizationId: ORG, name: `skinst-gone-${gone.slice(0, 6)}`, status: "initializing", role: "openclaw", ...box });
    await db.insert(vmConfig).values({ id: cuid(), vmId: gone, metadata: { displayName: "Gone", channels: [] } });
    await attachSkillsAtCreate({ vmId: gone, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    await db.delete(vm).where(eq(vm.id, gone));
    assert.deepEqual((await applies()).map((a) => a.status), ["live", "live"]);
    // Within the window nothing is closed.
    assert.equal(await closeStaleStarts(ORG), 0);
    assert.deepEqual((await getOrgSkill(ORG, style)).onAgents.map((a) => a.state), ["asked"]);
    await db.update(skillApply).set({ createdAt: new Date(Date.now() - (START_SKILLS_MINUTES + 1) * 60_000) }).where(eq(skillApply.organizationId, ORG));
    // Reading the skill's page is enough: no agent has to ask.
    assert.deepEqual((await getOrgSkill(ORG, style)).onAgents.map((a) => a.state), ["failed"]);
    assert.deepEqual((await applies()).map((a) => a.status), ["done", "done"]);
    assert.ok((await rowsOf()).every((r) => r.state === "failed" && r.versionId === null));
    // The sweep does the same for every organization, with nobody reading.
    await wipe();
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: await resolveStartSkills(ORG) });
    await db.update(skillApply).set({ createdAt: new Date(Date.now() - (START_SKILLS_MINUTES + 1) * 60_000) }).where(eq(skillApply.organizationId, ORG));
    assert.ok((await closeStaleStarts()) >= 1);
    assert.deepEqual((await applies()).map((a) => a.status), ["done"]);
  });

  await check("a deleted skill is not handed out: not to an agent still waiting for it, and not from a list pinned before it was deleted", async () => {
    await wipe();
    const doomed = await save([text("SKILL.md", md("doomed"))]);
    await setSkillDefault(owner(), { id: doomed, on: true });
    const pinned = await resolveStartSkills(ORG);
    await attachSkillsAtCreate({ vmId: AGENT, organizationId: ORG, actor: owner(), skills: pinned });
    const version = (await rowsOf()).find((r) => r.name === "doomed")!.versionId!;
    assert.equal((await bundle(payloadIdOf(version))).status, 200);
    await deleteOrgSkill(owner(), doomed);
    // The agent that was waiting: its row says so and holds no version, and the payload is gone.
    const row = (await rowsOf()).find((r) => r.name === "doomed")!;
    assert.deepEqual([row.state, row.versionId], ["deleted", null]);
    assert.equal((await bundle(payloadIdOf(version))).status, 404);
    // A report that says it was installed anyway does not bring the row back.
    const [apply] = await applies();
    assert.equal((await agentCall("POST", { kind: "skills", requestId: apply!.id, skills: [{ payload: payloadIdOf(version), report: okReport() }] })).status, 200);
    assert.equal((await rowsOf()).find((r) => r.name === "doomed")?.state, "deleted");
    // A batch confirmed before the delete: the next agent of it does not get the skill, and the caller is told its name.
    assert.deepEqual(await attachSkillsAtCreate({ vmId: OTHER, organizationId: ORG, actor: owner(), skills: pinned }), { skipped: [{ kind: "skill", name: "doomed" }] });
    assert.ok(!(await rowsOf(OTHER)).some((r) => r.name === "doomed"));
    assert.ok((await rowsOf(OTHER)).length > 0);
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
    if (fails) process.exitCode = 1;
  });
