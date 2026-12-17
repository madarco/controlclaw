/**
 * DB-backed test for skills and shared notes over MCP (docs/features/mcp.md, "Skills and shared
 * notes"): the connected app's tools with the role of the person who connected, what an agent may
 * read, its two asks, the card's data, and approval through to the console's own coded install.
 * No box is reached: an agent is woken with a call that goes nowhere, and the firewall's answers
 * are written by hand.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mcp)/lib/skill-asks.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm, vmConfig } from "@/lib/db/schema/vm";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { agentActivity } from "@/lib/db/schema/activity";
import { event } from "@/lib/db/schema/events";
import { agentSkill, orgSkillRate, skillApply } from "@/lib/db/schema/skills";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { parseBoxSoftware } from "@/app/(vm)/lib/software.schema";
import { router } from "@/lib/orpc.router";
import { POST } from "@/app/(mcp)/api/mcp/agent/route";
import { sha256Hex } from "@/lib/mcp/agent-auth";
import { runAsMcp } from "@/lib/mcp/call-context";
import { publicTools, withConsoleConfirm } from "@/lib/mcp/public-server";
import { CONFIRM_TOOLS } from "@/lib/mcp/rate-limit";
import { applySkillAsk, skillAskDetails } from "@/lib/mcp/skill-asks.server";
import { MAX_PENDING_PER_AGENT } from "@/lib/mcp/agent-requests.server";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import { toolError } from "@/lib/tools/errors";
import { runResolvePermissionRequest } from "@/app/(requests)/lib/permission-request.server";
import { saveOrgSkill } from "@/app/(skills)/lib/org-skills.server";
import type { SkillFileData } from "@/app/(skills)/lib/org-skills.schema";
import { onSkillApplyCommandResult } from "@/app/(skills)/lib/skill-apply.server";
import { saveOrgNotes } from "@/app/(notes)/lib/org-notes.server";
import { POST as REPORT } from "@/app/(vm)/api/vm-agent/template/route";
import { filesLine } from "../components/SkillAskCard";
import { isSkillAsk, requestSkillInstallSchema, skillAskTitle, type SkillAskProposal } from "./skill-asks";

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

const fwKeys = generateEd25519Keypair();
const FW = cuid();
const A = { id: cuid(), keys: generateEd25519Keypair() };
const B = { id: cuid(), keys: generateEd25519Keypair() };
const OLD = { id: cuid(), keys: generateEd25519Keypair() };
const THEIRS = cuid();
const tag = cuid().slice(0, 6);
const OWNER = `test-skask-owner-${tag}`;
const MEMBER = `test-skask-member-${tag}`;
const OUTSIDER = `test-skask-outsider-${tag}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const SW = (features: string[]) => parseBoxSoftware({ agent: { version: "0.1.0", commit: "6297c00", builtAt: "2026-10-13T10:00:00Z" }, features });
const NEW = SW(["templates", "templates_code", "skills_start", "skills_apply", "notes_start", "notes_apply"]);
const BEFORE = SW(["templates", "skills_start"]);
const CAN = { supported: true, applyCode: true, skillsApply: true, notesApply: true, progress: null, at: new Date().toISOString() };
const realFetch = globalThis.fetch;

const text = (path: string, content: string, executable = false): SkillFileData => ({ path, content, executable, encoding: "utf8" });
const SECRET_LINE = "The door code is 4471-ZEBRA.";
const md = (name: string, body = SECRET_LINE) => `---\nname: ${name}\ndescription: How we write.\n---\n\n${body}\n`;

// ---- the agent's side: its firewall signs each call ----
async function call(method: string, params: Record<string, unknown> = {}, agentVmId = A.id) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const token = await signJwt({ vmId: FW, purpose: "agent-mcp", agentVmId, bodySha256: sha256Hex(body), jti: cuid() }, fwKeys.privateKey);
  const response = await POST(new Request("http://localhost:3000/api/mcp/agent", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` }, body }));
  const raw = await response.text();
  return JSON.parse(/data: (\{.*\})/.exec(raw)?.[1] ?? (raw || "{}"));
}
const agentTools = async () => ((await call("tools/list")).result?.tools ?? []) as Array<{ name: string; inputSchema: unknown }>;
const tool = async (name: string, args: Record<string, unknown> = {}, agentVmId = A.id) => {
  const r = await call("tools/call", { name, arguments: args }, agentVmId);
  if (r.error) return { isError: true, out: { code: "NOT_OFFERED", message: r.error.message } };
  return { isError: r.result?.isError === true, out: JSON.parse(r.result?.content?.[0]?.text ?? "null") };
};
const setMode = (mode: "off" | "read" | "read_and_request") => db.update(organization).set({ agentMcp: mode }).where(eq(organization.id, ORG));

// ---- the connected app's side: the catalog's tools, run as the person who connected ----
type Role = "owner" | "admin" | "member";
const principal = (userId: string, memberRole: Role, organizationId = ORG) => ({ kind: "user" as const, userId, organizationId, memberRole, teamIds: [], scopes: ["cc:read", "cc:write"], clientId: "test" });
const clientOf = (userId: string, memberRole: Role, organizationId = ORG) => createRouterClient(router, { context: { headers: new Headers(), principal: principal(userId, memberRole, organizationId) } });
const named = (name: string) => catalog.find((t) => t.name === name) ?? assert.fail(`no tool ${name}`);
/** As `buildPublicServer` runs a tool: the role check, the procedure, the projection. A refusal comes back as the tool's error. */
async function app(name: string, input: unknown, who: { userId: string; role: Role; org?: string } = { userId: OWNER, role: "owner" }) {
  try {
    const out = await runAsMcp({ client: "Test app", principal: `user:${who.userId}` }, () => callTool(named(name), clientOf(who.userId, who.role, who.org), input as never, { memberRole: who.role, organizationId: who.org ?? ORG }));
    return { isError: false, out: out as Record<string, never> };
  } catch (error) {
    return { isError: true, out: toolError(error) as unknown as Record<string, never> };
  }
}

const requestRow = async (id: string) => (await db.select().from(permissionRequest).where(eq(permissionRequest.id, id)))[0]!;
const clearRequests = () => db.delete(permissionRequest).where(eq(permissionRequest.organizationId, ORG));
const applyOf = async (id: string) => (await db.select().from(skillApply).where(eq(skillApply.id, id)))[0]!;
async function wipe() {
  await clearRequests();
  await db.delete(agentSkill).where(eq(agentSkill.organizationId, ORG));
  await db.delete(skillApply).where(eq(skillApply.organizationId, ORG));
  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, FW));
  await db.delete(orgSkillRate).where(eq(orgSkillRate.organizationId, ORG));
}
/** Approve as the RPC does it: settle, then carry out. */
async function approve(id: string, who: { userId: string; memberRole: Role } = { userId: OWNER, memberRole: "owner" }) {
  const settled = await runResolvePermissionRequest(ORG, { id }, "approved", { resolvedBy: "user", actorUserId: who.userId });
  assert.ok(settled, "the request was not pending");
  return applySkillAsk(settled, who);
}
/** An agent says it holds the files and waits for its ticket. */
async function prepared(as: typeof A, requestId: string) {
  const token = await signJwt({ vmId: as.id }, as.keys.privateKey);
  const response = await REPORT(new Request("http://localhost:3000/api/vm-agent/template?can=skills_apply", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "skills", requestId, prepared: true, skills: [] }) }));
  assert.equal(response.status, 200, "the agent's report was refused");
}
/** The firewall's answer to the last command of that kind. */
async function answer(action: "apply.propose" | "apply.confirm", result: { ok: boolean; status: string; message?: string; data?: Record<string, unknown> }) {
  const [row] = await db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, action))).orderBy(desc(firewallCommand.createdAt));
  assert.ok(row, `no ${action} was sent`);
  await db.update(firewallCommand).set({ status: "done" as never, result: result as never }).where(eq(firewallCommand.id, row.id));
  await onSkillApplyCommandResult({ id: FW, organizationId: ORG }, { ...row, result: result as never });
  return row;
}
/** Nothing a tool returns may hold what is inside a file. */
const noContent = (value: unknown, where: string) => {
  const said = JSON.stringify(value);
  for (const secret of [SECRET_LINE, "4471-ZEBRA", "echo ok", "Leave policy text", "#!/bin/sh"]) assert.ok(!said.includes(secret), `${where} carries a file's content (${secret})`);
};

async function main() {
  ORG = await createThrowawayOrg("skask");
  OTHER_ORG = await createThrowawayOrg("skask-other");
  await db.insert(user).values([
    { id: OWNER, name: "Olga Owner", email: `${OWNER}@example.com` },
    { id: MEMBER, name: "Mia Member", email: `${MEMBER}@example.com` },
    { id: OUTSIDER, name: "Otto Outsider", email: `${OUTSIDER}@example.com` },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member", createdAt: new Date() },
    { id: cuid(), organizationId: OTHER_ORG, userId: OUTSIDER, role: "owner", createdAt: new Date() },
  ]);
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-skask-${tag}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, updateState: CAN as never, ...box },
    { id: A.id, organizationId: ORG, name: `skask-a-${tag}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: A.keys.publicKey, software: NEW, ...box },
    { id: B.id, organizationId: ORG, name: `skask-b-${tag}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: B.keys.publicKey, software: NEW, ...box },
    { id: OLD.id, organizationId: ORG, name: `skask-old-${tag}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", vmPublicKey: OLD.keys.publicKey, software: BEFORE, ...box },
    { id: THEIRS, organizationId: OTHER_ORG, name: `skask-theirs-${tag}`, status: "running", role: "openclaw", privateIp: "10.0.0.6", software: NEW, ...box },
  ]);
  await db.insert(vmConfig).values([A, B, OLD].map((x, i) => ({ id: cuid(), vmId: x.id, metadata: { displayName: ["Atlas", "Boris", "Olden"][i], channels: [] } })));
  // Nothing in this test reaches a box: an agent is woken with a call that goes nowhere.
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;

  const owner = { userId: OWNER, organizationId: ORG, memberRole: "owner" as const };
  const saved = await saveOrgSkill(owner, { files: [text("SKILL.md", md("house-style")), text("scripts/check.sh", "#!/bin/sh\necho ok\n", true)] });
  assert.ok(saved.ok, "the skill was not saved");
  const SKILL = saved.ok ? saved.id : "";
  const set = await saveOrgNotes(owner, { name: "handbook", title: "Handbook", files: [{ path: "index.md", content: "# Handbook\n" }, { path: "leave.md", content: "Leave policy text.\n" }], always: "index.md" });
  assert.ok(set.ok, "the notes were not saved");
  const NOTES = set.ok ? set.id : "";
  const theirs = await saveOrgSkill({ userId: OUTSIDER, organizationId: OTHER_ORG, memberRole: "owner" }, { files: [text("SKILL.md", md("their-skill"))] });
  const THEIR_SKILL = theirs.ok ? theirs.id : "";

  try {
    console.log("a connected app");
    await check("lists the skills and the sets with versions, files and sizes, and never what is in a file", async () => {
      const skills = await app("skills_list", {});
      const mine = (skills.out.organization as Array<Record<string, unknown>>).find((s) => s.id === SKILL)!;
      assert.deepEqual([mine.name, mine.version, mine.files, mine.canBeRun, mine.forNewAgents, mine.agents], ["house-style", 1, 2, 1, false, 0]);
      assert.ok((skills.out.controlclaw as unknown[]).length > 0, "ControlClaw's own skills are listed");
      const one = await app("skill_get", { id: SKILL });
      assert.deepEqual((one.out.fileList as Array<{ path: string; canBeRun: boolean }>).map((f) => [f.path, f.canBeRun]).sort(), [["SKILL.md", false], ["scripts/check.sh", true]]);
      assert.ok((one.out.fileList as Array<{ bytes: number }>).every((f) => f.bytes > 0));
      const sets = await app("notes_list", {});
      assert.deepEqual((sets.out as unknown as Array<Record<string, unknown>>).map((n) => [n.id, n.name, n.version, n.files, n.hasAlwaysLoadedFile]), [[NOTES, "handbook", 1, 2, true]]);
      const oneSet = await app("notes_get", { id: NOTES });
      assert.deepEqual((oneSet.out.fileList as Array<{ path: string; alwaysLoaded: boolean }>).map((f) => [f.path, f.alwaysLoaded]), [["index.md", true], ["leave.md", false]]);
      for (const [where, r] of [["skills_list", skills], ["skill_get", one], ["notes_list", sets], ["notes_get", oneSet]] as const) noContent(r.out, where);
      // No hash of a file and no settings value either: only the fields named in the tool.
      assert.deepEqual(Object.keys(one.out).sort(), ["afterwardsAPersonDoes", "agents", "bytes", "canBeRun", "description", "fileList", "files", "forNewAgents", "from", "id", "name", "onEveryAgent", "setsControlClawSettings", "title", "updatedAt", "version"]);
    });

    await check("a member reads the lists and who has what, and can change nothing", async () => {
      const who = { userId: MEMBER, role: "member" as const };
      assert.equal((await app("skills_list", {}, who)).isError, false);
      assert.equal((await app("notes_list", {}, who)).isError, false);
      const on = await app("skill_agents_get", { skillId: SKILL }, who);
      assert.deepEqual([on.isError, on.out.howInstallIsConfirmed, (on.out.agents as unknown[]).length], [false, null, 3]);
      for (const [name, input] of [
        ["skill_install", { skillId: SKILL, vmIds: [A.id] }],
        ["skill_install_confirm", { applyId: "aaaaaaaaaaaa", code: "123456" }],
        ["skill_install_cancel", { applyId: "aaaaaaaaaaaa" }],
        ["skill_remove", { skillId: SKILL, vmIds: [A.id] }],
        ["skill_set_for_new_agents", { id: SKILL, on: true }],
      ] as const) {
        const r = await app(name, input, who);
        assert.deepEqual([r.isError, r.out.code], [true, "FORBIDDEN"], name);
      }
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
      // A member's connection is not offered the tools that change something, and a read-only one neither.
      const offered = (role: Role, scopes: string[]) => publicTools({ principal: { ...principal(MEMBER, role), scopes }, codesInConsole: false }).map((t) => t.name);
      for (const name of ["skills_list", "notes_list", "skill_get", "notes_get", "skill_agents_get", "agent_skills_get"]) assert.ok(offered("member", ["cc:read", "cc:write"]).includes(name), name);
      for (const name of ["skill_install", "skill_install_confirm", "skill_install_cancel", "skill_remove", "skill_set_for_new_agents"]) {
        assert.ok(!offered("member", ["cc:read", "cc:write"]).includes(name), `a member is offered ${name}`);
        assert.ok(!offered("owner", ["cc:read"]).includes(name), `a read-only connection is offered ${name}`);
        assert.ok(offered("owner", ["cc:read", "cc:write"]).includes(name), name);
      }
    });

    await check("another organization's skill, set and agents are not there", async () => {
      const who = { userId: OUTSIDER, role: "owner" as const, org: OTHER_ORG };
      for (const [name, input] of [["skill_get", { id: SKILL }], ["notes_get", { id: NOTES }], ["skill_agents_get", { skillId: SKILL }], ["skill_install", { skillId: SKILL, vmIds: [THEIRS] }], ["skill_remove", { skillId: SKILL, vmIds: [THEIRS] }], ["skill_set_for_new_agents", { id: SKILL, on: true }], ["agent_skills_get", { vmId: A.id }]] as const) {
        const r = await app(name, input, who);
        assert.deepEqual([r.isError, r.out.code], [true, "NOT_FOUND"], name);
      }
      // Their own skill on our agent: the agent is not theirs.
      const cross = await app("skill_install", { skillId: THEIR_SKILL, vmIds: [A.id] }, who);
      assert.deepEqual([cross.isError, cross.out.code], [true, "NOT_FOUND"]);
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, OTHER_ORG))).length, 0);
      assert.ok(!JSON.stringify((await app("skills_list", {}, who)).out).includes(SKILL));
    });

    await check("install: started by the app, the code goes to the person, the app passes on what it is told, and the firewall counts the attempts", async () => {
      await wipe();
      const before = await app("skill_agents_get", { skillId: SKILL });
      assert.deepEqual((before.out.agents as Array<Record<string, unknown>>).map((a) => [a.name, a.has, a.canInstallNow, a.whyNot]), [["Atlas", "not_installed", true, null], ["Boris", "not_installed", true, null], ["Olden", "not_installed", false, "The agent's software is too old: update the agent first."]]);
      assert.match(String(before.out.howInstallIsConfirmed), /sends the person a confirmation code/);
      const started = await app("skill_install", { skillId: SKILL, vmIds: [A.id, B.id] });
      assert.equal(started.isError, false, JSON.stringify(started.out));
      const applyId = started.out.applyId as string;
      assert.deepEqual(Object.keys(started.out), ["applyId"]);
      // A code before one was sent: refused, and nothing reaches the firewall.
      const early = await app("skill_install_confirm", { applyId, code: "123456" });
      assert.deepEqual([early.isError, early.out.code], [true, "BAD_REQUEST"]);
      await prepared(A, applyId);
      await prepared(B, applyId);
      await app("skill_agents_get", { skillId: SKILL });
      await answer("apply.propose", { ok: true, status: "awaiting_code", data: { kind: "skill", summary: 'Install the skill "house-style" on 2 agents', sentVia: "dev:654321", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), attemptsLeft: 5 } });
      const waiting = await app("skill_agents_get", { skillId: SKILL });
      const install = waiting.out.install as Record<string, unknown>;
      assert.deepEqual([install.applyId, install.status, install.attemptsLeft, install.sentVia], [applyId, "awaiting_code", 5, "dev"]);
      // Where the code went is said; the code itself never is, also when a dev firewall puts it there.
      assert.ok(!JSON.stringify(waiting.out).includes("654321"), "the code is in a tool's answer");
      // With codes in the console only, the app is sent to the skill's page and is not offered the tool.
      const console_ = withConsoleConfirm(named("skill_agents_get"), { skillId: SKILL }, waiting.out) as Record<string, string>;
      assert.match(console_.confirmInConsole ?? "", new RegExp(`/dashboard/skills/${SKILL}$`));
      const tools = (codesInConsole: boolean) => publicTools({ principal: principal(OWNER, "owner"), codesInConsole }).map((t) => t.name);
      assert.deepEqual([tools(false).includes("skill_install_confirm"), tools(true).includes("skill_install_confirm"), tools(true).includes("skill_install")], [true, false, true]);
      assert.ok(CONFIRM_TOOLS.includes("skill_install_confirm"), "its tries are counted with the other code tools");
      // The code the person read out: on its way to the firewall, which is the one that checks it.
      const sent = await app("skill_install_confirm", { applyId, code: "111111" });
      assert.deepEqual([sent.isError, sent.out.status], [false, "checking"]);
      const [confirm] = await db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, "apply.confirm")));
      assert.ok(confirm, "the code did not go to the firewall");
      // Wrong: the firewall's count comes back, the same one the console's dialog shows.
      await answer("apply.confirm", { ok: false, status: "invalid_code", message: "Wrong code.", data: { attemptsLeft: 4 } });
      const again = (await app("skill_agents_get", { skillId: SKILL })).out.install as Record<string, unknown>;
      assert.deepEqual([again.status, again.attemptsLeft], ["awaiting_code", 4]);
      // The Activity rows of the install name the app it came through.
      const cancelled = await app("skill_install_cancel", { applyId });
      assert.deepEqual([cancelled.isError, cancelled.out.cancelled, (await applyOf(applyId)).status], [false, true, "cancelled"]);
    });

    await check("for new agents and remove: an owner's app can, and each is on Activity as done through the app", async () => {
      await wipe();
      await db.delete(event).where(eq(event.organizationId, ORG));
      assert.deepEqual((await app("skill_set_for_new_agents", { id: NOTES, on: true })).out, { id: NOTES, forNewAgents: true });
      assert.deepEqual((await app("skill_set_for_new_agents", { id: SKILL, on: true })).out, { id: SKILL, forNewAgents: true });
      assert.equal(((await app("notes_list", {})).out as unknown as Array<{ forNewAgents: boolean }>)[0]?.forNewAgents, true);
      await app("skill_set_for_new_agents", { id: SKILL, on: false });
      const events = await db.select().from(event).where(eq(event.organizationId, ORG));
      assert.deepEqual(events.map((e) => e.type).sort(), ["org_notes.default_changed", "org_skill.default_changed", "org_skill.default_changed"]);
      assert.ok(events.every((e) => e.actorUserId === OWNER));
      // Removing from an agent that does not answer: said per agent, nothing thrown.
      const removed = await app("skill_remove", { skillId: SKILL, vmIds: [A.id] });
      assert.equal(removed.isError, false);
      assert.deepEqual((removed.out.agents as Array<Record<string, unknown>>).map((a) => [a.vmId, a.result]), [[A.id, "failed"]]);
    });

    console.log("an agent, through its firewall");
    await check("Off: nothing. Read: the lists and who has what, no asks. Read and ask: the two asks too. No tool takes a code", async () => {
      await setMode("off");
      // The status tool, and the bug reports to ControlClaw, which every mode has (docs/features/bug-reports.md).
      assert.deepEqual((await agentTools()).map((t) => t.name).sort(), ["controlclaw_status", "support_get_report", "support_list_reports", "support_reply", "support_report_bug"]);
      await setMode("read");
      const read = (await agentTools()).map((t) => t.name);
      for (const name of ["skills_list", "skill_get", "skill_agents"]) assert.ok(read.includes(name), name);
      for (const name of ["request_skill_install", "request_skill_remove"]) assert.ok(!read.includes(name), name);
      await setMode("read_and_request");
      const all = await agentTools();
      for (const name of ["skills_list", "skill_get", "skill_agents", "request_skill_install", "request_skill_remove"]) assert.ok(all.some((t) => t.name === name), name);
      // Not one of the agent's tools takes a confirmation code, and none of the app's code tools is offered to it.
      // The one exception is a PAIRING code: what the agent's own channel sent somebody who messaged
      // it, which a person then approves. It is not a confirmation code, and nothing else may be one.
      for (const t of all) {
        let schema = t.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
        if (t.name === "request_channels_approve_pairing") {
          assert.match(JSON.stringify(schema.properties?.code ?? null), /pairing/i, "the pairing code says it is one");
          const { code: _pairing, ...properties } = schema.properties ?? {};
          schema = { ...schema, properties, required: (schema.required ?? []).filter((r) => r !== "code") };
        }
        assert.doesNotMatch(JSON.stringify(schema), /"code"|applyId/, t.name);
      }
      for (const name of [...CONFIRM_TOOLS, "skill_install", "skill_remove", "skill_install_cancel", "skill_set_for_new_agents"]) assert.ok(!all.some((t) => t.name === name), `an agent is offered ${name}`);
    });

    await check("Read mode: it reads its own organization's lists, with no content, and asking is refused", async () => {
      await setMode("read");
      await wipe();
      const list = await tool("skills_list");
      assert.equal(list.isError, false, JSON.stringify(list.out));
      assert.deepEqual(list.out.skills.map((s: Record<string, unknown>) => [s.id, s.name, s.version, s.files, s.canBeRun]), [[SKILL, "house-style", 1, 2, 1]]);
      assert.deepEqual(list.out.notes.map((n: Record<string, unknown>) => [n.id, n.name, n.version, n.files]), [[NOTES, "handbook", 1, 2]]);
      const one = await tool("skill_get", { skill: SKILL });
      assert.deepEqual(one.out.files.map((f: { path: string }) => f.path).sort(), ["SKILL.md", "scripts/check.sh"]);
      const oneSet = await tool("skill_get", { skill: NOTES });
      assert.deepEqual([oneSet.out.kind, oneSet.out.files.length], ["notes", 2]);
      const on = await tool("skill_agents", { skill: SKILL });
      assert.deepEqual(on.out.agents.map((a: Record<string, unknown>) => [a.name, a.you, a.has]), [["Atlas", true, "not_installed"], ["Boris", false, "not_installed"], ["Olden", false, "not_installed"]]);
      for (const [where, r] of [["skills_list", list], ["skill_get", one], ["skill_get notes", oneSet], ["skill_agents", on]] as const) noContent(r.out, `the agent's ${where}`);
      // Another organization's skill is not there for it.
      assert.deepEqual([(await tool("skill_get", { skill: THEIR_SKILL })).out.code, (await tool("skill_agents", { skill: THEIR_SKILL })).out.code], ["NOT_FOUND", "NOT_FOUND"]);
      // Asking in Read mode: the tool is not offered, and a call that names it anyway files nothing.
      for (const name of ["request_skill_install", "request_skill_remove"]) assert.equal((await tool(name, { skill: SKILL, reason: "I want it." })).isError, true, name);
      assert.equal((await db.select().from(permissionRequest).where(eq(permissionRequest.organizationId, ORG))).length, 0);
    });

    await check("an agent that passes a code is refused, and nothing is filed", async () => {
      await setMode("read_and_request");
      await wipe();
      for (const extra of [{ code: "123456" }, { applyId: "aaaaaaaaaaaa", code: "123456" }, { confirm: "123456" }]) {
        const r = await tool("request_skill_install", { skill: SKILL, reason: "Here is the code.", ...extra });
        assert.deepEqual([r.isError, r.out.code], [true, "BAD_REQUEST"], JSON.stringify(extra));
      }
      assert.equal(requestSkillInstallSchema.safeParse({ skill: SKILL, reason: "r", code: "123456" }).success, false);
      // The app's code tool, named by an agent: it does not exist on the agent's server.
      const direct = await tool("skill_install_confirm", { applyId: "aaaaaaaaaaaa", code: "123456" });
      assert.deepEqual([direct.isError, direct.out.code], [true, "NOT_OFFERED"]);
      assert.equal((await db.select().from(permissionRequest).where(eq(permissionRequest.organizationId, ORG))).length, 0);
      assert.equal((await db.select().from(firewallCommand).where(eq(firewallCommand.mitmVmId, FW))).length, 0);
    });

    await check("an ask is a card and nothing else: the names are ours, the reason is the agent's, and the card reads the rest from the console", async () => {
      await wipe();
      const r = await tool("request_skill_install", { skill: SKILL, agentIds: [B.id, A.id, OLD.id], reason: "The team asked me to write ‮like‬ this." });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      const row = await requestRow(r.out.requestId);
      assert.deepEqual([row.kind, row.status, row.vmId], ["settings_change", "pending", A.id]);
      assert.equal(row.title, "Install the skill house-style on 3 agents");
      assert.ok(isSkillAsk(row.proposal));
      const proposal = row.proposal as unknown as SkillAskProposal;
      assert.deepEqual([proposal.family, proposal.item.id, proposal.item.version, proposal.targets.map((t) => [t.name, t.self]).sort()], ["skill_install", SKILL, 1, [["Atlas", true], ["Boris", false], ["Olden", false]]]);
      // The characters that turn text around are taken out of the agent's words; the label says whose they are.
      const reason = (row.detail as Array<[string, string]>).find(([k]) => /written by the agent/.test(k));
      assert.deepEqual(reason, ["The agent's reason (written by the agent)", "The team asked me to write like this."]);
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0, "asking started an install");
      // The card: name, version, how many files and how many can be run, each agent as it is now.
      const d = await skillAskDetails(ORG, "owner", row.id);
      assert.deepEqual([d.item?.name, d.item?.version, d.item?.files, d.item?.runnable, d.item?.changed, d.codeHow], ["house-style", 1, 2, 1, false, "code"]);
      assert.deepEqual(d.targets.map((t) => [t.name, t.self, t.has, t.problem]).sort(), [["Atlas", true, "none", null], ["Boris", false, "none", null], ["Olden", false, "none", "Its software is too old to install this with a confirmation code. Update the agent first."]]);
      assert.equal(filesLine(2, 1, "skill"), "2 files, 1 of which can be run on the agent.");
      assert.equal(filesLine(2, 0, "notes"), "2 files of Markdown. Notes are read, never run.");
      // A member sees the card and is not told how the code would go; another organization does not see it.
      assert.equal((await skillAskDetails(ORG, "member", row.id)).codeHow, null);
      await assert.rejects(skillAskDetails(OTHER_ORG, "owner", row.id), /NOT_FOUND|Not Found/i);
      // The same ask again is the same request; a second one about this skill waits behind it.
      const same = await tool("request_skill_install", { skill: SKILL, agentIds: [A.id, B.id, OLD.id], reason: "Again." });
      assert.deepEqual([same.out.requestId, same.out.deduped], [row.id, true]);
      assert.equal((await tool("request_skill_remove", { skill: SKILL, reason: "Or take it off." })).out.code, "CONFLICT");
      assert.equal((await tool("request_skill_install", { skill: SKILL, agentIds: [B.id], reason: "From the peer." }, B.id)).out.code, "CONFLICT");
      // Agents of another organization cannot be named.
      await clearRequests();
      assert.equal((await tool("request_skill_install", { skill: SKILL, agentIds: [THEIRS], reason: "r" })).out.code, "NOT_FOUND");
      assert.equal((await tool("request_skill_install", { skill: THEIR_SKILL, reason: "r" })).out.code, "NOT_FOUND");
      assert.equal(skillAskTitle({ family: "skill_remove", item: { id: "x", kind: "notes", name: "handbook", title: "Handbook", version: 2, hash: "h" }, targets: [{ id: A.id, name: "Atlas", self: true }], agentName: "Atlas" }), "Remove the shared notes Handbook from Atlas (itself)");
    });

    await check("a connected app can deny an ask and cannot approve it; a person approves in the console, as for a template ask", async () => {
      await wipe();
      const r = await tool("request_skill_install", { skill: SKILL, reason: "r" });
      const viaApp = await app("requests_resolve", { id: r.out.requestId, decision: "approved" });
      assert.deepEqual([viaApp.isError, viaApp.out.code], [true, "FORBIDDEN"]);
      assert.equal((await requestRow(r.out.requestId)).status, "pending");
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
      // The same call from the console (no MCP call around it) is the person's own, and goes through.
      const inConsole = await clientOf(OWNER, "owner").requests.resolvePermissionRequest({ id: r.out.requestId, decision: "approved" });
      assert.equal(inConsole.status, "applied");
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 1);
      // A member cannot approve at all.
      await wipe();
      const second = await tool("request_skill_remove", { skill: NOTES, reason: "r" });
      await assert.rejects(clientOf(MEMBER, "member").requests.resolvePermissionRequest({ id: second.out.requestId, decision: "approved" }), /Insufficient permissions/);
      // Denying through the app works, and the same ask is then refused for a day.
      const denied = await app("requests_resolve", { id: second.out.requestId, decision: "denied" });
      assert.equal(denied.isError, false, JSON.stringify(denied.out));
      assert.equal((await requestRow(second.out.requestId)).status, "denied");
      const asked = await tool("request_skill_remove", { skill: NOTES, reason: "Please." });
      assert.deepEqual([asked.isError, asked.out.code], [true, "CONFLICT"]);
      assert.match(asked.out.message, /denied this/);
    });

    await check("approving an install starts the console's coded install as the approver: the agents that can take it, and the code stays the person's", async () => {
      await wipe();
      await db.delete(event).where(eq(event.organizationId, ORG));
      const r = await tool("request_skill_install", { skill: SKILL, agentIds: [A.id, B.id, OLD.id], reason: "r" });
      const done = await approve(r.out.requestId);
      assert.equal(done.status, "applied", done.applyError ?? "");
      const applyId = (done.proposal as unknown as SkillAskProposal).result?.applyId ?? "";
      const apply = await applyOf(applyId);
      // Olden's software is too old: left out, as the card said. The approver's name is on the install.
      assert.deepEqual([apply.kind, apply.status, [...apply.vmIds].sort(), apply.createdByUserId, apply.install?.phase], ["install", "live", [A.id, B.id].sort(), OWNER, "preparing"]);
      assert.equal((await db.select().from(agentSkill).where(eq(agentSkill.organizationId, ORG))).length, 0, "nothing is installed by approving");
      // The agent reads that it was approved, and nothing about a code or the install's id.
      const status = await tool("request_status", { requestId: r.out.requestId });
      assert.equal(status.out.status, "applied");
      assert.match(status.out.started.next, /confirmed it with the code their firewall sends them, or at once where no code can be sent/);
      assert.doesNotMatch(JSON.stringify(status.out), new RegExp(applyId));
      // The code is asked for by the firewall and typed by the person, on the skill's page.
      await prepared(A, applyId);
      await prepared(B, applyId);
      await clientOf(OWNER, "owner").skills.onAgents.get({ skillId: SKILL });
      await answer("apply.propose", { ok: true, status: "awaiting_code", data: { kind: "skill", summary: "Install", sentVia: "telegram:Olga", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), attemptsLeft: 5 } });
      assert.equal((await applyOf(applyId)).install?.phase, "awaiting_code");
      // The agent sees that one is under way, and still nothing of the code.
      const on = await tool("skill_agents", { skill: SKILL });
      assert.equal(on.out.installUnderWay, "awaiting_code");
      assert.doesNotMatch(JSON.stringify(on.out), /telegram|attemptsLeft|sentVia|summary/);
      // On Activity: the ask and its outcome, by the approver.
      const types = (await db.select().from(event).where(eq(event.organizationId, ORG))).map((e) => [e.type, e.actorUserId]);
      assert.ok(types.some(([t, by]) => t === "settings_change.applied" && by === OWNER), JSON.stringify(types));
      // Every agent call is a row on Activity → MCP, the asks among them.
      const calls = await db.select().from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
      for (const name of ["request_skill_install", "skill_agents", "request_status"]) assert.ok(calls.some((c) => (c.detail as { tool?: string } | null)?.tool === name), `no Activity row for ${name}`);
    });

    await check("approving when nothing can take it, or after the skill changed or was deleted, does nothing and says why", async () => {
      await wipe();
      const old = await tool("request_skill_install", { skill: SKILL, agentIds: [OLD.id], reason: "r" });
      const none = await approve(old.out.requestId);
      assert.deepEqual([none.status, /cannot install it now/.test(none.applyError ?? "")], ["failed", true]);
      await wipe();
      const r = await tool("request_skill_install", { skill: SKILL, reason: "r" });
      const next = await saveOrgSkill(owner, { id: SKILL, files: [text("SKILL.md", md("house-style", "A new body.")), text("scripts/check.sh", "#!/bin/sh\necho ok\n", true), text("scripts/more.sh", "#!/bin/sh\ntrue\n", true)] });
      assert.ok(next.ok);
      const d = await skillAskDetails(ORG, "owner", r.out.requestId);
      assert.deepEqual([d.item?.changed, d.item?.version, d.item?.files, d.item?.runnable], [true, 2, 3, 2]);
      const done = await approve(r.out.requestId);
      assert.deepEqual([done.status, /changed or deleted since the agent asked/.test(done.applyError ?? "")], ["failed", true]);
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
      // Saved again between the card's check and the install: the install is of the version shown, or of none.
      await wipe();
      const raced = await tool("request_skill_install", { skill: SKILL, reason: "r" });
      const settledRace = await runResolvePermissionRequest(ORG, { id: raced.out.requestId }, "approved", { resolvedBy: "user", actorUserId: OWNER });
      const { startSkillInstall } = await import("@/app/(skills)/lib/skill-apply.server");
      const lost = await applySkillAsk(settledRace!, { userId: OWNER, memberRole: "owner" }, {
        install: async (actor, input) => {
          await db.delete(orgSkillRate).where(eq(orgSkillRate.organizationId, ORG));
          const newer = await saveOrgSkill(owner, { id: SKILL, files: [text("SKILL.md", md("house-style", "Yet another body."))] });
          assert.ok(newer.ok);
          return startSkillInstall(actor, input);
        },
      });
      assert.deepEqual([lost.status, /changed after the agent asked for it, so nothing was installed/.test(lost.applyError ?? "")], ["failed", true]);
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
      // A member's approval is not carried out even if the request reached this far.
      await wipe();
      const again = await tool("request_skill_install", { skill: SKILL, reason: "r" });
      const byMember = await approve(again.out.requestId, { userId: MEMBER, memberRole: "member" });
      assert.deepEqual([byMember.status, /Only an owner or admin/.test(byMember.applyError ?? "")], ["failed", true]);
      assert.equal((await db.select().from(skillApply).where(eq(skillApply.organizationId, ORG))).length, 0);
    });

    await check("approving a remove takes it off without a code, and says so when an agent did not answer", async () => {
      await wipe();
      await db.insert(agentSkill).values({ id: cuid(), organizationId: ORG, vmId: A.id, kind: "notes", name: "handbook", source: "organization", skillId: NOTES, versionId: null, hash: "a".repeat(64), state: "installed" });
      const r = await tool("request_skill_remove", { skill: NOTES, reason: "It is out of date." });
      assert.equal((await requestRow(r.out.requestId)).title, "Remove the shared notes Handbook from Atlas (itself)");
      const d = await skillAskDetails(ORG, "owner", r.out.requestId);
      assert.deepEqual([d.family, d.codeHow, d.item?.kind, d.item?.runnable, d.targets.map((t) => [t.has, t.problem])], ["skill_remove", null, "notes", 0, [["older", null]]]);
      // The agent does not answer in this test: the request ends as not carried out, with the console's words.
      const done = await approve(r.out.requestId);
      assert.deepEqual([done.status, typeof done.applyError], ["failed", "string"]);
      assert.equal((await db.select().from(firewallCommand).where(eq(firewallCommand.mitmVmId, FW))).length, 0, "a remove asked the firewall for a code");
      // With an agent that answers, it is removed and the agent that asked reads the count.
      await wipe();
      await db.insert(agentSkill).values({ id: cuid(), organizationId: ORG, vmId: A.id, kind: "notes", name: "handbook", source: "organization", skillId: NOTES, versionId: null, hash: "a".repeat(64), state: "installed" });
      const second = await tool("request_skill_remove", { skill: NOTES, agentIds: [A.id, B.id], reason: "r" });
      const settled = await runResolvePermissionRequest(ORG, { id: second.out.requestId }, "approved", { resolvedBy: "user", actorUserId: OWNER });
      // Boris has no record of the set: he is left out, as the card said, and is never sent a remove by name.
      assert.deepEqual((await skillAskDetails(ORG, "owner", second.out.requestId)).targets.map((t) => [t.name, t.problem]).sort(), [["Atlas", null], ["Boris", "It does not have it, so there is nothing to remove."]]);
      const sentTo: string[][] = [];
      const removed = await applySkillAsk(settled!, { userId: OWNER, memberRole: "owner" }, { remove: async (_actor, input) => (sentTo.push(input.vmIds), input.vmIds.map((vmId) => ({ vmId, result: "removed" as const, message: null }))) });
      assert.deepEqual([removed.status, sentTo], ["applied", [[A.id]]]);
      const status = await tool("request_status", { requestId: second.out.requestId });
      assert.deepEqual([status.out.started.removedFrom, status.out.started.notRemovedFrom], [1, 0]);
      // Nobody has it: nothing is sent at all.
      await wipe();
      const third = await tool("request_skill_remove", { skill: SKILL, agentIds: [B.id], reason: "r" });
      const nothing = await approve(third.out.requestId);
      assert.deepEqual([nothing.status, /nothing to remove/.test(nothing.applyError ?? "")], ["failed", true]);
    });

    await check("the caps are the ones template asks have: waiting per agent, and the same ask after a deny", async () => {
      await wipe();
      // Each ask is about another skill, since one skill takes one waiting ask.
      const ids: string[] = [];
      for (let i = 0; i < MAX_PENDING_PER_AGENT + 1; i++) {
        const s = await saveOrgSkill(owner, { files: [text("SKILL.md", md(`cap-skill-${i}`))] });
        assert.ok(s.ok);
        if (s.ok) ids.push(s.id);
        await db.delete(orgSkillRate).where(eq(orgSkillRate.organizationId, ORG));
      }
      const outs = [];
      for (const id of ids) outs.push(await tool("request_skill_install", { skill: id, reason: "r" }));
      assert.deepEqual(outs.map((o) => o.isError), [...Array(MAX_PENDING_PER_AGENT).fill(false), true]);
      assert.equal(outs[MAX_PENDING_PER_AGENT]!.out.code, "TOO_MANY_REQUESTS");
    });
  } finally {
    globalThis.fetch = realFetch;
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    for (const id of [OWNER, MEMBER, OUTSIDER]) await db.delete(user).where(eq(user.id, id));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}
void main();
