/**
 * DB-backed test for applying a template to a running agent (docs/features/agent-templates.md):
 * the preview request and its answer, the one Confirm and the grant it issues, switching template,
 * and what an agent cannot do by itself.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/template-apply.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { egressRule } from "@/lib/db/schema/mitm";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET, POST } from "@/app/(vm)/api/vm-agent/template/route";
import { runGetAgentTemplate } from "./template-run.server";
import { applyTemplateToAgent, cancelTemplateRequest, previewTemplateForAgent, recheckTemplatePreview } from "./template-apply.server";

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
const fwKeys = generateEd25519Keypair();
const FW = cuid();
const AGENT = cuid();
const OWNER = `test-tplapply-owner-${cuid().slice(0, 8)}`;
let ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

async function call(method: "GET" | "POST", body?: unknown) {
  const token = await signJwt({ vmId: AGENT }, keys.privateKey);
  const handler = method === "GET" ? GET : POST;
  const response = await handler(new Request("http://localhost:3000/api/vm-agent/template", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function mcp(name: string, args: Record<string, unknown>) {
  const { POST: agentMcp } = await import("@/app/(mcp)/api/mcp/agent/route");
  const { sha256Hex } = await import("@/lib/mcp/agent-auth");
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const token = await signJwt({ vmId: FW, purpose: "agent-mcp", agentVmId: AGENT, bodySha256: sha256Hex(body), jti: cuid() }, fwKeys.privateKey);
  const response = await agentMcp(new Request("http://localhost:3000/api/mcp/agent", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` }, body }));
  const text = await response.text();
  const data = JSON.parse(/data: (\{.*\})/.exec(text)?.[1] ?? (text || "{}"));
  return JSON.parse(data.result?.content?.[0]?.text ?? "null");
}
const metadata = async () => (await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, AGENT)))[0]?.metadata ?? null;
const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const member_ = () => ({ userId: OWNER, organizationId: ORG, memberRole: "member" as const });
const view = (role: "owner" | "member" = "owner") => runGetAgentTemplate(ORG, AGENT, role);
async function fresh(meta: VmConfigMetadata) {
  await db.update(vmConfig).set({ metadata: meta }).where(eq(vmConfig.vmId, AGENT));
  await db.delete(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
  await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
  await db.delete(event).where(eq(event.organizationId, ORG));
}
const grants = () => db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
/** The agent's check of the Example template's own steps. */
const checked = (requestId: string, statuses: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  kind: "preview",
  template: "example",
  requestId,
  report: { result: "would-change", steps: Object.entries(statuses).map(([id, status]) => ({ id, kind: id === "docs-access" ? "controlclaw.setting" : "file", status })), needs: [] },
  ...extra,
});
const DOCS = { tool: "egress_create_rule", values: { matchDomain: "docs.example.com", effect: "allow" } };

async function main() {
  ORG = await createThrowawayOrg("tplapply");
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tplapply-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, ...box },
    { id: AGENT, organizationId: ORG, name: `tplapply-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: keys.publicKey, software: { features: ["templates", "templates_apply"] } as never, ...box },
  ]);
  // An agent from before templates: a template id is stored, and nothing was ever applied.
  const OLD: VmConfigMetadata = { template: "ops", displayName: "Old agent", channels: [] };
  await db.insert(vmConfig).values({ id: cuid(), vmId: AGENT, metadata: OLD });

  try {
    console.log("who may, and when");
    await check("a member sees no way to apply and is refused; an owner sees the choices", async () => {
      const [m, o] = [await view("member"), await view("owner")];
      assert.deepEqual([m.canApply, m.choices, m.apply], [false, [], null]);
      assert.deepEqual([o.canApply, o.applyBlocked, o.choices.some((c) => c.id === "blank"), o.choices.some((c) => c.id === "software-factory")], [true, null, false, true]);
      await assert.rejects(previewTemplateForAgent(member_(), AGENT, "example"));
      await assert.rejects(applyTemplateToAgent(member_(), { vmId: AGENT, requestId: "whatever-id" }));
      await assert.rejects(previewTemplateForAgent(owner(), AGENT, "blank"), /can’t be applied/);
      await assert.rejects(previewTemplateForAgent(owner(), AGENT, "no-such-template"), /can’t be applied/);
      assert.equal((await metadata())?.templateRequest, undefined);
    });
    await check("older software, a stopped agent: said, and refused", async () => {
      await db.update(vm).set({ software: { features: ["templates"] } as never }).where(eq(vm.id, AGENT));
      assert.deepEqual([(await view()).canApply, (await view()).applyBlocked], [false, "old-software"]);
      await assert.rejects(previewTemplateForAgent(owner(), AGENT, "example"), /Update this agent/);
      await db.update(vm).set({ software: { features: ["templates", "templates_apply"] } as never, status: "off" }).where(eq(vm.id, AGENT));
      assert.equal((await view()).applyBlocked, "not-running");
      await db.update(vm).set({ status: "running" }).where(eq(vm.id, AGENT));
    });

    console.log("the preview");
    await check("asked: the agent is told which template and which steps to check, and nothing else changes", async () => {
      assert.equal((await call("GET")).body.request, null);
      await previewTemplateForAgent(owner(), AGENT, "example");
      const got = (await call("GET")).body;
      const request = (await metadata())!.templateRequest!;
      // The settings step is not among the steps to check: the server reads that one itself.
      assert.deepEqual([got.template, got.request], [null, { id: request.id, kind: "preview", template: "example", steps: ["about", "thinking", "greeting"], runId: null }]);
      assert.deepEqual([(await view()).apply?.phase, (await metadata())?.template, (await metadata())?.templateApply, (await grants()).length], ["previewing", "ops", undefined, 0]);
    });
    await check("an answer for another request, another template, or with no request waiting is refused", async () => {
      const request = (await metadata())!.templateRequest!;
      assert.equal((await call("POST", checked("some-other-request", { about: "ok" }))).status, 400);
      assert.equal((await call("POST", { ...checked(request.id, { about: "ok" }), template: "software-factory" })).status, 400);
      // A run report cannot make a template the agent's: it has none.
      assert.equal((await call("POST", { kind: "run", template: "example", requestId: request.id, report: { result: "changed", steps: [], needs: [] } })).status, 400);
      assert.equal((await metadata())?.templatePreview, undefined);
    });
    await check("the answer: the agent's steps as it said, the settings step as the server reads it, the count, the to-do", async () => {
      const request = (await metadata())!.templateRequest!;
      // What the agent says about the settings step, and about a step that is not the template's, is dropped.
      assert.equal((await call("POST", checked(request.id, { about: "would-change", thinking: "ok", greeting: "failed", "docs-access": "ok", "not-a-step": "would-change" }))).status, 200);
      const apply = (await view()).apply!;
      assert.deepEqual([apply.phase, apply.requestId, apply.wouldChange, apply.worthApplying], ["previewed", request.id, 2, true]);
      assert.deepEqual(apply.steps.map((s) => [s.id, s.change]), [["about", "change"], ["thinking", "none"], ["docs-access", "change"], ["greeting", "unknown"]]);
      assert.deepEqual([(await metadata())?.templateRequest, (await call("GET")).body.request], [undefined, null]);
      // The same answer again: there is no request any more.
      assert.equal((await call("POST", checked(request.id, { about: "ok" }))).status, 400);
    });
    await check("a rule that is already there shows as already set; a preview can be dropped", async () => {
      await db.insert(egressRule).values({ id: cuid(), organizationId: ORG, vmId: AGENT, name: "docs", matchDomain: "docs.example.com", effect: "allow", priority: 100 } as never);
      await previewTemplateForAgent(owner(), AGENT, "example");
      const request = (await metadata())!.templateRequest!;
      await call("POST", checked(request.id, { about: "ok", thinking: "ok", greeting: "ok" }));
      const apply = (await view()).apply!;
      assert.deepEqual([apply.wouldChange, apply.steps.find((s) => s.id === "docs-access")?.change, apply.worthApplying], [0, "none", true]);
      await assert.rejects(cancelTemplateRequest(member_(), AGENT));
      await cancelTemplateRequest(owner(), AGENT);
      assert.deepEqual([(await view()).apply, (await metadata())?.template], [null, "ops"]);
      await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
    });
    await check("the agent's release has no such template, or its check printed nothing", async () => {
      await previewTemplateForAgent(owner(), AGENT, "example");
      let request = (await metadata())!.templateRequest!;
      await call("POST", { kind: "preview", template: "example", requestId: request.id, missing: true });
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.reason], ["unavailable", "no-such-template"]);
      await assert.rejects(applyTemplateToAgent(owner(), { vmId: AGENT, requestId: request.id }), /no longer current/);
      await previewTemplateForAgent(owner(), AGENT, "example");
      request = (await metadata())!.templateRequest!;
      await call("POST", { kind: "preview", template: "example", requestId: request.id, broken: true });
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.reason], ["unavailable", "no-report"]);
    });

    console.log("the confirm");
    const run = (template: string, requestId: string | undefined, steps: Array<[string, string]>) => ({ kind: "run", template, ...(requestId ? { requestId } : {}), report: { result: "changed", steps: steps.map(([id, status]) => ({ id, kind: "file", status })), needs: [] } });
    const EXAMPLE_RAN: Array<[string, string]> = [["about", "changed"], ["thinking", "ok"], ["docs-access", "changed"], ["greeting", "changed"]];
    /** Ask for a preview of a template and have the agent answer it. */
    const previewed = async (template: string, statuses: Record<string, string>) => {
      await previewTemplateForAgent(owner(), AGENT, template);
      const id = (await metadata())!.templateRequest!.id;
      assert.equal((await call("POST", { ...checked(id, statuses), template })).status, 200);
      return id;
    };
    const backdate = async (minutes: number) => {
      const meta = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...meta, templateApplying: { ...meta.templateApplying!, at: new Date(Date.now() - minutes * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      // Its grant was issued at the same moment, for the same 75 minutes.
      if (meta.templateApplying?.grantId) await db.update(templateApplyGrant).set({ expiresAt: new Date(Date.now() + (75 - minutes) * 60_000) }).where(eq(templateApplyGrant.id, meta.templateApplying.grantId));
    };

    await check("Confirm: a grant for exactly the previewed settings step, good for pickup plus run; the agent is told to apply; its template is still the one it had", async () => {
      await fresh(OLD);
      const asked = await previewed("example", { about: "would-change", thinking: "ok", greeting: "would-change" });
      await assert.rejects(applyTemplateToAgent(owner(), { vmId: AGENT, requestId: "another-request-id" }), /no longer current/);
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: asked, timeZone: "Europe/Lisbon" });
      const [grant] = await grants();
      const meta = (await metadata())!;
      assert.deepEqual([grant.templateName, grant.vmIds, grant.writes.map((w) => [w.stepId, w.tool])], ["example", [AGENT], [["docs-access", DOCS.tool]]]);
      // 30 minutes to pick it up and 45 to run it: a settings step late in the run is still covered.
      const minutes = (grant.expiresAt.getTime() - Date.now()) / 60_000;
      assert.ok(minutes > 74 && minutes <= 75, `the grant lasts ${minutes} minutes`);
      assert.deepEqual([meta.template, meta.templateApply, meta.templatePreview, meta.templateApplying?.ready, meta.templateApplying?.grantId, meta.templateApplying?.steps], ["ops", undefined, undefined, true, grant.id, ["docs-access"]]);
      const got = (await call("GET")).body;
      assert.deepEqual([got.template, got.timeZone, got.request], [null, "Europe/Lisbon", { id: meta.templateApplying!.id, kind: "apply", template: "example", steps: [], runId: grant.id, preview: asked }]);
      const v = await view();
      assert.deepEqual([v.template?.id, v.apply?.phase, v.canApply, v.applyBlocked], ["ops", "applying", false, "busy"]);
      assert.deepEqual((await db.select().from(event).where(eq(event.organizationId, ORG))).map((e) => e.type).sort(), ["template.apply_asked", "template_apply.confirmed"]);
      // The preview is used up: the same Confirm again does nothing, and neither does a new preview while this runs.
      await assert.rejects(applyTemplateToAgent(owner(), { vmId: AGENT, requestId: asked }), /no longer current/);
      await assert.rejects(previewTemplateForAgent(owner(), AGENT, "example"), /cancel that apply/);
    });
    await check("the agent applies: its settings step is read and made as its own under the grant, and the report makes the template the agent's", async () => {
      const apply = (await metadata())!.templateApplying!;
      const read = await mcp("setting_read", { tool: DOCS.tool, values: DOCS.values });
      assert.equal(read.holds, false);
      const made = await mcp("setting_apply", { template: "example", stepId: "docs-access", ...DOCS });
      assert.equal(made.changed, true);
      // A report that names another request, or none, does not make the template the agent's.
      assert.equal((await call("POST", run("example", "some-other-request", EXAMPLE_RAN))).status, 400);
      assert.equal((await call("POST", run("example", undefined, EXAMPLE_RAN))).status, 400);
      assert.equal((await metadata())?.template, "ops");
      assert.equal((await call("POST", run("example", apply.id, EXAMPLE_RAN))).status, 200);
      const [v, meta] = [await view(), (await metadata())!];
      assert.deepEqual([v.state, v.template?.id, v.apply, v.canApply, v.steps.map((s) => s.status)], ["applied", "example", null, true, ["changed", "ok", "ok", "changed"]]);
      assert.deepEqual([meta.templateApplying, meta.templateSettingsMade, meta.templateSettingsConfirmed, meta.timeZone, meta.templatePrevious], [undefined, ["docs-access"], ["docs-access"], "Europe/Lisbon", undefined]);
      // The same report again: there is no apply on record any more, so it is an ordinary report of its own template.
      assert.equal((await call("POST", run("example", apply.id, EXAMPLE_RAN))).status, 200);
    });
    await check("the same template again: nothing would change and nothing to confirm; applied all the same, what was ticked off is kept", async () => {
      const id = await previewed("example", { about: "ok", thinking: "ok", greeting: "ok" });
      const apply = (await view()).apply!;
      assert.deepEqual([apply.wouldChange, apply.unknown, apply.worthApplying, apply.steps.every((s) => s.change === "none" || s.change === "kept")], [0, 0, false, true]);
      assert.deepEqual([(await view()).state, (await view()).template?.id], ["applied", "example"]);
      await db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateTodoDone: ["_need-greeting-secret:EXAMPLE_TOKEN"] } }).where(eq(vmConfig.vmId, AGENT));
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      await call("POST", run("example", (await metadata())!.templateApplying!.id, [["about", "ok"], ["thinking", "ok"], ["greeting", "ok"]]));
      const meta = (await metadata())!;
      assert.deepEqual([meta.templateTodoDone, meta.templateSettingsMade, meta.templatePrevious], [["_need-greeting-secret:EXAMPLE_TOKEN"], ["docs-access"], undefined]);
    });
    await check("steps that could not be checked are counted, and the heading does not say nothing would change", async () => {
      const { previewHeading } = await import("../components/TemplateApplyPanel");
      await previewed("example", { about: "ok", thinking: "failed" });
      const apply = (await view()).apply!;
      assert.deepEqual([apply.wouldChange, apply.unknown, apply.worthApplying, previewHeading(apply)], [0, 2, true, "2 steps could not be checked"]);
      await cancelTemplateRequest(owner(), AGENT);
    });
    await check("switching: confirmed, the agent still has its template; reported, the new one is the agent's, the old one is named, what it set stays", async () => {
      await previewTemplateForAgent(owner(), AGENT, "software-factory");
      const request = (await metadata())!.templateRequest!;
      const ids = (await call("GET")).body.request.steps as string[];
      assert.deepEqual([ids.includes("soul"), ids.includes("email"), ids.includes("controlclaw-tools")], [true, false, false]);
      await call("POST", { kind: "preview", template: "software-factory", requestId: request.id, report: { result: "would-change", steps: ids.map((id) => ({ id, kind: "file", status: id === "soul" ? "ok" : "would-change" })), needs: [] } });
      const apply = (await view()).apply!;
      const of = (id: string) => apply.steps.find((s) => s.id === id);
      assert.deepEqual([of("soul")?.change, of("agents")?.says, of("email")?.change, of("controlclaw-tools")?.change], ["kept", "Will be written: the agent has no such file", "later", "change"]);
      assert.equal(apply.todo.length, 3);
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: request.id });
      // Not the agent's yet: its own template, its run and its checks are as they were.
      let meta = (await metadata())!;
      assert.deepEqual([meta.template, meta.templateRun?.template, (await call("GET")).body.template, (await view()).state], ["example", "example", "example", "applied"]);
      assert.equal((await call("POST", { kind: "verify", template: "example", report: { result: "ok", steps: [{ id: "about", kind: "file", status: "ok" }], needs: [] } })).status, 200);
      const live = (await grants()).filter((g) => !g.revokedAt);
      assert.deepEqual([live.length, live[0]?.templateName, live[0]?.writes.map((w) => w.stepId)], [1, "software-factory", ["controlclaw-tools", "email"]]);
      await call("POST", run("software-factory", meta.templateApplying!.id, ids.map((id) => [id, "changed"])));
      meta = (await metadata())!;
      assert.deepEqual([meta.template, meta.templatePrevious?.template, meta.templateRun?.template, meta.templateVerify, meta.templateSettingsConfirmed, meta.templateTodoDone], ["software-factory", "example", "software-factory", undefined, ["controlclaw-tools", "email"], []]);
      // The rule the Example template made is not removed.
      assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, ORG))).length, 1);
      assert.deepEqual([(await view()).previous?.name, (await view()).template?.name], ["Example (dev)", "Software factory"]);
    });

    console.log("cancelling, and an agent that does not answer");
    await check("Cancel: the grant ends, the agent is no longer told, its template is untouched; a run that had started is still taken", async () => {
      const id = await previewed("example", { about: "would-change", thinking: "ok", greeting: "ok" });
      await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
      await previewTemplateForAgent(owner(), AGENT, "example");
      await call("POST", checked((await metadata())!.templateRequest!.id, { about: "would-change", thinking: "ok", greeting: "ok" }));
      void id;
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: (await metadata())!.templatePreview!.requestId });
      const apply = (await metadata())!.templateApplying!;
      await assert.rejects(cancelTemplateRequest(member_(), AGENT));
      await cancelTemplateRequest(owner(), AGENT);
      const v = await view();
      assert.deepEqual([v.apply, v.canApply, v.template?.id, (await call("GET")).body.request, (await grants()).find((g) => g.id === apply.grantId)?.revokedAt instanceof Date], [null, true, "software-factory", null, true]);
      assert.equal((await mcp("setting_apply", { template: "example", stepId: "docs-access", ...DOCS })).code, "NO_GRANT");
      // The agent had already started and reports: the run happened, so the card has to say Example.
      assert.equal((await call("POST", run("example", apply.id, [["about", "changed"], ["thinking", "ok"], ["greeting", "ok"]]))).status, 200);
      assert.deepEqual([(await view()).template?.id, (await view()).previous?.name, (await view()).unconfirmed], ["example", "Software factory", ["docs-access"]]);
    });
    await check("confirm, no answer, preview, confirm again: every state has something to press, and the second apply is the one that counts", async () => {
      const first = await previewed("software-factory", { soul: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: first });
      const lost = (await metadata())!.templateApplying!;
      // Half an hour without the agent asking: it is no longer handed out, and still "applying" until its run time is up.
      await backdate(31);
      assert.deepEqual([(await call("GET")).body.request, (await view()).apply?.phase, (await view()).applyBlocked], [null, "applying", "busy"]);
      // 75 minutes: said as not applied, and another can be asked for. The agent's own template was never touched.
      await backdate(76);
      let v = await view();
      assert.deepEqual([v.apply?.phase, v.canApply, v.applyBlocked, v.template?.id, v.state], ["not-applied", true, null, "example", "applied"]);
      assert.equal((await mcp("setting_apply", { template: "software-factory", stepId: "controlclaw-tools", tool: "agent_tools_set_mode", values: { mode: "read" } })).code, "NO_GRANT");
      const second = await previewed("software-factory", { soul: "ok" });
      v = await view();
      assert.deepEqual([v.apply?.phase, v.canApply, v.applyBlocked], ["previewed", true, null]);
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: second });
      const again = (await metadata())!.templateApplying!;
      assert.deepEqual([(await view()).apply?.phase, (await call("GET")).body.request?.id, again.id !== lost.id], ["applying", again.id, true]);
      // The first apply's report, if it ever comes, cannot answer or remove the second.
      assert.equal((await call("POST", run("software-factory", lost.id, [["soul", "ok"]]))).status, 400);
      assert.equal((await metadata())?.templateApplying?.id, again.id);
      assert.equal((await call("POST", run("software-factory", again.id, [["soul", "ok"]]))).status, 200);
      assert.deepEqual([(await view()).template?.id, (await view()).apply, (await view()).canApply], ["software-factory", null, true]);
    });
    await check("an apply that lapsed can be dismissed; a run reported after its time is not taken", async () => {
      const id = await previewed("example", { about: "ok", thinking: "ok", greeting: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      const apply = (await metadata())!.templateApplying!;
      await backdate(80);
      assert.equal((await view()).apply?.phase, "not-applied");
      await cancelTemplateRequest(owner(), AGENT);
      assert.deepEqual([(await view()).apply, (await view()).template?.id], [null, "software-factory"]);
      assert.equal((await call("POST", run("example", apply.id, [["about", "ok"]]))).status, 400);
      assert.equal((await view()).template?.id, "software-factory");
    });
    await check("two Confirms at once: one goes on, one is told the preview is no longer current, and one grant is left", async () => {
      await fresh({ ...(await metadata())!, templateApplying: undefined });
      const id = await previewed("example", { about: "would-change", thinking: "ok", greeting: "ok" });
      const results = await Promise.allSettled([applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id }), applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id })]);
      assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
      const live = (await grants()).filter((g) => !g.revokedAt);
      assert.deepEqual([live.length, live[0]?.id === (await metadata())?.templateApplying?.grantId], [1, true]);
      await cancelTemplateRequest(owner(), AGENT);
    });
    await check("a grant that cannot be issued: the preview is back, no apply is left, and an earlier grant is not ended", async () => {
      await fresh({ ...(await metadata())! });
      const { issueApplyGrant } = await import("./apply-grant.server");
      const earlier = await issueApplyGrant(owner(), { templateName: "example", vmIds: [AGENT], steps: [{ stepId: "docs-access", ...DOCS }] });
      const id = await previewed("example", { about: "would-change", thinking: "ok", greeting: "ok" });
      // The person who asks is demoted between the preview and the grant: issuing is refused.
      const demoted = { ...owner() };
      const original = Object.getOwnPropertyDescriptor(demoted, "memberRole")!;
      let reads = 0;
      Object.defineProperty(demoted, "memberRole", { get: () => (++reads > 1 ? "member" : "owner") });
      await assert.rejects(applyTemplateToAgent(demoted as never, { vmId: AGENT, requestId: id }));
      void original;
      const meta = (await metadata())!;
      assert.deepEqual([meta.templateApplying, meta.templatePreview?.requestId, (await grants()).find((g) => g.id === earlier.grantId)?.revokedAt], [undefined, id, null]);
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      assert.equal((await grants()).find((g) => g.id === earlier.grantId)?.revokedAt instanceof Date, true);
      await cancelTemplateRequest(owner(), AGENT);
    });
    await check("a switch ends this agent's part of a grant that covers several agents, and leaves the other agent's", async () => {
      await fresh({ ...(await metadata())! });
      const SECOND = cuid();
      await db.insert(vm).values({ id: SECOND, organizationId: ORG, name: `tplapply-2-${SECOND.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.9", ...box });
      const { issueApplyGrant } = await import("./apply-grant.server");
      const shared = await issueApplyGrant(owner(), { templateName: "example", vmIds: [AGENT, SECOND], steps: [{ stepId: "docs-access", ...DOCS }] });
      const id = await previewed("software-factory", { soul: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      const row = (await grants()).find((g) => g.id === shared.grantId)!;
      assert.deepEqual([row.revokedAt, Object.keys(row.finished)], [null, [AGENT]]);
      await cancelTemplateRequest(owner(), AGENT);
    });

    console.log("after the review of the fix round");
    await db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateReports: undefined } }).where(eq(vmConfig.vmId, AGENT));
    const applyingAged = async (fields: Record<string, string>) => {
      const meta = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...meta, templateApplying: { ...meta.templateApplying!, ...fields } } }).where(eq(vmConfig.vmId, AGENT));
    };
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    await check("a run reported after an apply's time is refused: 80 minutes after Confirm, or 50 after a cancel", async () => {
      await fresh({ template: "software-factory", templateApply: true, displayName: "Agent", templateRun: { template: "software-factory", at: ago(500), state: "applied", result: "ok", restart: null, steps: [], needs: [] }, templateTodoDone: ["repositories"] });
      let id = await previewed("example", { about: "ok", thinking: "ok", greeting: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      let apply = (await metadata())!.templateApplying!;
      const late = run("example", apply.id, [["about", "ok"]]);
      // Weeks later, or just past its time: not this apply's run, whoever sends it.
      await applyingAged({ at: ago(81) });
      assert.equal((await call("POST", late)).status, 400);
      await applyingAged({ at: ago(60 * 24 * 20) });
      assert.equal((await call("POST", late)).status, 400);
      let meta = (await metadata())!;
      assert.deepEqual([meta.template, meta.templateTodoDone, (await db.select().from(event).where(eq(event.organizationId, ORG))).some((e) => e.type === "template.applied")], ["software-factory", ["repositories"], false]);
      // Within its time it is taken (the control for the two above).
      await applyingAged({ at: ago(74) });
      assert.equal((await call("POST", late)).status, 200);
      assert.equal((await metadata())?.template, "example");

      // Cancelled: a run that had been picked up reports within 45 minutes of the cancel, and not after.
      id = await previewed("software-factory", { soul: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      apply = (await metadata())!.templateApplying!;
      await cancelTemplateRequest(owner(), AGENT);
      await applyingAged({ at: ago(60), cancelledAt: ago(51) });
      assert.equal((await call("POST", run("software-factory", apply.id, [["soul", "ok"]]))).status, 400);
      assert.equal((await metadata())?.template, "example");
      await applyingAged({ at: ago(60), cancelledAt: ago(40) });
      assert.equal((await call("POST", run("software-factory", apply.id, [["soul", "ok"]]))).status, 200);
      meta = (await metadata())!;
      assert.equal(meta.template, "software-factory");
    });
    await check("Cancel ends this agent's grants also when the apply's record does not name one (a Confirm cut off after issuing)", async () => {
      await fresh({ ...(await metadata())! });
      const id = await previewed("example", { about: "would-change", thinking: "ok", greeting: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      const issued = (await metadata())!.templateApplying!.grantId!;
      // As a Confirm leaves it when it dies between issuing the grant and recording it.
      await applyingAged({});
      const meta = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...meta, templateApplying: { ...meta.templateApplying!, grantId: null, ready: false } } }).where(eq(vmConfig.vmId, AGENT));
      assert.equal((await call("GET")).body.request, null);
      await cancelTemplateRequest(owner(), AGENT);
      assert.equal((await grants()).find((g) => g.id === issued)?.revokedAt instanceof Date, true);
      assert.equal((await mcp("setting_apply", { template: "example", stepId: "docs-access", ...DOCS })).code, "NO_GRANT");
    });
    await check("a Cancel that lands while Confirm is still issuing the grant wins: no grant is left and the agent is not told", async () => {
      await fresh({ ...(await metadata())!, templateApplying: undefined });
      const id = await previewed("example", { about: "would-change", thinking: "ok", greeting: "ok" });
      // The cancel starts when Confirm reads the role for the grant, which is after it has taken the preview.
      const racing = { ...owner() } as { userId: string; organizationId: string; memberRole: "owner" };
      let reads = 0;
      let cancel: Promise<void> | null = null;
      Object.defineProperty(racing, "memberRole", {
        get: () => {
          if (++reads === 2) cancel = cancelTemplateRequest(owner(), AGENT);
          return "owner";
        },
      });
      const confirm = await applyTemplateToAgent(racing, { vmId: AGENT, requestId: id }).then(() => "confirmed", (e: Error) => e.message);
      await cancel;
      const live = (await grants()).filter((g) => !g.revokedAt && g.vmIds.length === 1 && g.vmIds[0] === AGENT);
      const v = await view();
      // Whichever statement came first, the end is the same: cancelled, with nothing left that lets the agent act.
      assert.deepEqual([live.length, (await call("GET")).body.request, v.apply, v.canApply, (await metadata())?.templateApplying?.cancelledAt !== undefined], [0, null, null, true, true], `confirm: ${confirm}`);
      assert.equal((await mcp("setting_apply", { template: "example", stepId: "docs-access", ...DOCS })).code, "NO_GRANT");
    });
    await check("while another template is being applied, the steps of the one it has are not confirmed, set again or tried again", async () => {
      await fresh({ template: "example", templateApply: true, displayName: "Agent" });
      await call("POST", run("example", undefined, [["about", "changed"], ["thinking", "failed"]]));
      assert.deepEqual([(await view()).canConfirm, (await view()).failed], [true, ["thinking"]]);
      const id = await previewed("software-factory", { soul: "ok" });
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id });
      assert.equal((await view()).canConfirm, false);
      const { rerunTemplateForAgent } = await import("./template-run.server");
      await assert.rejects(rerunTemplateForAgent(owner(), AGENT, "try-again"), /applying another template/);
      await cancelTemplateRequest(owner(), AGENT);
      assert.equal((await view()).canConfirm, true);
    });

    console.log("states that end");
    // The agent's hour of reports is used up by now; that limit has its own test.
    await db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateReports: undefined } }).where(eq(vmConfig.vmId, AGENT));
    await check("a preview nobody answers: 'did not answer' after five minutes, a late answer is still shown, and it is gone after half an hour", async () => {
      await previewTemplateForAgent(owner(), AGENT, "example");
      const request = (await metadata())!.templateRequest!;
      const aged = async (minutes: number) => db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateRequest: { ...request, at: new Date(Date.now() - minutes * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      await aged(6);
      let v = await view();
      assert.deepEqual([v.apply?.phase, v.apply?.reason, (await call("GET")).body.request, v.canApply], ["unavailable", "no-answer", null, true]);
      // It had picked the request up just before, and its check took a while.
      assert.equal((await call("POST", checked(request.id, { about: "ok", thinking: "ok", greeting: "ok" }))).status, 200);
      assert.equal((await view()).apply?.phase, "previewed");
      await previewTemplateForAgent(owner(), AGENT, "example");
      await db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateRequest: { ...(await metadata())!.templateRequest!, at: new Date(Date.now() - 16 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      assert.equal((await call("POST", checked((await metadata())!.templateRequest!.id, { about: "ok" }))).status, 400);
      await db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateRequest: { ...(await metadata())!.templateRequest!, at: new Date(Date.now() - 31 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      v = await view();
      assert.deepEqual([v.apply, v.canApply], [null, true]);
    });
    await check("a preview older than half an hour cannot be confirmed", async () => {
      const id = await previewed("example", { about: "ok", thinking: "ok", greeting: "ok" });
      const meta = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...meta, templatePreview: { ...meta.templatePreview!, at: new Date(Date.now() - 31 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      assert.equal((await view()).apply, null);
      await assert.rejects(applyTemplateToAgent(owner(), { vmId: AGENT, requestId: id }), /no longer current/);
    });
    await check("a new agent whose first run never reported: busy for two hours, then 'no report' and a template can be applied", async () => {
      await fresh({ template: "example", templateApply: true, displayName: "New agent" });
      let v = await view();
      assert.deepEqual([v.state, v.applyBlocked], ["waiting", "busy"]);
      await db.update(vm).set({ createdAt: new Date(Date.now() - 121 * 60_000) }).where(eq(vm.id, AGENT));
      v = await view();
      assert.deepEqual([v.state, v.reason, v.applyBlocked, v.canApply], ["unsupported", "no-report", null, true]);
    });
    console.log("reviewing the files a template keeps");
    const S1 = "2026-10-01T10:00:00.000Z:412";
    const S2 = "2026-10-12T09:30:00.000Z:655";
    const ALL_OK = { about: "ok", thinking: "ok", greeting: "ok" };
    const withFeatures = (features: string[]) => db.update(vm).set({ software: { features } as never }).where(eq(vm.id, AGENT));
    const asked = async () => ((await call("GET")).body as { request: { id: string; kind: string; look?: boolean } | null }).request;
    const reviewOf = async () => ((await call("GET")).body as { review?: string | null }).review;
    /** A second look, as if the last one was a while ago (two in a row are refused; that is tested by itself). */
    const look = async () => {
      const meta = (await metadata())!;
      if (meta.templatePreview?.lookedAt) await db.update(vmConfig).set({ metadata: { ...meta, templatePreview: { ...meta.templatePreview, lookedAt: new Date(Date.now() - 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      await recheckTemplatePreview(owner(), AGENT);
    };
    await check("the agent says when each kept file was written, and nothing else of it; the review is offered when its Files page has it", async () => {
      await fresh(OLD);
      await withFeatures(["templates", "templates_apply", "templates_review"]);
      await previewTemplateForAgent(owner(), AGENT, "example");
      const request = (await asked())!;
      // A stamp for a step that keeps nothing, for a step that is not the template's, and one that is not a stamp.
      assert.equal((await call("POST", { ...checked(request.id, ALL_OK), kept: { about: S1, thinking: S1, "not-a-step": S1 } })).status, 200);
      assert.equal((await call("POST", { ...checked(request.id, ALL_OK), kept: { about: "<script>" } })).status, 400);
      const meta = await metadata();
      assert.deepEqual([meta?.templatePreview?.kept, meta?.templatePreview?.baseline], [{ about: S1 }, undefined]);
      const { apply } = await view();
      assert.deepEqual([apply?.phase, apply?.review, apply?.rechecking, apply?.steps.find((s) => s.id === "about")], ["previewed", true, false, { id: "about", title: apply?.steps[0]?.title, kind: "file", change: "kept", says: "Kept as it is: the agent already has this file", reviewable: true }]);
      assert.equal((await view("member")).apply, null);
      // The agent is told which review its Files page should still offer.
      assert.equal(await reviewOf(), "example");
    });
    await check("when the kept files were written may follow the answer in a second message, once", async () => {
      await fresh(OLD);
      await previewTemplateForAgent(owner(), AGENT, "example");
      const request = (await asked())!;
      assert.equal(await reviewOf(), "example");
      assert.equal((await call("POST", checked(request.id, ALL_OK))).status, 200);
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.review], ["previewed", false]);
      // For another preview, or with nothing in it: not taken.
      assert.equal((await call("POST", { kind: "preview", template: "example", requestId: "some-other-request", kept: { about: S1 } })).status, 400);
      assert.equal((await call("POST", { kind: "preview", template: "example", requestId: request.id, kept: { "not-a-step": S1 } })).status, 400);
      assert.equal((await call("POST", { kind: "preview", template: "example", requestId: request.id, kept: { about: S1 } })).status, 200);
      assert.deepEqual([(await view()).apply?.review, (await metadata())?.templatePreview?.kept, (await view()).apply?.requestId], [true, { about: S1 }, request.id]);
      // A second such message does not replace the first: the agent cannot move the point of comparison.
      assert.equal((await call("POST", { kind: "preview", template: "example", requestId: request.id, kept: { about: S2 } })).status, 400);
      assert.deepEqual((await metadata())?.templatePreview?.kept, { about: S1 });
    });
    await check("coming back from the Files page: the agent is asked again, and the preview stays and stays confirmable meanwhile", async () => {
      const first = (await metadata())?.templatePreview?.requestId;
      await assert.rejects(recheckTemplatePreview(member_(), AGENT));
      await look();
      const again = (await asked())!;
      // Marked as a look: the agent lists the kept files and checks nothing again.
      assert.deepEqual([again.kind, again.id !== first, again.look], ["preview", true, true]);
      const during = (await view()).apply;
      assert.deepEqual([during?.phase, during?.requestId, during?.rechecking, during?.review], ["previewed", first, true, true]);
      // A second press while one is under way asks nothing new.
      await recheckTemplatePreview(owner(), AGENT);
      assert.equal((await asked())?.id, again.id);
      // The agent's answer: one file was written since. The first look stays the point of comparison.
      assert.equal((await call("POST", { kind: "preview", template: "example", requestId: again.id, kept: { about: S2 } })).status, 200);
      // Straight after an answer another look is refused: not more often than every 20 seconds.
      await recheckTemplatePreview(owner(), AGENT);
      assert.equal(await asked(), null);
      const after = (await view()).apply;
      // The preview keeps its id: a Confirm pressed with what the card showed a moment ago still names it.
      assert.deepEqual([after?.phase, after?.requestId, after?.rechecking, after?.steps.find((s) => s.id === "about")?.edited, after?.steps.find((s) => s.id === "about")?.says], ["previewed", first, false, true, "Kept as it is now: it was edited on the agent since this preview was first shown"]);
      assert.deepEqual([(await metadata())?.templatePreview?.kept, (await metadata())?.templatePreview?.baseline], [{ about: S2 }, { about: S1 }]);
      // A third look that finds it as it now is still says "edited": against the first look, not the last.
      await look();
      const third = (await asked())!;
      await call("POST", { ...checked(third.id, ALL_OK), kept: { about: S2 } });
      assert.equal((await view()).apply?.steps.find((s) => s.id === "about")?.edited, true);
    });
    await check("Confirm does not wait for the second look, and a second look that fails changes nothing", async () => {
      await look();
      const pending = (await asked())!;
      // The agent could not say this time: the preview that is shown stays as it was.
      assert.equal((await call("POST", { kind: "preview", template: "example", requestId: pending.id, broken: true })).status, 200);
      const still = (await view()).apply;
      assert.deepEqual([still?.phase, still?.rechecking, still?.steps.find((s) => s.id === "about")?.edited], ["previewed", false, true]);
      // An answer that says nothing about the kept files (the agent could not list them this time) changes nothing either.
      await look();
      assert.equal((await call("POST", checked((await asked())!.id, ALL_OK))).status, 200);
      assert.deepEqual([(await view()).apply?.review, (await metadata())?.templatePreview?.kept], [true, { about: S2 }]);
      // A second look the agent never answers: not shown as "no answer", and a later one replaces it.
      await look();
      const lost = (await asked())!;
      await db.update(vmConfig).set({ metadata: { ...(await metadata())!, templateRequest: { ...(await metadata())!.templateRequest!, at: new Date(Date.now() - 6 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      assert.deepEqual([(await view()).apply?.phase, (await view()).apply?.rechecking, await asked()], ["previewed", false, null]);
      await look();
      assert.notEqual((await asked())?.id, lost.id);
      await call("POST", { ...checked((await asked())!.id, ALL_OK), kept: { about: S2 } });
      // (This preview has used its looks by now; the budget has its own check below.)
      const used = (await metadata())!;
      await db.update(vmConfig).set({ metadata: { ...used, templatePreview: { ...used.templatePreview!, looks: 0 } } }).where(eq(vmConfig.vmId, AGENT));
      await look();
      const shown = (await view()).apply!;
      assert.equal(shown.rechecking, true);
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: shown.requestId });
      assert.deepEqual([(await asked())?.kind, (await view()).apply?.phase], ["apply", "applying"]);
      // The answer to the second look arrives after Confirm: not expected any more.
      const late = (await metadata())?.templateRequest;
      assert.equal(late, undefined);
      await cancelTemplateRequest(owner(), AGENT);
    });
    await check("a preview gets a few looks, their answers are not counted against the agent's hour, and Cancel and Confirm end the review", async () => {
      await fresh(OLD);
      await withFeatures(["templates", "templates_apply", "templates_review"]);
      await previewTemplateForAgent(owner(), AGENT, "example");
      await call("POST", { ...checked((await asked())!.id, ALL_OK), kept: { about: S1 } });
      const before = (await metadata())?.templateReports?.count ?? 0;
      for (let n = 0; n < 6; n++) {
        await look();
        const pending = await asked();
        assert.ok(pending, `look ${n + 1}`);
        assert.equal((await call("POST", { kind: "preview", template: "example", requestId: pending!.id, kept: { about: S2 } })).status, 200);
      }
      assert.deepEqual([(await metadata())?.templatePreview?.looks, (await metadata())?.templateReports?.count ?? 0, (await view()).apply?.canRecheck], [6, before, false]);
      await look();
      assert.equal(await asked(), null);
      // Cancel: the agent is told there is nothing to review any more.
      assert.equal(await reviewOf(), "example");
      await cancelTemplateRequest(owner(), AGENT);
      assert.equal(await reviewOf(), null);
      // Confirm: the same.
      await previewTemplateForAgent(owner(), AGENT, "example");
      const again = (await asked())!;
      await call("POST", { ...checked(again.id, ALL_OK), kept: { about: S1 } });
      assert.equal(await reviewOf(), "example");
      await applyTemplateToAgent(owner(), { vmId: AGENT, requestId: again.id });
      assert.equal(await reviewOf(), null);
      await cancelTemplateRequest(owner(), AGENT);
    });
    await check("an agent whose software has no review: no button, and nothing is asked again", async () => {
      await fresh(OLD);
      await withFeatures(["templates", "templates_apply"]);
      await previewTemplateForAgent(owner(), AGENT, "example");
      const request = (await asked())!;
      await call("POST", checked(request.id, ALL_OK));
      assert.deepEqual([(await view()).apply?.review, (await metadata())?.templatePreview?.kept], [false, undefined]);
      await look();
      assert.equal(await asked(), null);
      await cancelTemplateRequest(owner(), AGENT);
    });
  } finally {
    await deleteThrowawayOrg(ORG);
    await db.delete(user).where(eq(user.id, OWNER));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}
void main();
