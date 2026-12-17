/**
 * DB-backed test for the confirmation code that applying a template to a running agent asks for
 * (docs/features/agent-templates.md, "The confirmation code"): what Apply sends to the firewall,
 * what each of the firewall's answers does, and that nothing is applied without the firewall's
 * answer. The firewall and the agent are stood in for; their own tests are in
 * rust/bins/mitm-agent/src/core/apply.rs and rust/bins/vm-agent/src/platform/templates.rs.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/template-code.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET, POST } from "@/app/(vm)/api/vm-agent/template/route";
import { deriveRow } from "@/app/(activity)/lib/derive";
import { runGetAgentTemplate } from "./template-run.server";
import { APPLY_CODE_NOTE } from "./template-run.schema";
import { cancelTemplateRequest, previewTemplateForAgent } from "./template-apply.server";
import { deleteOrgTemplate, orgTemplateSecrets, saveOrgTemplate } from "./org-templates.server";
import { recordFirewallHeartbeat } from "@/app/(mitm)/lib/firewall.rpc";
import { firewallHeartbeatSchema } from "@/app/(mitm)/lib/firewall.schema";
import { cancelTemplateCode, confirmTemplateCode, onApplyCommandResult, startTemplateApply } from "./template-code.server";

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

const keys = generateEd25519Keypair();
const FW = cuid();
const AGENT = cuid();
const OWNER = `test-tplcode-owner-${cuid().slice(0, 8)}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const NEW = ["templates", "templates_apply", "templates_code"];
const OLD_SOFTWARE = ["templates", "templates_apply"];
const BASE: VmConfigMetadata = { template: "ops", displayName: "Atlas", channels: [] };

async function call(method: "GET" | "POST", body?: unknown) {
  const token = await signJwt({ vmId: AGENT }, keys.privateKey);
  const handler = method === "GET" ? GET : POST;
  const response = await handler(new Request("http://localhost:3000/api/vm-agent/template", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => null) };
}
const metadata = async () => (await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, AGENT)))[0]?.metadata ?? null;
const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const member_ = () => ({ userId: OWNER, organizationId: ORG, memberRole: "member" as const });
const view = () => runGetAgentTemplate(ORG, AGENT, "owner");
const commands = (action?: string) => db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), ...(action ? [eq(firewallCommand.action, action)] : []))).orderBy(desc(firewallCommand.createdAt));
const events = () => db.select().from(event).where(eq(event.organizationId, ORG));
const features = (list: string[]) => db.update(vm).set({ software: { features: list } as never }).where(eq(vm.id, AGENT));
const firewall = (set: Partial<typeof vm.$inferInsert>) => db.update(vm).set(set).where(eq(vm.id, FW));
const CAN = { supported: true, applyCode: true, progress: null, at: new Date().toISOString() };

async function fresh(meta: VmConfigMetadata = BASE) {
  await db.update(vmConfig).set({ metadata: meta }).where(eq(vmConfig.vmId, AGENT));
  await db.delete(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
  await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, FW));
  await db.delete(event).where(eq(event.organizationId, ORG));
  await features(NEW);
  await firewall({ status: "running", lastSeenAt: new Date(), updateState: CAN });
  await db.update(member).set({ role: "owner" }).where(and(eq(member.organizationId, ORG), eq(member.userId, OWNER)));
}
/** A preview of the Example template that the agent answered. Returns its id. */
async function previewed(statuses: Record<string, string | [string, string]> = { about: "would-change", thinking: "ok", greeting: "would-change" }) {
  await previewTemplateForAgent(owner(), AGENT, "example");
  const id = (await metadata())!.templateRequest!.id;
  const steps = Object.entries(statuses).map(([step, said]) => ({ id: step, kind: "file", status: Array.isArray(said) ? said[0] : said, ...(Array.isArray(said) ? { message: said[1] } : {}) }));
  assert.equal((await call("POST", { kind: "preview", template: "example", requestId: id, report: { result: "would-change", steps, needs: [] } })).status, 200);
  return id;
}
/** The firewall's answer to the last command of that kind, as `firewall.rpc.ts` hands it on. */
async function answer(action: "apply.propose" | "apply.confirm", result: { ok: boolean; status: string; message?: string; data?: Record<string, unknown> }, from: { id: string; organizationId: string } = { id: FW, organizationId: ORG }) {
  const [row] = await commands(action);
  assert.ok(row, `no ${action} was sent`);
  await db.update(firewallCommand).set({ status: "done" as never, result: result as never }).where(eq(firewallCommand.id, row.id));
  await onApplyCommandResult(from, { ...row, result: result as never });
  return row;
}
const SUMMARY = 'Apply ControlClaw\'s template "example" to Atlas (atlas.vm.controlclaw.com): 2 of 3 steps on the agent would change';
const sent = (over: Record<string, unknown> = {}) => ({ ok: true, status: "awaiting_code", data: { summary: SUMMARY, sentVia: "telegram:Marco", expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), attemptsLeft: 5, ...over } });
/** Apply pressed and the firewall said where the code went. */
async function waiting() {
  const id = await previewed();
  await startTemplateApply(owner(), { vmId: AGENT, requestId: id, timeZone: "Europe/Lisbon" });
  await answer("apply.propose", sent());
  return id;
}

async function main() {
  ORG = await createThrowawayOrg("tplcode");
  OTHER_ORG = await createThrowawayOrg("tplcode2");
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tplcode-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), updateState: CAN, ...box },
    { id: AGENT, organizationId: ORG, name: "atlas", domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: keys.publicKey, software: { features: NEW } as never, ...box },
  ]);
  await db.insert(vmConfig).values({ id: cuid(), vmId: AGENT, metadata: BASE });

  try {
    console.log("Apply on an agent that asks for a code");
    await check("the firewall is asked with the agent and the preview's id, and nothing about what is applied; nothing is applied yet", async () => {
      await fresh();
      const id = await previewed();
      assert.equal((await view()).asksCode, true);
      await assert.rejects(startTemplateApply(member_(), { vmId: AGENT, requestId: id }));
      await assert.rejects(startTemplateApply(owner(), { vmId: AGENT, requestId: "another-request-id" }), /no longer current/);
      assert.equal((await commands()).length, 0);
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      const [command] = await commands("apply.propose");
      const code = (await metadata())!.templateCode!;
      // No address and no name: the firewall has its own record of where its agents are.
      assert.deepEqual(command.payload, { changeId: code.id, agents: [{ vmId: AGENT, ref: id }] });
      assert.deepEqual([code.status, code.previewId, code.template], ["queued", id, "example"]);
      const apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.code?.state, apply.requestId, apply.steps.length > 0], ["code", "sending", id, true]);
      assert.deepEqual([(await metadata())!.templateApplying, (await call("GET")).body.request, (await events()).length], [undefined, null, 0]);
    });
    await check("the firewall says where the code went: the card waits for it, with the firewall's own line", async () => {
      await answer("apply.propose", sent());
      const apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.code?.state, apply.code?.summary, apply.code?.sentVia, apply.code?.attemptsLeft, apply.code?.checking], ["code", "waiting", SUMMARY, "telegram:Marco", 5, false]);
      assert.equal((await metadata())!.templateApplying, undefined);
    });
    await check("a typed code goes to the firewall sealed, once; a wrong one counts down and applies nothing", async () => {
      await assert.rejects(confirmTemplateCode(member_(), { vmId: AGENT, code: "111111" }));
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "111111" });
      const [command] = await commands("apply.confirm");
      assert.deepEqual([command.payload, !!command.payloadCiphertext, JSON.stringify(command.payload).includes("111111")], [{ changeId: (await metadata())!.templateCode!.id, vmId: AGENT }, true, false]);
      assert.equal((await view()).apply?.code?.checking, true);
      // While the firewall is checking, a second code is not sent.
      await assert.rejects(confirmTemplateCode(owner(), { vmId: AGENT, code: "222222" }), /already being checked/);
      await answer("apply.confirm", { ok: false, status: "invalid_code", message: "Wrong code.", data: { attemptsLeft: 4 } });
      const apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.code?.attemptsLeft, apply.code?.checking, (await metadata())!.templateApplying], ["code", 4, false, undefined]);
    });
    await check("the right code: the apply is handed to the agent with the preview it was confirmed from, as the person who pressed Apply", async () => {
      const previewId = (await metadata())!.templateCode!.previewId;
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      await answer("apply.confirm", { ok: true, status: "applied", data: { tofu: false, sentVia: "telegram:Marco", vmIds: [AGENT] } });
      const meta = (await metadata())!;
      assert.deepEqual([meta.templateCode, meta.templatePreview, meta.templateApplying?.preview, meta.templateApplying?.noCode, meta.templateApplying?.byUserId, meta.templateApplying?.ready], [undefined, undefined, previewId, undefined, OWNER, true]);
      const request = (await call("GET")).body.request;
      assert.deepEqual([request.kind, request.template, request.preview, request.id], ["apply", "example", previewId, meta.templateApplying!.id]);
      const apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.noCode, apply.code], ["applying", null, null]);
      const asked = (await events()).find((e) => e.type === "template.apply_asked")!;
      assert.equal((asked.payload as { noCode?: string }).noCode, undefined);
    });

    await check("a template with a ${NAME}, applied with a code: its secrets are asked when Apply is pressed, and the apply that follows the code, inside the firewall's beat, asks the firewall nothing", async () => {
      await fresh();
      await features([...NEW, "templates_org", "templates_steps2"]);
      const yaml = 'name: t\nsteps:\n  - id: crm\n    title: Add the CRM tools\n    openclaw.mcp: { name: crm, url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer ${CRM_TOKEN}" } }\n    needs: [secret:CRM_TOKEN]\n';
      const saved = await saveOrgTemplate(owner(), { name: `With a secret ${cuid().slice(0, 6)}`, files: [{ path: "template.yaml", executable: false, content: yaml }] }, { secretNames: async () => ["CRM_TOKEN"] });
      assert.ok(saved.ok, saved.ok ? "" : saved.problems.join("; "));
      const id = saved.ok ? saved.id : "";
      let asked = 0;
      const names = async () => (asked++, ["CRM_TOKEN"]);
      const preview = async (secretNames: (() => Promise<string[] | null>) | undefined) => {
        await previewTemplateForAgent(owner(), AGENT, id, undefined, secretNames ? { secretNames } : {});
        const request = (await metadata())!.templateRequest!.id;
        assert.equal((await call("POST", { kind: "preview", template: id, requestId: request, report: { result: "would-change", steps: [{ id: "crm", kind: "openclaw.mcp", status: "would-change" }], needs: [] } })).status, 200);
        return request;
      };
      const request = await preview(names);
      await startTemplateApply(owner(), { vmId: AGENT, requestId: request }, { secretNames: names });
      assert.equal(asked, 2);
      await answer("apply.propose", sent());
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      // The firewall's answer to the code arrives in its beat, and the apply goes on from there: through
      // the heartbeat handler itself, as the firewall's request does, not by calling the step it leads to.
      const before = Date.now();
      const [confirm] = await commands("apply.confirm");
      assert.ok(confirm, "no apply.confirm was sent");
      const fw = (await db.query.vm.findFirst({ where: eq(vm.id, FW) }))!;
      await recordFirewallHeartbeat(fw, firewallHeartbeatSchema.parse({ proxy: "active", results: [{ command_id: confirm.id, ok: true, status: "applied", data: { tofu: false, sentVia: "telegram:Marco", vmIds: [AGENT] } }] }));
      const meta = (await metadata())!;
      assert.deepEqual([meta.templateApplying?.template, meta.templateApplying?.preview, meta.templateCode, meta.templateCode?.error], [id, request, undefined, undefined]);
      // Nothing was asked of the firewall from inside its own beat, and nothing waited for it.
      assert.deepEqual([asked, (await commands("secrets.read")).length], [2, 0]);
      assert.ok(Date.now() - before < 3000, `the beat was held ${Date.now() - before} ms`);

      // With the real question to a firewall that stays silent: one short wait when Apply is pressed,
      // one command, a plain refusal, and no code is sent for an apply that cannot start.
      await fresh();
      await features([...NEW, "templates_org", "templates_steps2"]);
      const unanswered = await preview(async () => null);
      const started = Date.now();
      await assert.rejects(startTemplateApply(owner(), { vmId: AGENT, requestId: unanswered }), /Your firewall didn’t report your secrets.*Try again in a moment/);
      assert.ok(Date.now() - started < 20_000, `waited ${Date.now() - started} ms`);
      assert.deepEqual([(await commands("secrets.read")).length, (await commands("apply.propose")).length, (await metadata())!.templateCode], [1, 0, undefined]);
      // An organization with no firewall yet (its first agent is being created): the dialog is told
      // that, not that a firewall was silent, and nothing is asked of a firewall that is not there.
      await db.update(vm).set({ organizationId: OTHER_ORG }).where(eq(vm.id, FW));
      assert.deepEqual(await orgTemplateSecrets(owner(), id), { noFirewall: true });
      await db.update(vm).set({ organizationId: ORG }).where(eq(vm.id, FW));
      assert.equal((await commands("secrets.read")).length, 1);
      await deleteOrgTemplate(owner(), id);
    });

    console.log("when no code is asked");
    await check("nobody approved on any channel: the firewall hands over the ticket at once, and the card and Activity say no code was asked", async () => {
      await fresh();
      const id = await previewed();
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      await answer("apply.propose", { ok: true, status: "applied", data: { tofu: true, summary: SUMMARY, vmIds: [AGENT] } });
      const meta = (await metadata())!;
      assert.deepEqual([meta.templateCode, meta.templateApplying?.preview, meta.templateApplying?.noCode], [undefined, id, "nobody"]);
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.noCode], ["applying", "nobody"]);
      const asked = (await events()).find((e) => e.type === "template.apply_asked")!;
      assert.match(deriveRow({ id: asked.id, type: asked.type, payload: asked.payload, createdAt: asked.createdAt, vmName: null }).message, /No confirmation code was asked: nobody is approved on a channel/);
    });
    await check("an agent whose software does not ask for one: applied as before, and said", async () => {
      await fresh();
      await features(OLD_SOFTWARE);
      const id = await previewed();
      assert.equal((await view()).asksCode, false);
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      assert.deepEqual([(await commands()).length, (await metadata())!.templateApplying?.noCode, (await view()).apply?.noCode], [0, "old-agent", "old-agent"]);
    });

    console.log("when it cannot work");
    await check("a firewall that is stopped, silent or too old: refused with the reason, no code state left behind", async () => {
      await fresh();
      const id = await previewed();
      await firewall({ status: "off" });
      await assert.rejects(startTemplateApply(owner(), { vmId: AGENT, requestId: id }), /firewall isn’t running/);
      await firewall({ status: "running", lastSeenAt: new Date(Date.now() - 10 * 60_000) });
      await assert.rejects(startTemplateApply(owner(), { vmId: AGENT, requestId: id }), /isn’t answering/);
      await firewall({ lastSeenAt: new Date(), updateState: { supported: true, progress: null, at: new Date().toISOString() } });
      await assert.rejects(startTemplateApply(owner(), { vmId: AGENT, requestId: id }), /Update your firewall first/);
      assert.deepEqual([(await metadata())!.templateCode, (await metadata())!.templateApplying, (await commands()).length, (await view()).apply?.phase], [undefined, undefined, 0, "previewed"]);
    });
    await check("the firewall could not send the code: said on the preview, which can be applied again or the reason dismissed", async () => {
      await fresh();
      const id = await previewed();
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      const first = (await metadata())!.templateCode!.id;
      await answer("apply.propose", { ok: false, status: "failed", message: "Could not reach you on any connected channel (no sender answered). Make sure the agent is running, then try again." });
      let apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.code, /Could not reach you/.test(apply.codeError ?? "")], ["previewed", null, true]);
      await assert.rejects(confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" }), /No apply is waiting for a code/);
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      assert.notEqual((await metadata())!.templateCode!.id, first);
      assert.equal((await view()).apply?.phase, "code");
      await answer("apply.propose", { ok: false, status: "failed", message: "Atlas has no preview waiting to be confirmed. Ask for a new preview." });
      await cancelTemplateCode(owner(), AGENT);
      apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.codeError, (await metadata())!.templateCode], ["previewed", null, undefined]);
      // Nothing was waiting on the firewall for a change that failed, so nothing is cancelled there.
      assert.equal((await commands("apply.cancel")).length, 0);
    });
    await check("a code that expired, on the firewall or by the clock, and too many wrong codes: nothing applied, and said", async () => {
      await fresh();
      await waiting();
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      await answer("apply.confirm", { ok: false, status: "expired", message: "Nothing is waiting for a code, or the code expired." });
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.codeError, (await metadata())!.templateApplying], ["previewed", "The code expired. Apply again to get a new one.", undefined]);

      await fresh();
      await waiting();
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "000000" });
      await answer("apply.confirm", { ok: false, status: "invalid_code", data: { attemptsLeft: 0 } });
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.codeError], ["previewed", "Too many wrong codes. Apply again to get a new one."]);

      await fresh();
      await waiting();
      const meta = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...meta, templateCode: { ...meta.templateCode!, expiresAt: new Date(Date.now() - 1000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.codeError], ["previewed", "The code expired. Apply again to get a new one."]);
      await assert.rejects(confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" }), /No apply is waiting for a code/);
    });
    await check("a firewall that never answers Apply: said after a while, nothing keeps spinning", async () => {
      await fresh();
      const id = await previewed();
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      const meta = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...meta, templateCode: { ...meta.templateCode!, at: new Date(Date.now() - 4 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      const apply = (await view()).apply!;
      assert.deepEqual([apply.phase, /didn’t answer/.test(apply.codeError ?? "")], ["previewed", true]);
    });

    console.log("an answer nobody waits for applies nothing");
    await check("Cancel drops the code on both sides and keeps the preview; the firewall's late yes applies nothing", async () => {
      await fresh();
      const id = await waiting();
      await assert.rejects(cancelTemplateCode(member_(), AGENT));
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      const changeId = (await metadata())!.templateCode!.id;
      await cancelTemplateCode(owner(), AGENT);
      assert.deepEqual((await commands("apply.cancel")).map((c) => c.payload), [{ changeId, vmId: AGENT }]);
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.requestId, (await metadata())!.templateCode], ["previewed", id, undefined]);
      await answer("apply.confirm", { ok: true, status: "applied", data: { tofu: false } });
      assert.deepEqual([(await metadata())!.templateApplying, (await call("GET")).body.request], [undefined, null]);
    });
    await check("a new preview, and closing the preview, end the code that was waiting", async () => {
      await fresh();
      await waiting();
      const first = (await metadata())!.templateCode!.id;
      const next = await previewed();
      assert.deepEqual([(await metadata())!.templateCode, (await commands("apply.cancel")).map((c) => c.payload.changeId)], [undefined, [first]]);
      // The yes for the earlier preview's code does not apply the new preview.
      await answer("apply.propose", { ok: true, status: "applied", data: { tofu: true } });
      assert.deepEqual([(await metadata())!.templateApplying, (await view()).apply?.requestId], [undefined, next]);
      await startTemplateApply(owner(), { vmId: AGENT, requestId: next });
      await cancelTemplateRequest(owner(), AGENT);
      assert.deepEqual([(await metadata())!.templateCode, (await view()).apply], [undefined, null]);
    });
    await check("an answer from another organization's firewall, or for another change, is not taken", async () => {
      await fresh();
      await waiting();
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      const yes = { ok: true, status: "applied", data: { tofu: false } };
      await answer("apply.confirm", yes, { id: FW, organizationId: OTHER_ORG });
      assert.equal((await metadata())!.templateApplying, undefined);
      const [row] = await commands("apply.confirm");
      await onApplyCommandResult({ id: FW, organizationId: ORG }, { ...row, payload: { ...row.payload, changeId: "some-other-change" }, result: yes as never });
      assert.equal((await metadata())!.templateApplying, undefined);
    });
    await check("the person may no longer apply by the time the code is right, or the preview grew too old: nothing applied, and said", async () => {
      await fresh();
      await waiting();
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      await db.update(member).set({ role: "member" }).where(and(eq(member.organizationId, ORG), eq(member.userId, OWNER)));
      await answer("apply.confirm", { ok: true, status: "applied", data: { tofu: false } });
      assert.deepEqual([(await metadata())!.templateApplying, /can no longer apply/.test((await view()).apply?.codeError ?? "")], [undefined, true]);

      await fresh();
      await waiting();
      await confirmTemplateCode(owner(), { vmId: AGENT, code: "424242" });
      const meta = (await metadata())!;
      // The code is still inside its ten minutes; the preview is past its thirty.
      await db.update(vmConfig).set({ metadata: { ...meta, templatePreview: { ...meta.templatePreview!, at: new Date(Date.now() - 31 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      // Another agent, whose apply was cancelled a while ago: what goes wrong here must not reach it.
      const BYSTANDER = cuid();
      await db.insert(vm).values({ id: BYSTANDER, organizationId: OTHER_ORG, name: `bystander-${BYSTANDER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.9.9", vmPublicKey: keys.publicKey, ...box });
      await db.insert(vmConfig).values({ id: cuid(), vmId: BYSTANDER, metadata: { templatePreview: meta.templatePreview, templateApplying: { id: "apply-old-0001", template: "example", at: new Date(Date.now() - 3_600_000).toISOString(), byUserId: "someone", ready: true, grantId: null, steps: [], cancelledAt: new Date().toISOString() } } });
      await answer("apply.confirm", { ok: true, status: "applied", data: { tofu: false } });
      assert.deepEqual([(await metadata())!.templateApplying, (await metadata())!.templateCode?.status], [undefined, "failed"]);
      const [other] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, BYSTANDER));
      assert.equal(other?.metadata?.templateCode, undefined);
    });

    console.log("what the agent says");
    await check("an agent that refuses an apply for want of a code: the apply is over, its grant ends, and the next Apply asks for a code", async () => {
      await fresh();
      // Its software report is old: the console applies as before, and the agent, which was updated, refuses.
      await features(OLD_SOFTWARE);
      const id = await previewed();
      await startTemplateApply(owner(), { vmId: AGENT, requestId: id });
      const applying = (await metadata())!.templateApplying!;
      assert.equal((await call("POST", { kind: "run", template: "example", requestId: applying.id, unconfirmed: true })).status, 200);
      const meta = (await metadata())!;
      assert.deepEqual([meta.templateApplying?.unconfirmed, meta.templateCodeAsked, meta.template, meta.templateApply, meta.templateRun], [true, true, "ops", undefined, undefined]);
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.reason, (await view()).canApply, (await view()).asksCode], ["not-applied", "no-code", true, true]);
      assert.equal((await call("GET")).body.request, null);
      const open = (await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG))).filter((g) => !g.revokedAt);
      assert.equal(open.length, 0);
      // From now on the console goes through the firewall for this agent, whatever the report says.
      const next = await previewed();
      await startTemplateApply(owner(), { vmId: AGENT, requestId: next });
      assert.deepEqual([(await commands("apply.propose")).length, (await metadata())!.templateCode?.status], [1, "queued"]);
    });
    await check("an agent that is no longer new and was named a template: it says it needs a code, the card says so, and a template can be applied", async () => {
      await fresh({ ...BASE, template: "example", templateApply: true });
      assert.equal((await call("POST", { kind: "run", template: "example", unconfirmed: true })).status, 200);
      const v = await view();
      assert.deepEqual([v.state, v.reason, v.canApply, (await metadata())!.templateRun?.state], ["unsupported", "needs-code", true, "needs-code"]);
    });
    await check("the preview carries the person's time zone for an agent that has none: the agent applies with what its preview was made with", async () => {
      await fresh();
      await previewTemplateForAgent(owner(), AGENT, "example", "Europe/Lisbon");
      assert.equal((await call("GET")).body.timeZone, "Europe/Lisbon");
      await cancelTemplateRequest(owner(), AGENT);
      // An agent that has a zone keeps it, whoever asks from wherever.
      await fresh({ ...BASE, timeZone: "America/New_York" });
      await previewTemplateForAgent(owner(), AGENT, "example", "Europe/Lisbon");
      assert.equal((await call("GET")).body.timeZone, "America/New_York");
    });
    await check("a script step the agent did not run in the preview is shown as checked when applied, and is a reason to apply", async () => {
      await fresh();
      await previewed({ about: "ok", thinking: "ok", greeting: ["would-change", "checked when applied"] });
      const apply = (await view()).apply!;
      assert.deepEqual([apply.steps.find((s) => s.id === "greeting")?.change, apply.steps.filter((s) => s.change === "change").map((s) => s.id), apply.worthApplying], ["later", ["docs-access"], true]);
      assert.match(apply.steps.find((s) => s.id === "greeting")?.says ?? "", /^Checked when applied/);
    });
    await check("before Apply the card says what pressing it will do: a code, no code because nobody is approved, or nothing until the firewall is updated or answers", async () => {
      await fresh();
      const person = { connectionId: "c1", type: "telegram", connectionLabel: null, senderId: "8734", senderLabel: "Marco" };
      // Never reported who it can send to: the strict answer.
      await firewall({ codeRecipients: null });
      assert.equal((await view()).codeHow, "code");
      await firewall({ codeRecipients: { approved: [person], at: new Date().toISOString() } as never });
      assert.equal((await view()).codeHow, "code");
      await firewall({ codeRecipients: { approved: [], at: new Date().toISOString() } });
      assert.equal((await view()).codeHow, "nobody");
      await firewall({ updateState: { ...CAN, applyCode: false } });
      assert.equal((await view()).codeHow, "firewall-old");
      await firewall({ updateState: CAN, lastSeenAt: new Date(Date.now() - 60 * 60_000) });
      assert.equal((await view()).codeHow, "firewall-off");
      await firewall({ lastSeenAt: new Date(), status: "off" });
      assert.equal((await view()).codeHow, "firewall-off");
      // Someone who may not apply is told nothing about it, and neither is an agent that asks for no code.
      await firewall({ status: "running", codeRecipients: { approved: [], at: new Date().toISOString() } });
      assert.equal((await runGetAgentTemplate(ORG, AGENT, "member")).codeHow, null);
      await features(OLD_SOFTWARE);
      assert.deepEqual([(await view()).asksCode, (await view()).codeHow], [false, null]);
      await firewall({ codeRecipients: null });
      // Every case has its own sentence, and only one of them promises a code.
      assert.equal(new Set(Object.values(APPLY_CODE_NOTE)).size, 4);
      assert.match(APPLY_CODE_NOTE.nobody, /no confirmation code can be sent/);
      assert.match(APPLY_CODE_NOTE["firewall-old"], /Update your firewall/);
      assert.equal(Object.entries(APPLY_CODE_NOTE).filter(([, text]) => /^Applying asks for a confirmation code/.test(text)).map(([k]) => k).join(), "code");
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
