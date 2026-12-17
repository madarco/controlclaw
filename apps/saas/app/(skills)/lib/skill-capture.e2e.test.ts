/**
 * DB-backed test for saving a skill an agent wrote into the organization's skills
 * (docs/features/skills.md): the ask, what the agent is handed, what is kept of what it sends, the
 * draft, and that nothing is in the directory before Save.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(skills)/lib/skill-capture.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";
import { cuid, db, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { event } from "@/lib/db/schema/events";
import { orgSkill, orgSkillRate } from "@/lib/db/schema/skills";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { parseBoxSoftware } from "@/app/(vm)/lib/software.schema";
import { GET } from "@/app/(vm)/api/vm-agent/template/route";
import { POST as POST_CAPTURE } from "@/app/(vm)/api/vm-agent/template/capture/route";
import { getOrgSkill, saveOrgSkill } from "./org-skills.server";
import { discardSkillCapture, saveCapturedSkill, skillCaptureDraft, skillCaptureView, startSkillCapture } from "./skill-capture.server";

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

const OWNER = `test-skcap-owner-${cuid().slice(0, 8)}`;
const A = { id: cuid(), keys: generateEd25519Keypair() };
const OLD = { id: cuid(), keys: generateEd25519Keypair() };
let ORG = "";
const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const NEW = parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features: ["templates", "skills_start", "skills_capture"] });
const BEFORE = parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features: ["templates", "skills_start"] });
assert.ok(NEW?.features?.includes("skills_capture"), "the console's parser keeps skills_capture");
const realFetch = globalThis.fetch;
const MD = (name: string, body = "Ask politely, once a week.") => `---\nname: ${name}\ndescription: Chases invoices.\n---\n\n${body}\n`;
const SKILL = "invoice-follow-up";

async function poll(as: typeof A, can = "skills_capture") {
  const token = await signJwt({ vmId: as.id }, as.keys.privateKey);
  const response = await GET(new Request(`http://localhost:3000/api/vm-agent/template?can=${can}`, { headers: { authorization: `Bearer ${token}` } }));
  return (await response.json().catch(() => null)) as { skillCapture?: { id: string; name: string } } | null;
}
async function send(as: typeof A, body: unknown) {
  const token = await signJwt({ vmId: as.id }, as.keys.privateKey);
  const response = await POST_CAPTURE(new Request("http://localhost:3000/api/vm-agent/template/capture", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return response.status;
}
const metadata = async (id: string) => (await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, id)))[0]?.metadata ?? {};
const view = async () => skillCaptureView(await metadata(A.id), { features: NEW?.features, status: "running" }, "owner");
const skills = () => db.select().from(orgSkill).where(eq(orgSkill.organizationId, ORG));
async function wipe() {
  await db.update(vmConfig).set({ metadata: {} }).where(eq(vmConfig.vmId, A.id));
  await db.delete(orgSkill).where(eq(orgSkill.organizationId, ORG));
  await db.delete(event).where(eq(event.organizationId, ORG));
}

async function main() {
  ORG = await createThrowawayOrg("skills-capture");
  await db.insert(user).values({ id: OWNER, name: "Olga Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: A.id, organizationId: ORG, name: `skcap-a-${A.id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: A.keys.publicKey, software: NEW, ...box },
    { id: OLD.id, organizationId: ORG, name: `skcap-old-${OLD.id.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", vmPublicKey: OLD.keys.publicKey, software: BEFORE, ...box },
  ]);
  await db.insert(vmConfig).values([A, OLD].map((x) => ({ id: cuid(), vmId: x.id, metadata: {} })));
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;

  console.log("saving a skill an agent wrote");
  await check("who may ask, and of which agent: said before the agent is asked anything", async () => {
    await wipe();
    await assert.rejects(() => startSkillCapture({ ...owner(), memberRole: "member" }, { vmId: A.id, name: SKILL }), /Only owners and admins/);
    await assert.rejects(() => startSkillCapture(owner(), { vmId: OLD.id, name: SKILL }), /Update this agent first/);
    await assert.rejects(() => startSkillCapture(owner(), { vmId: A.id, name: "../memory" }), /not a skill's name/);
    await db.update(vm).set({ status: "off" }).where(eq(vm.id, A.id));
    await assert.rejects(() => startSkillCapture(owner(), { vmId: A.id, name: SKILL }), /must be running/);
    await db.update(vm).set({ status: "running" }).where(eq(vm.id, A.id));
    assert.equal((await poll(A))!.skillCapture, undefined);
    assert.deepEqual([(await view())!.state, skillCaptureView(await metadata(A.id), { features: NEW?.features, status: "running" }, "member")], ["none", null]);
    assert.equal(skillCaptureView({}, { features: BEFORE?.features, status: "running" }, "owner")!.blocked, "old-software");
  });

  await check("the agent is asked for that one skill by name, once a minute at most, and only software that says it reads one skill is asked", async () => {
    await wipe();
    await startSkillCapture(owner(), { vmId: A.id, name: SKILL });
    const asked = (await poll(A))!.skillCapture!;
    assert.equal(asked.name, SKILL);
    // Software that does not say it can is not handed the request.
    assert.equal((await poll(A, "skills_start"))!.skillCapture, undefined);
    assert.deepEqual([(await view())!.state, (await view())!.name, (await view())!.can], ["asked", SKILL, false]);
    await assert.rejects(() => startSkillCapture(owner(), { vmId: A.id, name: "another-skill" }), /already reading invoice-follow-up/);
    await discardSkillCapture(owner(), A.id);
    assert.equal((await poll(A))!.skillCapture, undefined);
    await assert.rejects(() => startSkillCapture(owner(), { vmId: A.id, name: SKILL }), /asked a moment ago/);
  });

  await check("what the agent sends: only for the request that waits, only that skill's files; a secret, a hidden character and a stray path are left out and nothing of them is kept", async () => {
    await wipe();
    // Nothing was asked: an agent cannot hand in a skill by itself.
    assert.equal(await send(A, { id: "skcpnothingasked", skill: SKILL, observed: { files: [{ path: `skills/${SKILL}/SKILL.md`, content: MD(SKILL) }], leftOut: [] } }), 400);
    await startSkillCapture(owner(), { vmId: A.id, name: SKILL });
    const asked = (await poll(A))!.skillCapture!;
    const files = [
      { path: `skills/${SKILL}/SKILL.md`, content: MD(SKILL) },
      { path: `skills/${SKILL}/scripts/remind.sh`, executable: true, content: "#!/bin/sh\necho remind\n" },
      { path: `skills/${SKILL}/config.md`, content: "api_key: sk-live-Zx81kQpL0mNv27Tt9aBcD3fGh\n" },
      { path: `skills/${SKILL}/odd.md`, content: "Read this‮ backwards\n" },
      { path: "skills/other-skill/SKILL.md", content: MD("other-skill") },
      { path: "MEMORY.md", content: "what the agent remembers\n" },
      { path: `skills/${SKILL}/.env`, content: "REGION=eu\n" },
      { path: `skills/${SKILL}/.git/config`, content: "[core]\n" },
      { path: `skills/${SKILL}/../../USER.md`, content: "Anna, born 1980.\n" },
    ];
    // Another skill's name, or another request's id, is not this request.
    assert.equal(await send(A, { id: asked.id, skill: "other-skill", observed: { files, leftOut: [] } }), 400);
    assert.equal(await send(A, { id: "skcpanotherone01", skill: SKILL, observed: { files, leftOut: [] } }), 400);
    assert.equal(await send(A, { id: asked.id, skill: SKILL, observed: { files, leftOut: ["skills/invoice-follow-up/logo.png was left out: it is not a text file."] } }), 200);
    const kept = (await metadata(A.id)).skillCapture!;
    assert.deepEqual([kept.state, kept.draft!.files.map((f) => [f.path, f.executable])], ["ready", [["SKILL.md", false], ["scripts/remind.sh", true]]]);
    const all = JSON.stringify(kept);
    for (const never of ["sk-live-Zx81kQpL0mNv27Tt9aBcD3fGh", "backwards", "what the agent remembers", "born 1980", "other-skill", "REGION=eu", "[core]"]) assert.ok(!all.includes(never), never);
    const left = kept.draft!.leftOut.join(" | ");
    assert.match(left, /logo\.png was left out/);
    assert.match(left, /config\.md was left out: .*secret/i);
    assert.match(left, /odd\.md was left out: line 1 has a character that cannot be seen/);
    assert.match(left, /A file the agent sent was not used: it is not a file of this skill\./);
    assert.match(left, /Files and folders whose name starts with a dot were left out\./);
    // Sent again: the request is not waiting any more.
    assert.equal(await send(A, { id: asked.id, skill: SKILL, observed: { files, leftOut: [] } }), 400);
    assert.equal((await poll(A))!.skillCapture, undefined);
    // Nothing is in the organization's skills.
    assert.equal((await skills()).length, 0);
    const said = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "skill.captured")));
    assert.deepEqual(said.map((e) => (e.payload as { skill: string; files: number }).files), [2]);
  });

  await check("the draft opens for the editor with the check every skill gets; Save stores it as from that agent and drops the draft", async () => {
    const draft = (await skillCaptureDraft(owner(), A.id))!;
    assert.deepEqual([draft.name, draft.files.map((f) => f.path), draft.check.ok, draft.existing], [SKILL, ["SKILL.md", "scripts/remind.sh"], true, null]);
    await assert.rejects(() => skillCaptureDraft({ ...owner(), memberRole: "member" }, A.id));
    // An edit that brings a secret back in is refused, by the file's name; nothing is saved.
    const withSecret = [...draft.files, { path: "notes.md", executable: false, content: "token: ghp_Zx81kQpL0mNv27Tt9aBcD3fGhJkLmNpQrS\n", encoding: "utf8" as const }];
    const refused = await saveCapturedSkill(owner(), { vmId: A.id, draft: draft.draft, files: withSecret });
    assert.deepEqual([refused.ok, refused.ok ? "" : /^notes\.md: /.test(refused.problems[0] ?? "")], [false, true]);
    assert.equal((await skills()).length, 0);
    const saved = await saveCapturedSkill(owner(), { vmId: A.id, draft: draft.draft, files: draft.files });
    assert.ok(saved.ok);
    const [row] = await skills();
    assert.deepEqual([row?.name, row?.origin, (row?.originDetail as { from?: string })?.from], [SKILL, "agent", `skcap-a-${A.id.slice(0, 6)}`]);
    assert.equal((await getOrgSkill(ORG, saved.id)).fromAgent, `skcap-a-${A.id.slice(0, 6)}`);
    assert.equal((await getOrgSkill(ORG, saved.id)).version, 1);
    // The draft is gone with the save: nothing to open, nothing to save again.
    assert.equal(await skillCaptureDraft(owner(), A.id), null);
    assert.equal((await metadata(A.id)).skillCapture, undefined);
    await assert.rejects(() => saveCapturedSkill(owner(), { vmId: A.id, draft: draft.draft, files: draft.files }), new RegExp(`already saved as the skill ${SKILL}\\. Find it on the Skills page`));
  });

  await check("a skill of that name the organization already has: the draft is offered as its next version, never saved over it without the person", async () => {
    await wipe();
    const mine = await saveOrgSkill(owner(), { files: [{ path: "SKILL.md", content: MD(SKILL, "The organization's own words."), executable: false, encoding: "utf8" }] });
    assert.ok(mine.ok);
    await startSkillCapture(owner(), { vmId: A.id, name: SKILL });
    const asked = (await poll(A))!.skillCapture!;
    await send(A, { id: asked.id, skill: SKILL, observed: { files: [{ path: `skills/${SKILL}/SKILL.md`, content: MD(SKILL) }], leftOut: [] } });
    const draft = (await skillCaptureDraft(owner(), A.id))!;
    assert.deepEqual([draft.existing?.id, draft.existing?.version], [mine.id, 1]);
    assert.equal((await getOrgSkill(ORG, mine.id)).version, 1);
    const saved = await saveCapturedSkill(owner(), { vmId: A.id, draft: draft.draft, id: mine.id, files: draft.files });
    assert.deepEqual([saved.ok, saved.ok ? saved.version : 0], [true, 2]);
  });

  await check("Save is for the draft the editor showed: another that took its place is neither saved nor dropped; an hour that ended with the editor open does not lose the edits", async () => {
    await wipe();
    const ask = async (body: string) => {
      await db.update(vmConfig).set({ metadata: sql`${vmConfig.metadata} - 'skillCaptureLast'` }).where(eq(vmConfig.vmId, A.id));
      await startSkillCapture(owner(), { vmId: A.id, name: SKILL, replace: true });
      const asked = (await poll(A))!.skillCapture!;
      await send(A, { id: asked.id, skill: SKILL, observed: { files: [{ path: `skills/${SKILL}/SKILL.md`, content: MD(SKILL, body) }], leftOut: [] } });
      return (await skillCaptureDraft(owner(), A.id))!;
    };
    const first = await ask("The first draft.");
    const second = await ask("The second draft.");
    assert.notEqual(first.draft, second.draft);
    await assert.rejects(() => saveCapturedSkill(owner(), { vmId: A.id, draft: first.draft, files: first.files }), /This draft was replaced/);
    assert.deepEqual([(await skills()).length, (await skillCaptureDraft(owner(), A.id))?.draft], [0, second.draft]);
    // The hour ended while the second one was open: it no longer opens, and what was open is still saved.
    await db.update(vmConfig).set({ metadata: sql`jsonb_set(${vmConfig.metadata}, '{skillCapture,at}', to_jsonb(${new Date(Date.now() - 90 * 60_000).toISOString()}::text))` }).where(eq(vmConfig.vmId, A.id));
    assert.equal(await skillCaptureDraft(owner(), A.id), null);
    const saved = await saveCapturedSkill(owner(), { vmId: A.id, draft: second.draft, files: second.files });
    assert.equal(saved.ok, true);
    // Past that too: gone, and removed from the agent's row on its next ask.
    const third = await ask("The third draft.");
    await db.update(vmConfig).set({ metadata: sql`jsonb_set(${vmConfig.metadata}, '{skillCapture,at}', to_jsonb(${new Date(Date.now() - 181 * 60_000).toISOString()}::text))` }).where(eq(vmConfig.vmId, A.id));
    await assert.rejects(() => saveCapturedSkill(owner(), { vmId: A.id, draft: third.draft, files: third.files }), /The draft from this agent has expired/);
    await poll(A);
    assert.equal((await metadata(A.id)).skillCapture, undefined);
  });

  await check("no draft: a skill the agent does not have, an agent that could not read it, one that never answers, and a draft kept past its hour", async () => {
    await wipe();
    await startSkillCapture(owner(), { vmId: A.id, name: SKILL });
    let asked = (await poll(A))!.skillCapture!;
    assert.equal(await send(A, { id: asked.id, skill: SKILL, failed: true, notFound: true, leftOut: [] }), 200);
    assert.deepEqual([(await view())!.state, /has no folder skills\/invoice-follow-up in its workspace/.test((await view())!.problems[0] ?? "")], ["failed", true]);
    // Why it was not read, when the agent says (its folder is a link), is what is shown.
    await db.update(vmConfig).set({ metadata: {} }).where(eq(vmConfig.vmId, A.id));
    await startSkillCapture(owner(), { vmId: A.id, name: SKILL });
    asked = (await poll(A))!.skillCapture!;
    await send(A, { id: asked.id, skill: SKILL, failed: true, notFound: true, leftOut: [`The skill "${SKILL}" was not read: it is a link to somewhere else.`] });
    assert.deepEqual((await view())!.problems, [`The skill "${SKILL}" was not read: it is a link to somewhere else.`]);
    assert.equal(await skillCaptureDraft(owner(), A.id), null);
    // Every file was left out: there is no draft, and why is said.
    await db.update(vmConfig).set({ metadata: {} }).where(eq(vmConfig.vmId, A.id));
    await startSkillCapture(owner(), { vmId: A.id, name: SKILL });
    asked = (await poll(A))!.skillCapture!;
    await send(A, { id: asked.id, skill: SKILL, observed: { files: [{ path: `skills/${SKILL}/SKILL.md`, content: "password: hunter2hunter2hunter2\napi_key: sk-live-Zx81kQpL0mNv27Tt9aBcD3fGh\n" }], leftOut: [] } });
    assert.equal((await view())!.state, "failed");
    assert.match((await view())!.problems.join(" "), /SKILL\.md was left out/);
    // Asked six minutes ago and never answered: failed, and not handed out any more. A draft past its hour: gone.
    await db.update(vmConfig).set({ metadata: { skillCapture: { id: "skcpoldrequest01", name: SKILL, at: new Date(Date.now() - 6 * 60_000).toISOString(), byUserId: OWNER, state: "asked" } } }).where(eq(vmConfig.vmId, A.id));
    assert.deepEqual([(await view())!.state, (await poll(A))!.skillCapture], ["failed", undefined]);
    await db.update(vmConfig).set({ metadata: { skillCapture: { id: "skcpolddraft0001", name: SKILL, at: new Date(Date.now() - 61 * 60_000).toISOString(), byUserId: OWNER, state: "ready", draft: { files: [{ path: "SKILL.md", executable: false, content: MD(SKILL) }], leftOut: [] } } } }).where(eq(vmConfig.vmId, A.id));
    assert.deepEqual([(await view())!.state, await skillCaptureDraft(owner(), A.id)], ["none", null]);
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
    await db.delete(user).where(eq(user.id, OWNER)).catch(() => undefined);
    await pool.end();
    console.log(fails ? `\n${fails} failed` : "\nall passed");
    if (fails) process.exitCode = 1;
  });
