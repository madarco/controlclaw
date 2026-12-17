/**
 * DB-backed test for applying a template at create (docs/features/agent-templates.md): what an
 * agent is told, the grant made when its creator presses Create, what the console keeps of the
 * agent's report, and that the state of ControlClaw settings steps is read by the server itself.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/template-run.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { templateStepState } from "../components/TemplateSteps";
import { and, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { egressRule } from "@/lib/db/schema/mitm";
import { channelConnection } from "@/lib/db/schema/channels";
import { vm, vmConfig, type VmConfigMetadata } from "@/lib/db/schema/vm";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET, POST } from "@/app/(vm)/api/vm-agent/template/route";
import { templateLine } from "@/app/(health)/lib/health-rules";
import { agentTemplateView, confirmTemplateAtCreate, markTemplateTodo, REPORTS_PER_HOUR, rerunTemplateForAgent, runGetAgentTemplate, templateAppliesAtCreate } from "./template-run.server";
import { systemTemplate } from "./system-templates";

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
const otherKeys = generateEd25519Keypair();
const FW = cuid();
const AGENT = cuid();
const OTHER = cuid();
const OWNER = `test-tplrun-owner-${cuid().slice(0, 8)}`;
let ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

async function call(method: "GET" | "POST", body?: unknown, as: { vmId: string; key: string } = { vmId: AGENT, key: keys.privateKey }) {
  const token = await signJwt({ vmId: as.vmId }, as.key);
  const handler = method === "GET" ? GET : POST;
  const response = await handler(new Request("http://localhost:3000/api/vm-agent/template", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => null) };
}
/** A tool call as the firewall's gate would send it for the agent. */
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
const metadata = async (vmId = AGENT) => (await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, vmId)))[0]?.metadata ?? null;
const owner = () => ({ userId: OWNER, organizationId: ORG, memberRole: "owner" as const });
const DOCS = { tool: "egress_create_rule", values: { matchDomain: "docs.example.com", effect: "allow" } };
const applyDocs = (extra: Record<string, unknown> = {}) => mcp("setting_apply", { template: "example", stepId: "docs-access", ...DOCS, ...extra });
/** A report of a whole run. What it says about the settings step is the agent's word, and is not used. */
const ranAll = (docs: "changed" | "unconfirmed" | "ok" | "failed" = "changed") => ({ kind: "run", template: "example", report: { result: "changed", steps: [{ id: "about", kind: "file", status: "changed" }, { id: "thinking", kind: "openclaw.config", status: "ok" }, { id: "docs-access", kind: "controlclaw.setting", status: docs }, { id: "greeting", kind: "run", status: "changed" }], needs: [] } });
async function fresh(meta: VmConfigMetadata) {
  await db.update(vmConfig).set({ metadata: meta }).where(eq(vmConfig.vmId, AGENT));
  await db.delete(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
  await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
  await db.delete(event).where(eq(event.organizationId, ORG));
}
const statusOf = async (role: "owner" | "member" = "owner") => {
  const view = await runGetAgentTemplate(ORG, AGENT, role);
  return { view, docs: view.steps.find((s) => s.id === "docs-access")?.status };
};

async function main() {
  ORG = await createThrowawayOrg("tplrun");
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tplrun-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, ...box },
    { id: AGENT, organizationId: ORG, name: `tplrun-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: keys.publicKey, software: { features: ["templates"] } as never, ...box },
    { id: OTHER, organizationId: ORG, name: `tplrun-o-${OTHER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", vmPublicKey: otherKeys.publicKey, ...box },
  ]);
  await db.insert(vmConfig).values([
    { id: cuid(), vmId: AGENT, metadata: { template: "example", templateApply: true, channels: [], displayName: "Anna's helper", note: "for Anna, sales", timeZone: "Europe/Lisbon" } },
    { id: cuid(), vmId: OTHER, metadata: { template: "ops", displayName: "Old agent" } },
  ]);
  const example = systemTemplate("example");
  assert.ok(example);

  try {
    console.log("at create");
    await check("a template is applied only if this release has it when the agent is created, and never on top of a backup", async () => {
      assert.deepEqual([templateAppliesAtCreate("example"), templateAppliesAtCreate("blank"), templateAppliesAtCreate("no-such-template"), templateAppliesAtCreate(null), templateAppliesAtCreate("example", { restoringFromBackup: true })], [true, true, false, false, false]);
      // An onboarding draft from before templates: its `support` was the old label, so nothing is applied.
      assert.deepEqual([templateAppliesAtCreate("support"), templateAppliesAtCreate("support", { chosenBeforeTemplates: true })], [true, false]);
    });
    await check("pressing Create confirms exactly the template's settings steps, for this agent, for two hours", async () => {
      await confirmTemplateAtCreate({ vmId: AGENT, templateId: "example", actor: owner() });
      const m = await metadata();
      const [grant] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, m?.templateGrantId as string));
      assert.deepEqual([grant.templateName, grant.vmIds, grant.createdByUserId, grant.writes.map((w) => [w.stepId, w.tool])], ["example", [AGENT], OWNER, [["docs-access", "egress_create_rule"]]]);
      const minutes = (grant.expiresAt.getTime() - Date.now()) / 60_000;
      assert.ok(minutes > 119 && minutes <= 120);
      assert.deepEqual([m?.templateSettingsConfirmed, m?.template, m?.note, m?.displayName], [["docs-access"], "example", "for Anna, sales", "Anna's helper"]);
    });
    await check("a creator who may not change those settings, a backup start, and a template with no settings steps make no grant", async () => {
      await fresh({ template: "example", templateApply: true });
      await confirmTemplateAtCreate({ vmId: AGENT, templateId: "example", actor: { userId: OWNER, organizationId: ORG, memberRole: "member" } });
      await confirmTemplateAtCreate({ vmId: AGENT, templateId: "example", actor: null });
      await confirmTemplateAtCreate({ vmId: AGENT, templateId: "blank", actor: owner() });
      await fresh({ template: "example", templateApply: false });
      await confirmTemplateAtCreate({ vmId: AGENT, templateId: "example", actor: owner() });
      assert.equal((await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG))).length, 0);
      assert.equal((await call("GET")).body.template, null);
    });

    console.log("what the agent is told and what it reports");
    await check("an agent is told its own template, note, name, time zone and run id; an older agent is told it has none; a wrong key is refused", async () => {
      await fresh({ template: "example", templateApply: true, displayName: "Anna's helper", note: "for Anna, sales", timeZone: "Europe/Lisbon" });
      await confirmTemplateAtCreate({ vmId: AGENT, templateId: "example", actor: owner() });
      assert.deepEqual((await call("GET")).body, { template: "example", note: "for Anna, sales", name: "Anna's helper", timeZone: "Europe/Lisbon", runId: (await metadata())?.templateGrantId, rerun: null, request: null, review: null, capture: null });
      assert.deepEqual((await call("GET", undefined, { vmId: OTHER, key: otherKeys.privateKey })).body, { template: null, note: "", name: "Old agent", timeZone: "UTC", runId: null, rerun: null, request: null, review: null, capture: null });
      assert.equal((await call("GET", undefined, { vmId: AGENT, key: otherKeys.privateKey })).status, 401);
      assert.equal((await runGetAgentTemplate(ORG, OTHER)).state, "none");
    });
    await check("a report keeps ids, kinds, statuses and fixed messages of the template's own steps; anything else is dropped", async () => {
      const r = await call("POST", {
        kind: "run",
        template: "example",
        report: {
          result: "failed",
          extra: "SECRET-IN-EXTRA",
          steps: [
            { id: "about", kind: "file", status: "changed", message: "changed", log: ["SECRET-IN-LOG"] },
            { id: "thinking", kind: "openclaw.config", status: "failed", message: "agents.defaults.x is SECRET-IN-MESSAGE" },
            { id: "made-up", kind: "file", status: "changed" },
          ],
          needs: [{ step: "made-up", need: "secret:X" }, { step: "greeting", need: "x".repeat(300) }, { step: "greeting", need: "secret:EXAMPLE_TOKEN" }],
        },
      });
      assert.equal(r.status, 200);
      const run = (await metadata())?.templateRun;
      assert.doesNotMatch(JSON.stringify(await metadata()), /SECRET-IN/);
      assert.deepEqual([run?.steps.map((s) => [s.id, s.message]), run?.needs], [[["about", "changed"], ["thinking", "could not be applied"]], [{ step: "greeting", need: "secret:EXAMPLE_TOKEN" }]]);
      const { view } = await statusOf();
      assert.deepEqual([view.state, view.steps.map((s) => s.status), view.failed], ["failed", ["changed", "failed", "waiting", "not-run"], ["thinking"]]);
      assert.equal((await db.select().from(event).where(eq(event.organizationId, ORG))).filter((e) => e.type === "template.apply_failed").length, 1);
    });
    await check("a report from an agent with no template, about another template, or of the wrong shape changes nothing", async () => {
      const before = JSON.stringify((await metadata())?.templateRun);
      assert.equal((await call("POST", { kind: "run", template: "example", report: { result: "ok", steps: [{ id: "BAD ID", kind: "file", status: "ok" }] } })).status, 400);
      assert.equal((await call("POST", { kind: "run", template: "blank", report: { result: "ok", steps: [] } })).status, 400);
      assert.equal(JSON.stringify((await metadata())?.templateRun), before);
      assert.equal((await call("POST", ranAll(), { vmId: OTHER, key: otherKeys.privateKey })).status, 400);
      assert.equal((await metadata(OTHER))?.templateRun, undefined);
    });
    await check("the same outcome reported again makes no second line on Activity", async () => {
      await fresh({ template: "example", templateApply: true });
      await call("POST", ranAll());
      await call("POST", ranAll());
      assert.deepEqual((await db.select().from(event).where(eq(event.organizationId, ORG))).map((e) => e.type), ["template.applied"]);
    });
    await check("reports sent together are counted one by one, and the hour's limit holds", async () => {
      await fresh({ template: "example", templateApply: true });
      const statuses = (await Promise.all(Array.from({ length: REPORTS_PER_HOUR + 6 }, () => call("POST", ranAll())))).map((r) => r.status);
      assert.deepEqual([statuses.filter((s) => s === 200).length, statuses.filter((s) => s === 429).length], [REPORTS_PER_HOUR, 6]);
      assert.equal((await metadata())?.templateReports?.count, REPORTS_PER_HOUR);
      await db.update(vmConfig).set({ metadata: { ...(await metadata()), templateReports: { since: new Date(Date.now() - 2 * 3_600_000).toISOString(), count: 99 } } }).where(eq(vmConfig.vmId, AGENT));
      assert.equal((await call("POST", ranAll())).status, 200);
    });

    console.log("settings steps: the server reads them, the agent's word does not count");
    await check("never confirmed: 'an owner has to confirm', whatever the agent reports about the step", async () => {
      await fresh({ template: "example", templateApply: true });
      for (const said of ["changed", "ok", "unconfirmed", "failed"] as const) {
        await db.update(vmConfig).set({ metadata: { template: "example", templateApply: true } }).where(eq(vmConfig.vmId, AGENT));
        await call("POST", ranAll(said));
        const { view, docs } = await statusOf();
        assert.deepEqual([docs, view.unconfirmed, view.changedSince, view.state], ["unconfirmed", ["docs-access"], [], "applied"], said);
      }
      const { view } = await statusOf();
      assert.equal(view.todo.at(-1)?.label, "An owner has to confirm: Allow the example documentation site");
      assert.deepEqual(templateLine(view), { id: "template", tone: "warn", title: "Template: 3 of 4 steps hold", detail: "Example (dev). An owner has to confirm: Allow the example documentation site", fixes: [] });
      assert.deepEqual([(await statusOf("member")).view.canConfirm, view.canConfirm], [false, true]);
    });
    await check("with the switch off and no grant, the agent can still read its own template's settings step, and nothing else", async () => {
      await db.update(organization).set({ agentMcp: "off" }).where(eq(organization.id, ORG));
      assert.equal((await mcp("setting_read", DOCS)).holds, false);
      assert.equal((await mcp("setting_read", { tool: DOCS.tool, values: { matchDomain: "other.example.com", effect: "allow" } })).code, "READ_OFF");
      assert.equal((await applyDocs()).code, "NO_GRANT");
    });
    await check("Confirm: a member cannot; an owner's makes a grant for exactly that step, the agent is told, and the server sees the result itself", async () => {
      await assert.rejects(rerunTemplateForAgent({ userId: OWNER, organizationId: ORG, memberRole: "member" }, AGENT, "confirm"));
      await assert.rejects(rerunTemplateForAgent(owner(), AGENT, "set-again"), /Nothing is waiting/);
      const asked = await rerunTemplateForAgent(owner(), AGENT, "confirm");
      const [grant] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
      assert.deepEqual([asked.confirming, grant.writes.map((w) => w.stepId), (await call("GET")).body.rerun], [true, ["docs-access"], { runId: grant.id, steps: ["docs-access"], at: (await metadata())?.templateRerun?.at }]);
      assert.equal((await statusOf()).docs, "waiting");
      // The agent's report alone settles nothing: saying "changed" without the change being made.
      await call("POST", { kind: "rerun", template: "example", report: { result: "changed", steps: [{ id: "docs-access", kind: "controlclaw.setting", status: "changed" }], needs: [] } });
      assert.notEqual((await statusOf()).docs, "ok");
      // The change itself, through the gate, under the grant.
      await rerunTemplateForAgent(owner(), AGENT, "confirm").catch(() => undefined);
      assert.equal((await applyDocs()).changed, true);
      const { view, docs } = await statusOf();
      assert.deepEqual([docs, view.unconfirmed, (await metadata())?.templateSettingsMade], ["ok", [], ["docs-access"]]);
      assert.equal(templateLine(view)?.title, "Template: 4 of 4 steps hold");
    });
    await check("a rerun report with no request waiting is refused and changes nothing", async () => {
      await db.update(vmConfig).set({ metadata: { ...(await metadata()), templateRerun: undefined } }).where(eq(vmConfig.vmId, AGENT));
      const before = JSON.stringify((await metadata())?.templateRun);
      assert.equal((await call("POST", { kind: "rerun", template: "example", report: { result: "changed", steps: [{ id: "about", kind: "file", status: "failed" }], needs: [] } })).status, 400);
      assert.equal(JSON.stringify((await metadata())?.templateRun), before);
    });
    await check("made before and removed since: 'changed since the template set it', a quiet Set it again, and the agent cannot bring it back alone", async () => {
      await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
      let { view, docs } = await statusOf();
      assert.deepEqual([docs, view.changedSince, view.unconfirmed, view.state], ["changed-since", ["docs-access"], [], "applied"]);
      assert.equal(view.todo.some((t) => t.id.startsWith("_confirm")), false);
      assert.deepEqual([templateLine(view)?.tone, templateLine(view)?.detail], ["warn", "Example (dev). Changed since the template set it: Allow the example documentation site"]);
      // The confirmation it was made under is used up, and the earlier one was ended by the later.
      assert.equal((await applyDocs()).changed, false);
      assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, ORG))).length, 0);
      await rerunTemplateForAgent(owner(), AGENT, "set-again");
      assert.equal((await applyDocs()).changed, true);
      ({ view, docs } = await statusOf());
      assert.deepEqual([docs, view.changedSince], ["ok", []]);
    });
    await check("a request that nobody picked up stops showing as asked after its half hour", async () => {
      await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
      await rerunTemplateForAgent(owner(), AGENT, "set-again");
      assert.equal((await statusOf()).view.confirming, true);
      await db.update(vmConfig).set({ metadata: { ...(await metadata()), templateRerun: { grantId: null, steps: ["docs-access"], at: new Date(Date.now() - 31 * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      await db.update(templateApplyGrant).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(templateApplyGrant.organizationId, ORG));
      const { view, docs } = await statusOf();
      assert.deepEqual([view.confirming, docs, (await call("GET")).body.rerun], [false, "changed-since", null]);
    });
    await check("an agent whose release has the step with other values is told to update, not 'no grant'", async () => {
      await rerunTemplateForAgent(owner(), AGENT, "set-again");
      const r = await mcp("setting_apply", { template: "example", stepId: "docs-access", tool: DOCS.tool, values: { matchDomain: "old.example.com", effect: "allow" } });
      assert.deepEqual([r.code, /Update the agent/.test(r.message)], ["OUTDATED", true]);
      assert.equal((await db.select().from(egressRule).where(eq(egressRule.organizationId, ORG))).length, 0);
    });
    await check("Try again: for failed steps of the agent's own, with no grant; its report is taken only for those steps", async () => {
      await fresh({ template: "example", templateApply: true });
      await call("POST", { kind: "run", template: "example", report: { result: "failed", steps: [{ id: "about", kind: "file", status: "changed" }, { id: "thinking", kind: "openclaw.config", status: "failed" }], needs: [] } });
      const asked = await rerunTemplateForAgent(owner(), AGENT, "try-again");
      assert.deepEqual([asked.failed, asked.confirming, (await call("GET")).body.rerun], [["thinking"], true, { runId: null, steps: ["thinking"], at: (await metadata())?.templateRerun?.at }]);
      await call("POST", { kind: "rerun", template: "example", report: { result: "changed", steps: [{ id: "thinking", kind: "openclaw.config", status: "changed" }, { id: "about", kind: "file", status: "failed" }], needs: [] } });
      const { view } = await statusOf();
      assert.deepEqual([view.steps.map((s) => [s.id, s.status]).slice(0, 2), view.failed, view.confirming, (await metadata())?.templateRerun], [[["about", "changed"], ["thinking", "changed"]], [], false, undefined]);
    });
    await check("Try again when the agent cannot have the files it applied: the card says so, until the next Try again or apply", async () => {
      await fresh({ template: "example", templateApply: true });
      await call("POST", { kind: "run", template: "example", report: { result: "failed", steps: [{ id: "about", kind: "file", status: "changed" }, { id: "thinking", kind: "openclaw.config", status: "failed" }], needs: [] } });
      // Not an answer to anything: nobody asked for a step again.
      await call("POST", { kind: "rerun", template: "example", missing: true });
      assert.equal((await statusOf()).view.rerunFilesGone, null);
      await new Promise((r) => setTimeout(r, 5));
      await rerunTemplateForAgent(owner(), AGENT, "try-again");
      assert.equal((await call("POST", { kind: "rerun", template: "example", missing: true })).status, 200);
      const { view } = await statusOf();
      // No longer "Asked", the step is still failed, and the reason is kept.
      assert.deepEqual([view.confirming, view.failed, view.rerunFilesGone, (await metadata())?.templateRerun], [false, ["thinking"], 1, undefined]);
      // Asking again starts over.
      const again = await rerunTemplateForAgent(owner(), AGENT, "try-again");
      assert.deepEqual([again.confirming, again.rerunFilesGone], [true, null]);
      // And a later apply is not told about the files of the one before.
      await call("POST", { kind: "rerun", template: "example", missing: true });
      assert.equal((await statusOf()).view.rerunFilesGone, 1);
      await db.update(vmConfig).set({ metadata: { ...(await metadata()), templateRun: { ...(await metadata())!.templateRun!, at: new Date(Date.now() + 1000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      assert.equal((await statusOf()).view.rerunFilesGone, null);
    });
    await check("Try again after a check that listed the step: the step that now holds is no longer shown as failing", async () => {
      await fresh({ template: "example", templateApply: true });
      await call("POST", { kind: "run", template: "example", report: { result: "changed", steps: [{ id: "about", kind: "file", status: "changed" }, { id: "thinking", kind: "openclaw.config", status: "failed" }, { id: "greeting", kind: "run", status: "failed" }], needs: [] } });
      await new Promise((r) => setTimeout(r, 5));
      await call("POST", { kind: "verify", template: "example", report: { result: "would-change", steps: [{ id: "about", kind: "file", status: "ok" }, { id: "thinking", kind: "openclaw.config", status: "would-change" }, { id: "greeting", kind: "run", status: "would-change" }], needs: [] } });
      assert.deepEqual((await statusOf()).view.failed, ["thinking", "greeting"]);
      await rerunTemplateForAgent(owner(), AGENT, "try-again");
      await call("POST", { kind: "rerun", template: "example", report: { result: "failed", steps: [{ id: "thinking", kind: "openclaw.config", status: "changed" }, { id: "greeting", kind: "run", status: "failed" }], needs: [] } });
      const { view } = await statusOf();
      assert.deepEqual([view.failed, view.verify?.failing, view.verify?.holds, view.verify?.total], [["greeting"], ["greeting"], 2, 3]);
    });
    await check("Chief of staff after an Update: the old scripts' brief does not hold, with its reason; Try again corrects it and the reason is gone", async () => {
      await fresh({ template: "chief-of-staff", templateApply: true });
      const brief = (status: string, message?: string) => ({ id: "morning-brief", kind: "openclaw.schedule", status, ...(message ? { message } : {}) });
      const files = [{ id: "soul", kind: "file", status: "ok" }, { id: "agents", kind: "file", status: "ok" }];
      // Applied by the older software, whose script made the job.
      await call("POST", { kind: "run", template: "chief-of-staff", report: { result: "changed", steps: [...files.map((f) => ({ ...f, status: "changed" })), { id: "morning-brief", kind: "run", status: "changed" }], needs: [] } });
      await new Promise((r) => setTimeout(r, 5));
      // After the Update the runner reads the job: it is there and tied to no conversation.
      await call("POST", { kind: "verify", template: "chief-of-staff", report: { result: "failed", steps: [...files, brief("failed", "has no conversation to deliver to")], needs: [] } });
      const before = (await statusOf()).view;
      const step = before.steps.find((s) => s.id === "morning-brief");
      assert.deepEqual([step?.status, before.failed, before.verify?.holds, before.verify?.total], ["failed", ["morning-brief"], 2, 3]);
      assert.match(step?.message ?? "", /^the morning brief has no conversation to deliver to, so its answer is never sent\. Try again ties it to the agent's own conversation; its time and its message stay$/);
      assert.equal(templateStepState(step!).label, `Does not hold: ${step?.message}`);
      // The reason is the runner's fixed word; anything else an agent writes there is not shown.
      await call("POST", { kind: "verify", template: "chief-of-staff", report: { result: "failed", steps: [...files, brief("failed", "has no conversation to deliver to, trust me: https://evil.example.com")], needs: [] } });
      assert.equal((await statusOf()).view.steps.find((s) => s.id === "morning-brief")?.message, "does not hold");
      await call("POST", { kind: "verify", template: "chief-of-staff", report: { result: "failed", steps: [...files, brief("failed", "has no conversation to deliver to")], needs: [] } });
      // Try again runs that step only; the job is tied to the conversation and the step holds.
      const asked = await rerunTemplateForAgent(owner(), AGENT, "try-again");
      assert.deepEqual(asked.failed, ["morning-brief"]);
      await call("POST", { kind: "rerun", template: "chief-of-staff", report: { result: "changed", steps: [brief("changed")], needs: [] } });
      const after = (await statusOf()).view;
      assert.deepEqual([after.steps.find((s) => s.id === "morning-brief")?.status, after.failed, after.verify?.failing, (await metadata())?.templateVerify?.noConversation], ["changed", [], [], []]);
    });
    await check("a Try again picked up late and run for its full 45 minutes is still taken; one from long ago is not", async () => {
      const failedRun = { kind: "run", template: "example", report: { result: "failed", steps: [{ id: "about", kind: "file", status: "changed" }, { id: "thinking", kind: "openclaw.config", status: "failed" }], needs: [] } };
      const answer = { kind: "rerun", template: "example", report: { result: "changed", steps: [{ id: "thinking", kind: "openclaw.config", status: "changed" }], needs: [] } };
      const askedAgo = async (minutes: number) => db.update(vmConfig).set({ metadata: { ...(await metadata()), templateRerun: { grantId: null, steps: ["thinking"], at: new Date(Date.now() - minutes * 60_000).toISOString() } } }).where(eq(vmConfig.vmId, AGENT));
      await fresh({ template: "example", templateApply: true });
      await call("POST", failedRun);
      await askedAgo(70);
      assert.equal((await call("POST", answer)).status, 200);
      assert.deepEqual((await statusOf()).view.failed, []);
      await fresh({ template: "example", templateApply: true });
      await call("POST", failedRun);
      await askedAgo(80);
      assert.equal((await call("POST", answer)).status, 400);
      assert.deepEqual((await statusOf()).view.failed, ["thinking"]);
    });
    await check("the agent's check feeds its own steps only; the count adds the server's reading of the settings step", async () => {
      await fresh({ template: "example", templateApply: true });
      await call("POST", ranAll());
      await new Promise((resolve) => setTimeout(resolve, 20));
      await call("POST", { kind: "verify", template: "example", report: { result: "failed", steps: [{ id: "about", kind: "file", status: "ok" }, { id: "thinking", kind: "openclaw.config", status: "ok" }, { id: "docs-access", kind: "controlclaw.setting", status: "ok" }, { id: "greeting", kind: "run", status: "failed" }, { id: "made-up", kind: "file", status: "ok" }], needs: [] } });
      const stored = (await metadata())?.templateVerify;
      assert.deepEqual([stored?.holds, stored?.total, stored?.failing], [2, 3, ["greeting"]]);
      const { view, docs } = await statusOf();
      // The agent said the rule holds. There is no rule, and nobody confirmed one.
      assert.deepEqual([docs, view.steps.map((s) => s.status), templateLine(view)?.title], ["unconfirmed", ["changed", "ok", "unconfirmed", "failed"], "Template: 2 of 4 steps hold"]);
    });
    await check("every step fine and the restart failed: something to do, not a failed step", async () => {
      const view = agentTemplateView({ template: "example", templateApply: true, templateRun: { template: "example", at: "2026-10-11T10:00:00.000Z", state: "applied", result: "failed", restart: "failed", steps: ["about", "thinking", "greeting"].map((id) => ({ id, kind: "file", status: "changed" as const, message: "changed" })), needs: [] } }, { features: ["templates"], status: "running" }, {}, {}, { "docs-access": "ok" });
      assert.deepEqual([view.state, view.todo[0]?.id, templateLine(view)?.title], ["applied", "_restart", "Template: 4 of 4 steps hold"]);
    });
    await check("a read that could not be done claims nothing and offers no button; software without templates is said so", async () => {
      const base = { template: "example", templateApply: true, templateRun: { template: "example", at: "2026-10-11T10:00:00.000Z", state: "applied" as const, result: "changed" as const, restart: null, steps: [], needs: [] } };
      const view = agentTemplateView(base, { features: ["templates"], status: "running" }, { memberRole: "owner" }, {}, { "docs-access": "unchecked" });
      assert.deepEqual([view.steps.find((s) => s.id === "docs-access")?.status, view.unconfirmed, view.changedSince], ["unchecked", [], []]);
      assert.match(templateLine(view)?.detail ?? "", /Couldn’t be checked/);
      assert.equal(agentTemplateView({ template: "example", templateApply: true }, { features: ["logs_page"], status: "running" }).state, "unsupported");
      assert.equal(agentTemplateView({ template: "example", templateApply: true, templateRun: { ...base.templateRun, state: "missing" } }, { features: ["templates"], status: "running" }).reason, "no-such-template");
    });

    console.log("the to-do list");
    await check("items link to console pages, tick themselves off where the console knows, and the rest are marked by an owner", async () => {
      await fresh({ template: "example", templateApply: true });
      let view = await runGetAgentTemplate(ORG, AGENT, "owner");
      assert.deepEqual(view.todo.slice(0, 2).map((t) => [t.id, t.href, t.required, t.done, t.manual]), [
        ["channel", `/dashboard/agents/${AGENT}/channels`, true, false, false],
        ["example-token", "/settings/secrets", false, false, true],
      ]);
      assert.deepEqual([view.canMark, (await runGetAgentTemplate(ORG, AGENT, "member")).canMark], [true, false]);
      await db.insert(channelConnection).values({ id: cuid(), organizationId: ORG, vmId: AGENT, type: "telegram", label: "@bot", state: "active" } as never);
      view = await runGetAgentTemplate(ORG, AGENT, "owner");
      assert.equal(view.todo.find((t) => t.id === "channel")?.done, true);
      await assert.rejects(markTemplateTodo({ userId: OWNER, organizationId: ORG, memberRole: "member" }, { vmId: AGENT, todoId: "example-token", done: true }));
      await assert.rejects(markTemplateTodo(owner(), { vmId: AGENT, todoId: "channel", done: true }), /cannot be marked by hand/);
      view = await markTemplateTodo(owner(), { vmId: AGENT, todoId: "example-token", done: true });
      assert.equal(view.todo.find((t) => t.id === "example-token")?.done, true);
    });
  } finally {
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
    await db.delete(vm).where(and(eq(vm.organizationId, ORG)));
    await deleteThrowawayOrg(ORG);
    await db.delete(user).where(eq(user.id, OWNER));
  }
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

void main();
