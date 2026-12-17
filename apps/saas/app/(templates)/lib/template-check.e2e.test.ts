/**
 * DB-backed test for testing an agent after a template was applied (docs/features/agent-templates.md,
 * "Testing an agent"): what the console sends to the firewall, what each of the firewall's answers
 * does, and what it keeps of the firewall's report. The firewall is stood in for; its own tests are
 * in rust/bins/mitm-agent/src/integrations/doctor/tplcheck.rs.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/template-check.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { llmCredential } from "@/lib/db/schema/llm";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { firewallHeartbeatSchema } from "@/app/(mitm)/lib/firewall.schema";
import { agentBatch, agentBatchItem } from "@/lib/db/schema/agent-batch";
import { batchCheckView, openCheckReport, startBatchCheck, cancelTemplateCheck, confirmTemplateCheckCode, onCheckCommandResult, recordTemplateChecks, startTemplateCheck, templateCheckView } from "./template-check.server";
import { templateChecksBeatSchema } from "./template-check.schema";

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

const FW = cuid(), AGENT = cuid(), OTHER_AGENT = cuid(), FOREIGN = cuid();
const OWNER = `test-tplcheck-owner-${cuid().slice(0, 8)}`;
const INCLUDED = cuid(), OPENAI = cuid();
let ORG = "", OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const FEATURES = ["templates", "templates_apply", "templates_code", "templates_check"];
const APPLIED: VmConfigMetadata = { template: "software-factory", displayName: "Atlas", channels: [], templateRun: { at: new Date(Date.now() - 3600_000).toISOString(), state: "applied", template: "software-factory", result: "changed", steps: [{ id: "soul", status: "changed" }], needs: [], restart: null } as never };
const CAN = { supported: true, applyCode: true, templateCheck: true, progress: null, at: new Date().toISOString() };
const MODEL = "anthropic/claude-haiku-4.5";

const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const metadata = async (id = AGENT) => (await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, id)))[0]?.metadata ?? null;
const commands = (action?: string) => db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), ...(action ? [eq(firewallCommand.action, action)] : []))).orderBy(desc(firewallCommand.createdAt));
const view = (role: "owner" | "member" = "owner") => templateCheckView(ORG, AGENT, role);
async function fresh(meta: VmConfigMetadata = APPLIED) {
  await db.update(vmConfig).set({ metadata: meta }).where(eq(vmConfig.vmId, AGENT));
  await db.update(vmConfig).set({ metadata: APPLIED }).where(eq(vmConfig.vmId, OTHER_AGENT));
  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, FW));
  await db.delete(event).where(eq(event.organizationId, ORG));
  await db.update(vm).set({ software: { features: FEATURES } as never, status: "running" }).where(eq(vm.id, AGENT));
  await db.update(vm).set({ status: "running", lastSeenAt: new Date(), updateState: CAN }).where(eq(vm.id, FW));
}
async function answer(action: "tplcheck.propose" | "tplcheck.confirm", result: { ok: boolean; status: string; message?: string; data?: Record<string, unknown> }, from = { id: FW, organizationId: ORG }) {
  const [row] = await commands(action);
  assert.ok(row, `no ${action} was sent`);
  await onCheckCommandResult(from, { ...row, result: result as never });
  return row;
}
const beat = (agents: Array<Record<string, unknown>>) => templateChecksBeatSchema.parse({ consent: ["included-ai-tokens:anthropic"], waiting: null, agents });
const said = (over: Record<string, unknown> = {}) => ({ vmId: AGENT, checkId: "chk-0123456789abcdef", at: new Date().toISOString(), state: "done", verdict: "works-with-notes", findings: [{ probe: "tool", step: "gh", status: "note" }, { probe: "verify", step: null, status: "ok" }, { probe: "file", step: "not-a-step", status: "ok" }], cli: "claude", model: MODEL, ...over });

async function main() {
  ORG = await createThrowawayOrg("tplcheck");
  OTHER_ORG = await createThrowawayOrg("tplcheck2");
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tplcheck-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), updateState: CAN, ...box },
    { id: AGENT, organizationId: ORG, name: "atlas", domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: generateEd25519Keypair().publicKey, software: { features: FEATURES } as never, ...box },
    { id: OTHER_AGENT, organizationId: ORG, name: "bruno", domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: generateEd25519Keypair().publicKey, software: { features: FEATURES } as never, ...box },
    { id: FOREIGN, organizationId: OTHER_ORG, name: "foreign", domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.5", vmPublicKey: generateEd25519Keypair().publicKey, software: { features: FEATURES } as never, ...box },
  ]);
  await db.insert(vmConfig).values([{ id: cuid(), vmId: AGENT, metadata: APPLIED }, { id: cuid(), vmId: OTHER_AGENT, metadata: APPLIED }, { id: cuid(), vmId: FOREIGN, metadata: APPLIED }]);
  await db.insert(llmCredential).values([
    { id: INCLUDED, organizationId: ORG, provider: "controlclaw_included", kind: "api_key", placeholder: "vck-cc-included-AbCd1234xYz09Qwe", state: "active" },
    { id: OPENAI, organizationId: ORG, provider: "openai", kind: "api_key", placeholder: "sk-placeholder-openai-0000000000", state: "active" },
  ]);

  try {
    console.log("What the card offers");
    await check("after an apply the card asks; only credentials Claude Code can use, with Anthropic models; a member cannot start", async () => {
      await fresh();
      const v = await view();
      assert.deepEqual([v.hasTemplate, v.canStart, v.suggest, v.unavailable, v.last], [true, true, true, null, null]);
      assert.deepEqual(v.credentials.map((c) => c.id), [INCLUDED], "an OpenAI key is not offered: a test runs with Claude Code");
      assert.ok(v.credentials[0]!.models.length > 0 && v.credentials[0]!.models.every((m) => m.id.startsWith("anthropic/")));
      const m = await view("member");
      assert.deepEqual([m.canStart, m.suggest, m.credentials.length], [false, false, 0]);
      await assert.rejects(startTemplateCheck({ ...owner(), memberRole: "member" }, { vmId: AGENT, credentialId: INCLUDED, model: MODEL }));
    });
    await check("why a test cannot be asked for: no template, old agent, old firewall, firewall away, no credential", async () => {
      await fresh({ displayName: "Atlas", channels: [] });
      assert.deepEqual([(await view()).hasTemplate, (await view()).unavailable], [false, "no-template"]);
      await fresh();
      await db.update(vm).set({ software: { features: ["templates"] } as never }).where(eq(vm.id, AGENT));
      assert.equal((await view()).unavailable, "agent-old");
      await fresh();
      await db.update(vm).set({ updateState: { ...CAN, templateCheck: false } }).where(eq(vm.id, FW));
      assert.equal((await view()).unavailable, "firewall-old");
      await assert.rejects(startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL }), /Update your firewall first/);
      await db.update(vm).set({ updateState: CAN, lastSeenAt: new Date(Date.now() - 3600_000) }).where(eq(vm.id, FW));
      assert.equal((await view()).unavailable, "firewall-off");
      await fresh();
      await db.update(llmCredential).set({ state: "revoked" as never }).where(eq(llmCredential.id, INCLUDED));
      assert.equal((await view()).unavailable, "no-credential");
      await db.update(llmCredential).set({ state: "active" }).where(eq(llmCredential.id, INCLUDED));
      assert.equal((await commands()).length, 0);
    });

    console.log("Asking, and the firewall's answers");
    await check("the firewall is told ids only: agents, Claude Code, the credential's id and the model", async () => {
      await fresh();
      await assert.rejects(startTemplateCheck(owner(), { vmId: AGENT, credentialId: OPENAI, model: "gpt-6.1" }), /Claude Code/);
      await assert.rejects(startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: "openai/gpt-5.4-mini" }), /Claude Code/);
      await assert.rejects(startTemplateCheck(owner(), { vmId: FOREIGN, credentialId: INCLUDED, model: MODEL }), /None of these agents/);
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      const [command] = await commands("tplcheck.propose");
      const ask = (await metadata())!.templateCheckAsk!;
      assert.deepEqual(command!.payload, { changeId: ask.id, agents: [AGENT], cli: "claude", credentialId: INCLUDED, model: MODEL });
      assert.equal((await view()).ask?.status, "queued");
    });
    await check("the first time: the firewall's line is shown, a wrong code counts down, the right one starts the test", async () => {
      await answer("tplcheck.propose", { ok: true, status: "awaiting_code", data: { summary: "Let Claude Code test atlas (atlas.vm.controlclaw.com) after a template was applied, using your included AI tokens", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } });
      let v = await view();
      assert.deepEqual([v.ask?.status, v.ask?.sentVia, v.ask?.attemptsLeft], ["awaiting_code", "telegram:Marco", 5]);
      assert.match(v.ask!.summary!, /^Let Claude Code test atlas/);
      await assert.rejects(confirmTemplateCheckCode({ ...owner(), memberRole: "member" }, { vmId: AGENT, code: "123456" }));
      await confirmTemplateCheckCode(owner(), { vmId: AGENT, code: "000000" });
      const [confirm] = await commands("tplcheck.confirm");
      assert.deepEqual(confirm!.payload, { changeId: (await metadata())!.templateCheckAsk!.id }, "the code is not in the payload");
      assert.equal((await view()).ask?.checking, true);
      await assert.rejects(confirmTemplateCheckCode(owner(), { vmId: AGENT, code: "000000" }), /already being checked/);
      await answer("tplcheck.confirm", { ok: false, status: "invalid_code", data: { attemptsLeft: 4 } });
      v = await view();
      assert.deepEqual([v.ask?.status, v.ask?.attemptsLeft, v.ask?.checking], ["awaiting_code", 4, false]);
      await db.delete(firewallCommand).where(eq(firewallCommand.action, "tplcheck.confirm"));
      await confirmTemplateCheckCode(owner(), { vmId: AGENT, code: "123456" });
      await answer("tplcheck.confirm", { ok: true, status: "queued", data: { agents: [{ vmId: AGENT, checkId: "chk-0123456789abcdef" }], tofu: false } });
      v = await view();
      assert.equal(v.ask, null);
      assert.deepEqual([v.last?.state, v.last?.checkId, v.last?.noCode, v.suggest], ["queued", "chk-0123456789abcdef", false, false]);
      const asked = (await db.select().from(event).where(eq(event.organizationId, ORG))).find((e) => e.type === "template.check_asked")!;
      assert.ok(asked, "Activity has the row");
      assert.deepEqual([(asked.payload as { vmId?: string }).vmId, asked.actorUserId], [AGENT, OWNER]);
    });
    await check("later: no code, the test is queued at once; with nobody approved the card says no code was asked", async () => {
      await fresh();
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      await answer("tplcheck.propose", { ok: true, status: "queued", data: { agents: [{ vmId: AGENT, checkId: "chk-aaaaaaaaaaaaaaaa" }], consent: "held", left: [] } });
      assert.deepEqual([(await view()).ask, (await view()).last?.state, (await view()).last?.noCode], [null, "queued", false]);
      await fresh();
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      await answer("tplcheck.propose", { ok: true, status: "queued", data: { agents: [{ vmId: AGENT, checkId: "chk-bbbbbbbbbbbbbbbb" }], tofu: true } });
      assert.equal((await view()).last?.noCode, true);
    });
    await check("refusals are said in the console's own words; too many wrong codes, an expired code and cancel end the request", async () => {
      await fresh();
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      await answer("tplcheck.propose", { ok: false, status: "failed", message: "x", data: { left: [{ vmId: AGENT, why: "recent" }] } });
      assert.match((await view()).ask!.error!, /less than 10 minutes ago/);
      await cancelTemplateCheck(owner(), AGENT);
      assert.equal((await view()).ask, null);
      for (const [result, words] of [[{ ok: false, status: "invalid_code", data: { attemptsLeft: 0 } }, /Too many wrong codes/], [{ ok: false, status: "expired" }, /code expired/]] as const) {
        await fresh();
        await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
        await answer("tplcheck.propose", { ok: true, status: "awaiting_code", data: { summary: "s", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } });
        await confirmTemplateCheckCode(owner(), { vmId: AGENT, code: "000000" });
        await answer("tplcheck.confirm", result as never);
        assert.match((await view()).ask!.error!, words);
        await assert.rejects(confirmTemplateCheckCode(owner(), { vmId: AGENT, code: "123456" }), /No test is waiting/);
      }
      await fresh();
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      await cancelTemplateCheck(owner(), AGENT);
      assert.equal((await commands("tplcheck.cancel")).length, 1);
      // An answer that arrives after the cancel changes nothing.
      await answer("tplcheck.propose", { ok: true, status: "queued", data: { agents: [{ vmId: AGENT, checkId: "chk-cccccccccccccccc" }] } });
      assert.equal((await view()).last, null);
      // Another organization's firewall cannot settle this organization's request.
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      await answer("tplcheck.propose", { ok: true, status: "queued", data: { agents: [{ vmId: AGENT, checkId: "chk-dddddddddddddddd" }] } }, { id: FW, organizationId: OTHER_ORG });
      assert.equal((await view()).ask?.status, "queued");
    });

    console.log("The firewall's report on the heartbeat");
    await check("a verdict and findings by name are kept; a step the template does not have is dropped; the words are the console's", async () => {
      await fresh();
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said()]));
      const v = await view();
      assert.deepEqual([v.last?.state, v.last?.verdict, v.suggest, v.canOpenReport], ["done", "works-with-notes", false, true]);
      assert.deepEqual(v.last!.findings.map((f) => f.status), ["note", "ok", "ok"]);
      assert.match(v.last!.findings[0]!.text, /^An installed tool \(step ".+"\): a note$/);
      assert.equal(v.last!.findings[1]!.text, "The steps' own checks: fine");
      assert.equal(v.last!.findings[2]!.text, "A file: fine", "a step id the agent's template does not have is not shown");
      assert.equal((await metadata())!.templateCheck!.findings[2]!.step, null);
      const rows = (await db.select().from(event).where(eq(event.organizationId, ORG))).filter((e) => e.type === "template.checked");
      assert.equal(rows.length, 1);
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said()]));
      assert.equal((await db.select().from(event).where(eq(event.organizationId, ORG))).filter((e) => e.type === "template.checked").length, 1, "the same report on the next beat is not a second row");
    });
    await check("nothing free-form gets in: a sentence, an unknown command, a verdict outside the list, another organization's agent", async () => {
      await fresh();
      assert.equal(templateChecksBeatSchema.safeParse({ consent: [], agents: [{ ...said(), findings: [{ probe: "tool", step: null, status: "note", text: "gh is missing" }] }] }).success, true);
      assert.ok(!JSON.stringify(templateChecksBeatSchema.parse({ consent: [], agents: [{ ...said(), findings: [{ probe: "tool", step: null, status: "note", text: "gh is missing" }], report: "free text" }] })).includes("missing"), "a sentence is dropped by the schema");
      for (const bad of [{ findings: [{ probe: "shell", step: null, status: "ok" }] }, { verdict: "perfect" }, { state: "hacked" }, { model: "x y <script>" }, { findings: Array.from({ length: 11 }, () => ({ probe: "tool", step: null, status: "ok" })) }]) {
        assert.equal(templateChecksBeatSchema.safeParse({ consent: [], agents: [{ ...said(), ...bad }] }).success, false, JSON.stringify(bad).slice(0, 60));
      }
      // The whole heartbeat still passes when this one field does not fit: the report is dropped, not the beat.
      const whole = firewallHeartbeatSchema.safeParse({ template_checks: { consent: [], agents: [{ ...said(), verdict: "perfect" }] } });
      if (whole.success) assert.equal(whole.data.template_checks, undefined);
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ vmId: FOREIGN, verdict: "needs-attention" })]));
      assert.equal((await metadata(FOREIGN))!.templateCheck, undefined, "an agent of another organization is not written");
    });
    await check("the card asks again after the template is applied again; a state that is not a report shows no findings", async () => {
      await fresh({ ...APPLIED, templateRun: { ...(APPLIED.templateRun as object), at: new Date(Date.now() + 60_000).toISOString() } as never });
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ at: new Date().toISOString() })]));
      assert.equal((await view()).suggest, true);
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ checkId: "chk-eeeeeeeeeeeeeeee", at: new Date(Date.now() + 120_000).toISOString(), state: "failed", verdict: "works", findings: [{ probe: "tool", step: null, status: "ok" }] })]));
      const v = await view();
      assert.deepEqual([v.last?.state, v.last?.verdict, v.last?.findings.length], ["failed", null, 0]);
      // An older report (a firewall back from a backup) does not replace a newer one.
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ checkId: "chk-ffffffffffffffff", at: new Date(Date.now() - 86_400_000).toISOString() })]));
      assert.equal((await view()).last?.checkId, "chk-eeeeeeeeeeeeeeee");
    });
    await check("nothing waits for ever, and a member gets no dialog: an unanswered request and an expired code read as not tested", async () => {
      await fresh();
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      assert.equal((await view("member")).ask, null, "the request and its code are not shown to someone who cannot act on them");
      assert.equal((await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 2 * 60_000))).ask?.status, "queued");
      const late = await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 4 * 60_000));
      assert.deepEqual([late.ask?.status, /didn’t answer/.test(late.ask?.error ?? "")], ["failed", true]);
      await answer("tplcheck.propose", { ok: true, status: "awaiting_code", data: { summary: "s", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } });
      const expired = await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 11 * 60_000));
      assert.deepEqual([expired.ask?.status, /code expired/.test(expired.ask?.error ?? "")], ["failed", true]);
      await cancelTemplateCheck(owner(), AGENT);
      assert.equal((await view()).ask, null);
    });

    await check("a test the firewall stops reporting on does not hold the card: it reads as no answer and can be asked again", async () => {
      await fresh();
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ state: "running", verdict: null, findings: [] })]));
      assert.equal((await view()).last?.state, "running");
      await db.update(vm).set({ lastSeenAt: new Date(Date.now() + 21 * 60_000) }).where(eq(vm.id, FW));
      const later = await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 21 * 60_000));
      assert.deepEqual([later.last?.state, later.canStart], ["lost", true], "the Test button is back");
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ state: "queued", verdict: null, findings: [] })]));
      assert.equal((await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 2 * 3600_000))).last?.state, "queued", "a test can wait its turn behind a batch");
      assert.equal((await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 6 * 3600_000))).last?.state, "lost");
    });
    await check("after seven days the report is gone from the firewall, and the card offers no link to it", async () => {
      await fresh();
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said()]));
      assert.deepEqual([(await view()).canOpenReport, (await view()).last?.reportKept], [true, true]);
      const old = await templateCheckView(ORG, AGENT, "owner", new Date(Date.now() + 8 * 86_400_000));
      assert.deepEqual([old.canOpenReport, old.last?.reportKept, old.last?.verdict], [false, false, "works-with-notes"]);
      await assert.rejects(openCheckReport({ ...owner(), email: null }, AGENT, new Date(Date.now() + 8 * 86_400_000)), /7 days and has expired/);
    });
    await check("the report opens for an agent that has no Doctor access: nothing tells the owner to update the agent", async () => {
      await fresh();
      await db.update(vm).set({ saasPrivateKey: generateEd25519Keypair().privateKey, hostname: "mitm-test.vm.controlclaw.com" } as never, ).where(eq(vm.id, FW)).catch(() => undefined);
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said()]));
      const outcome = await openCheckReport({ ...owner(), email: null }, AGENT).then((r) => r.url, (e: Error) => e.message);
      assert.doesNotMatch(outcome, /Update this agent/);
    });
    await check("a second request does not silently drop the first one's code: the first is told a newer one replaced it", async () => {
      await fresh();
      await startTemplateCheck(owner(), { vmId: AGENT, credentialId: INCLUDED, model: MODEL });
      await answer("tplcheck.propose", { ok: true, status: "awaiting_code", data: { summary: "s", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } });
      await startTemplateCheck(owner(), { vmId: OTHER_AGENT, credentialId: INCLUDED, model: MODEL });
      const first = await view();
      assert.deepEqual([first.ask?.status, /A newer test request replaced this one/.test(first.ask?.error ?? "")], ["failed", true]);
      await assert.rejects(confirmTemplateCheckCode(owner(), { vmId: AGENT, code: "123456" }), /No test is waiting/);
      assert.equal((await metadata(OTHER_AGENT))!.templateCheckAsk!.status, "queued");
    });

    console.log("One question for a batch");
    await check("every agent of the batch with its template applied is asked for at once, with one request and one code", async () => {
      await fresh();
      const batchId = cuid();
      await db.insert(agentBatch).values({ id: batchId, organizationId: ORG, createdByUserId: OWNER, template: "software-factory", status: "finished" as never });
      await db.insert(agentBatchItem).values([
        { id: cuid(), batchId, position: 0, name: "Atlas", slug: "atlas", state: "created" as never, vmId: AGENT },
        { id: cuid(), batchId, position: 1, name: "Bruno", slug: "bruno", state: "created" as never, vmId: OTHER_AGENT },
        { id: cuid(), batchId, position: 2, name: "Failed row", slug: "failed", state: "failed" as never, vmId: null },
      ]);
      await assert.rejects(batchCheckView({ ...owner(), memberRole: "member" }, batchId));
      let b = await batchCheckView(owner(), batchId);
      assert.deepEqual([b.ready, b.canStart, b.ask, b.agents.map((a) => a.state).join()], [2, true, null, "none,none"]);
      await assert.rejects(batchCheckView({ ...owner(), organizationId: OTHER_ORG }, batchId).then((v) => { if (v.agents.length === 0) throw new Error("no agents of another organization's batch"); }));
      await startBatchCheck(owner(), { batchId, credentialId: INCLUDED, model: MODEL });
      const [command] = await commands("tplcheck.propose");
      assert.deepEqual([...(command!.payload.agents as string[])].sort(), [AGENT, OTHER_AGENT].sort());
      b = await batchCheckView(owner(), batchId);
      assert.deepEqual([b.ready, b.ask?.status, b.agents.map((a) => a.state).join()], [0, "queued", "asking,asking"]);
      assert.ok(b.askVmId === AGENT || b.askVmId === OTHER_AGENT);
      await answer("tplcheck.propose", { ok: true, status: "awaiting_code", data: { summary: "Let Claude Code test 2 agents", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } });
      await confirmTemplateCheckCode(owner(), { vmId: b.askVmId!, code: "123456" });
      assert.equal((await commands("tplcheck.confirm")).length, 1, "one code for the batch");
      // One agent starts, the other the firewall left out: each row says its own.
      await answer("tplcheck.confirm", { ok: true, status: "queued", data: { agents: [{ vmId: AGENT, checkId: "chk-1111111111111111" }], left: [{ vmId: OTHER_AGENT, why: "unreachable" }] } });
      b = await batchCheckView(owner(), batchId);
      assert.deepEqual(b.agents.map((a) => [a.vmId === AGENT ? "atlas" : "bruno", a.state]).sort(), [["atlas", "queued"], ["bruno", "left"]], "the one left out is not waiting");
      assert.match(b.agents.find((a) => a.vmId === OTHER_AGENT)!.reason!, /^bruno: Your firewall couldn’t ask the agent/, "and its reason names it");
      await recordTemplateChecks({ id: FW, organizationId: ORG }, beat([said({ checkId: "chk-1111111111111111", verdict: "works", findings: [] })]));
      b = await batchCheckView(owner(), batchId);
      assert.deepEqual(b.agents.find((a) => a.vmId === AGENT), { vmId: AGENT, name: "atlas", state: "done", verdict: "works" });
      // Tested agents are not offered again; the one the firewall left out is, once its refusal is closed.
      assert.deepEqual([b.ready, b.canStart], [0, false]);
      await cancelTemplateCheck(owner(), OTHER_AGENT);
      b = await batchCheckView(owner(), batchId);
      assert.deepEqual([b.ready, b.canStart, b.ask], [1, true, null]);
      // An agent left out when the code is sent says why at once, and the dialog's request is the other's.
      await startBatchCheck(owner(), { batchId, credentialId: INCLUDED, model: MODEL });
      await db.update(vmConfig).set({ metadata: { ...APPLIED, templateCheckAsk: (await metadata(OTHER_AGENT))!.templateCheckAsk } }).where(eq(vmConfig.vmId, AGENT));
      await answer("tplcheck.propose", { ok: true, status: "awaiting_code", data: { summary: "s", sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5, left: [{ vmId: OTHER_AGENT, why: "recent" }] } });
      b = await batchCheckView(owner(), batchId);
      assert.deepEqual([b.ask?.status, b.askVmId], ["awaiting_code", AGENT]);
      assert.match((await metadata(OTHER_AGENT))!.templateCheckAsk!.error!, /less than 10 minutes ago/);
    });
  } finally {
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    await db.delete(user).where(eq(user.id, OWNER));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}
void main();
