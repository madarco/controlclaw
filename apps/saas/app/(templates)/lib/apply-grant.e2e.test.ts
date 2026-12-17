/**
 * DB-backed test for the template apply grant (docs/plans/agent-templates.md): what the runner on
 * an agent may read and change through the agent MCP, and that a change needs a confirmed apply
 * that lists exactly it. The firewall is a key pair made here; nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/apply-grant.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { egressRule } from "@/lib/db/schema/mitm";
import { securityRule } from "@/lib/db/schema/permissions";
import { templateApplyGrant } from "@/lib/db/schema/templates";
import { agentActivity } from "@/lib/db/schema/activity";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { router } from "@/lib/orpc.router";
import { POST } from "@/app/(mcp)/api/mcp/agent/route";
import { sha256Hex } from "@/lib/mcp/agent-auth";
import { applySetting } from "@/app/(templates)/lib/apply-grant.server";
import { SettingStepError } from "@/app/(templates)/lib/setting-tools.server";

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
const AGENT = cuid();
const PEER = cuid();
const OUTSIDER = cuid();
const OWNER = `test-tpl-owner-${cuid().slice(0, 8)}`;
const MEMBER = `test-tpl-member-${cuid().slice(0, 8)}`;
const ADMIN = `test-tpl-admin-${cuid().slice(0, 8)}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

async function call(method: string, params: Record<string, unknown>, agentVmId = AGENT) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const token = await signJwt({ vmId: FW, purpose: "agent-mcp", agentVmId, bodySha256: sha256Hex(body), jti: cuid() }, fwKeys.privateKey);
  const response = await POST(
    new Request("http://localhost:3000/api/mcp/agent", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` },
      body,
    }),
  );
  const text = await response.text();
  return JSON.parse(/data: (\{.*\})/.exec(text)?.[1] ?? (text || "{}"));
}
const tool = async (name: string, args: Record<string, unknown>, agentVmId = AGENT) => {
  const r = await call("tools/call", { name, arguments: args }, agentVmId);
  return { isError: r.result?.isError === true || !!r.error, out: JSON.parse(r.result?.content?.[0]?.text ?? "null"), raw: r };
};
const as = (userId: string, memberRole: "owner" | "admin" | "member") =>
  createRouterClient(router, { context: { headers: new Headers(), principal: { kind: "user", userId, organizationId: ORG, memberRole, teamIds: [], scopes: [], clientId: "test" } } });
const setMode = (mode: "off" | "read" | "read_and_request") => db.update(organization).set({ agentMcp: mode }).where(eq(organization.id, ORG));
/** The runner's calls a minute are counted from these rows; a new group of checks starts from none. */
const resetCalls = () => db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
const agentRef = () => ({ id: AGENT, name: "tpl-bot", organizationId: ORG });
const rules = (vmId = AGENT) => db.select().from(egressRule).where(and(eq(egressRule.organizationId, ORG), eq(egressRule.vmId, vmId)));

const HUBSPOT = { stepId: "hubspot-access", tool: "egress_create_rule", values: { matchDomain: "api.hubspot.com", effect: "allow" } };
const SHELL = { stepId: "ask-exec", tool: "security_create_rule", values: { kinds: ["exec"], effect: "ask" } };
const apply = (step: { stepId: string; tool: string; values: Record<string, unknown> }, extra: Record<string, unknown> = {}, agentVmId = AGENT) =>
  tool("setting_apply", { template: "sales", stepId: step.stepId, tool: step.tool, values: step.values, ...extra }, agentVmId);

async function main() {
  ORG = await createThrowawayOrg("tpl");
  OTHER_ORG = await createThrowawayOrg("tpl-other");
  await db.insert(user).values([
    { id: OWNER, name: "Template Owner", email: `${OWNER}@example.com` },
    { id: MEMBER, name: "Template Member", email: `${MEMBER}@example.com` },
    { id: ADMIN, name: "Template Admin", email: `${ADMIN}@example.com` },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: ADMIN, role: "admin", createdAt: new Date() },
  ]);
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tpl-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, ...box },
    { id: AGENT, organizationId: ORG, name: `tpl-bot-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
    { id: PEER, organizationId: ORG, name: `tpl-peer-${PEER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
    { id: OUTSIDER, organizationId: OTHER_ORG, name: `tpl-out-${OUTSIDER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box },
  ]);
  let grantId = "";

  try {
    console.log("template settings: reading");
    await check("the runner's tools are not in the list the agent's model sees", async () => {
      const names = ((await call("tools/list", {})).result?.tools ?? []).map((t: { name: string }) => t.name);
      assert.ok(names.includes("whoami"));
      assert.ok(!names.some((n: string) => n.startsWith("setting_")));
    });
    await check("a read says the rule is not there yet", async () => {
      const r = await tool("setting_read", { tool: HUBSPOT.tool, values: HUBSPOT.values });
      assert.equal(r.isError, false);
      assert.equal(r.out.holds, false);
      assert.match(r.out.message, /has no allow rule for api\.hubspot\.com/);
    });
    await check("with the switch off and no confirmed apply, a read is refused in words", async () => {
      await setMode("off");
      const r = await tool("setting_read", { tool: HUBSPOT.tool, values: HUBSPOT.values });
      assert.equal(r.isError, true);
      assert.equal(r.out.code, "READ_OFF");
      await setMode("read");
    });
    await check("a tool that is not supported, a wrong value and a vmId are refused with the reason", async () => {
      assert.match((await tool("setting_read", { tool: "kill_switch_release", values: {} })).out.message, /cannot be used in a template yet/);
      assert.match((await tool("setting_read", { tool: HUBSPOT.tool, values: { matchDomain: "a.com", effect: "alow" } })).out.message, /"effect"/);
      assert.match((await tool("setting_read", { tool: HUBSPOT.tool, values: { ...HUBSPOT.values, vmId: PEER } })).out.message, /"vmId" cannot be set/);
    });

    await check("a value the console would store differently, and a tunnel rule, are refused", async () => {
      assert.match((await tool("setting_read", { tool: HUBSPOT.tool, values: { ...HUBSPOT.values, aiReview: true } })).out.message, /"aiReview" cannot be set in a template/);
      assert.match((await tool("setting_read", { tool: HUBSPOT.tool, values: { matchDomain: "a.com", effect: "tunnel" } })).out.message, /tunnel rule cannot be made/);
    });
    await check("a narrower rule a person made is not taken for the step's rule", async () => {
      const id = cuid();
      await db.insert(egressRule).values({ id, organizationId: ORG, vmId: AGENT, name: "by hand", matchDomain: "api.hubspot.com", effect: "allow", exit: "residential" });
      assert.equal((await tool("setting_read", { tool: HUBSPOT.tool, values: HUBSPOT.values })).out.holds, false);
      await db.delete(egressRule).where(eq(egressRule.id, id));
    });

    console.log("template settings: changing");
    await check("without a confirmed apply, a change is refused and nothing is written", async () => {
      const r = await apply(HUBSPOT);
      assert.equal(r.out.code, "NO_GRANT");
      assert.equal(r.out.message, "this change needs an owner to confirm the apply in the console. Nothing was changed.");
      assert.equal((await rules()).length, 0);
    });
    await check("a member cannot confirm an apply; a wrong step is refused when confirming", async () => {
      await assert.rejects(as(MEMBER, "member").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [HUBSPOT] }), /Forbidden|FORBIDDEN/i);
      await assert.rejects(as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [{ ...HUBSPOT, values: { effect: "allow" } }] }), /step "hubspot-access"/);
      await assert.rejects(as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [{ stepId: "stop", tool: "kill_switch_release", values: {} }] }), /cannot be used in a template yet/);
      await assert.rejects(as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT, OUTSIDER], steps: [HUBSPOT] }), /agent of this organization/);
    });
    await check("an owner confirms once, for both steps; the grant lasts 30 minutes and stores no values", async () => {
      const grant = await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [HUBSPOT, SHELL] });
      grantId = grant.grantId;
      const minutes = (new Date(grant.expiresAt).getTime() - Date.now()) / 60_000;
      assert.ok(minutes > 29 && minutes <= 30);
      const [row] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, grantId));
      assert.doesNotMatch(JSON.stringify(row), /hubspot\.com/);
    });
    await check("other values, another step id, another template or another run id do not match the grant", async () => {
      assert.equal((await apply({ ...HUBSPOT, values: { matchDomain: "evil.example", effect: "allow" } })).out.code, "NO_GRANT");
      assert.equal((await apply({ ...HUBSPOT, stepId: "other" })).out.code, "NO_GRANT");
      assert.equal((await tool("setting_apply", { template: "other", stepId: HUBSPOT.stepId, tool: HUBSPOT.tool, values: HUBSPOT.values })).out.code, "NO_GRANT");
      assert.equal((await apply(HUBSPOT, { runId: "not-this-run" })).out.code, "NO_GRANT");
      assert.equal((await rules()).length, 0);
    });
    await check("an agent the grant does not name gets nothing", async () => {
      assert.equal((await apply(HUBSPOT, {}, PEER)).out.code, "NO_GRANT");
      assert.equal((await rules(PEER)).length, 0);
    });
    await check("the agent it names makes the change, for itself only, as the owner", async () => {
      const r = await apply(HUBSPOT, { runId: grantId });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      assert.equal(r.out.changed, true);
      const [rule] = await rules();
      assert.equal(rule.matchDomain, "api.hubspot.com");
      assert.equal(rule.vmId, AGENT);
      assert.equal(rule.name, "sales: hubspot-access");
      assert.equal((await tool("setting_read", { tool: HUBSPOT.tool, values: HUBSPOT.values })).out.holds, true);
    });
    await check("two agents finishing at the same moment are both recorded", async () => {
      const grant = await as(OWNER, "owner").templates.confirmApply({ templateName: "both", vmIds: [AGENT, PEER], steps: [HUBSPOT] });
      await Promise.all([tool("setting_finish", { runId: grant.grantId }), tool("setting_finish", { runId: grant.grantId }, PEER)]);
      const [row] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, grant.grantId));
      assert.deepEqual(Object.keys(row.finished).sort(), [AGENT, PEER].sort());
    });
    await check("the same change asked twice at once is made once", async () => {
      const step = { stepId: "docs", tool: "egress_create_rule", values: { matchDomain: "docs.example.com", effect: "allow" } };
      await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [step] });
      const both = await Promise.all([apply(step), apply(step)]);
      assert.deepEqual(both.map((r) => r.out.changed).sort(), [false, true]);
      assert.equal((await rules()).filter((r) => r.matchDomain === "docs.example.com").length, 1);
      await db.delete(egressRule).where(and(eq(egressRule.organizationId, ORG), eq(egressRule.matchDomain, "docs.example.com")));
    });
    await check("asked again, it is not made twice", async () => {
      const r = await apply(HUBSPOT);
      assert.equal(r.out.changed, false);
      assert.equal((await rules()).length, 1);
    });
    await check("the security rule step works the same way", async () => {
      assert.equal((await tool("setting_read", { tool: SHELL.tool, values: SHELL.values })).out.holds, false);
      assert.equal((await apply(SHELL)).out.changed, true);
      const made = await db.select().from(securityRule).where(and(eq(securityRule.organizationId, ORG), eq(securityRule.vmId, AGENT)));
      assert.equal(made.length, 1);
      assert.deepEqual([made[0].effect, made[0].kinds], ["ask", ["exec"]]);
      assert.equal((await tool("setting_read", { tool: SHELL.tool, values: SHELL.values })).out.holds, true);
    });
    await check("each call is on Activity, and the change and the confirmation are events", async () => {
      const calls = await db.select().from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
      assert.ok(calls.some((c) => c.summary?.startsWith("setting_apply") && c.status === "succeeded"));
      assert.ok(calls.some((c) => c.summary?.startsWith("setting_apply") && c.status === "blocked"));
      const types = (await db.select().from(event).where(eq(event.organizationId, ORG))).map((e) => e.type);
      assert.ok(types.includes("template_apply.confirmed"));
      assert.equal(types.filter((t) => t === "template_apply.setting").length, 3);
    });

    console.log("template settings: a write is made once");
    await resetCalls();
    await check("a confirmation with no steps is refused", async () => {
      await assert.rejects(as(OWNER, "owner").templates.confirmApply({ templateName: "empty", vmIds: [AGENT], steps: [] }));
    });
    await check("after the owner deletes the rule, the agent cannot bring it back under the same confirmation", async () => {
      const step = { stepId: "once", tool: "egress_create_rule", values: { matchDomain: "once.example.com", effect: "allow" } };
      const grant = await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [step] });
      assert.equal((await apply(step, { runId: grant.grantId })).out.changed, true);
      const made = (await rules()).filter((r) => r.matchDomain === "once.example.com");
      assert.equal(made.length, 1);
      // Flipped to block: still not touched, and not made again next to it.
      await db.update(egressRule).set({ effect: "block" }).where(eq(egressRule.id, made[0].id));
      assert.equal((await apply(step, { runId: grant.grantId })).out.changed, false);
      await db.delete(egressRule).where(eq(egressRule.id, made[0].id));
      const again = await apply(step, { runId: grant.grantId });
      assert.deepEqual([again.isError, again.out.changed], [false, false]);
      assert.match(again.out.message, /has no allow rule for once\.example\.com/);
      assert.equal((await rules()).filter((r) => r.matchDomain === "once.example.com").length, 0);
      const [row] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, grant.grantId));
      assert.match(row.applied[`${AGENT}:once`] ?? "", /^20\d\d-/);
      // A new confirmation is what brings it back.
      await as(OWNER, "owner").templates.revokeApply({ grantId: grant.grantId });
      await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [step] });
      assert.equal((await apply(step)).out.changed, true);
      await db.delete(egressRule).where(and(eq(egressRule.organizationId, ORG), eq(egressRule.matchDomain, "once.example.com")));
    });
    await check("twenty of the same call at once: one makes the rule, the rest wait and say it is made, no connection is held meanwhile", async () => {
      await resetCalls();
      const step = { stepId: "many", tool: "egress_create_rule", values: { matchDomain: "many.example.com", effect: "allow" } };
      await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [step] });
      const all = await Promise.all(Array.from({ length: 20 }, () => apply(step)));
      assert.deepEqual(all.map((r) => r.isError), Array(20).fill(false));
      assert.equal(all.filter((r) => r.out.changed).length, 1);
      assert.equal((await rules()).filter((r) => r.matchDomain === "many.example.com").length, 1);
      await db.delete(egressRule).where(and(eq(egressRule.organizationId, ORG), eq(egressRule.matchDomain, "many.example.com")));
    });
    await check("a grant that ended between the lookup and the write is not used", async () => {
      const step = { stepId: "late", tool: "egress_create_rule", values: { matchDomain: "late.example.com", effect: "allow" } };
      const call = { runId: null, template: "late", stepId: step.stepId, tool: step.tool, values: step.values };
      const before = new Date();
      for (const end of ["expired", "revoked", "finished"] as const) {
        const grant = await as(OWNER, "owner").templates.confirmApply({ templateName: "late", vmIds: [AGENT], steps: [step] });
        // The lookup sees the grant as it was a moment ago; by the time of the write it is over.
        if (end === "expired") await db.update(templateApplyGrant).set({ expiresAt: new Date(before.getTime() + 1) }).where(eq(templateApplyGrant.id, grant.grantId));
        if (end === "revoked") await db.update(templateApplyGrant).set({ revokedAt: new Date() }).where(eq(templateApplyGrant.id, grant.grantId));
        if (end === "finished") await db.update(templateApplyGrant).set({ finished: { [AGENT]: new Date().toISOString() } }).where(eq(templateApplyGrant.id, grant.grantId));
        if (end === "expired") {
          await assert.rejects(applySetting(agentRef(), call, before), (e) => e instanceof SettingStepError && e.code === "NO_GRANT", end);
        } else {
          // Revoked and finished are seen by the lookup itself; the write's own condition is the same one.
          await assert.rejects(applySetting(agentRef(), call), (e) => e instanceof SettingStepError && e.code === "NO_GRANT", end);
        }
      }
      assert.equal((await rules()).filter((r) => r.matchDomain === "late.example.com").length, 0);
    });
    await check("when one confirmer lost the role, another person's grant for the same step still works", async () => {
      const step = { stepId: "two", tool: "egress_create_rule", values: { matchDomain: "two.example.com", effect: "allow" } };
      await as(ADMIN, "admin").templates.confirmApply({ templateName: "two", vmIds: [AGENT], steps: [step] });
      await as(OWNER, "owner").templates.confirmApply({ templateName: "two", vmIds: [AGENT], steps: [step] });
      // The newest grant is the owner's, and the owner is demoted.
      await db.update(member).set({ role: "member" }).where(and(eq(member.userId, OWNER), eq(member.organizationId, ORG)));
      const r = await tool("setting_apply", { template: "two", stepId: step.stepId, tool: step.tool, values: step.values });
      await db.update(member).set({ role: "owner" }).where(and(eq(member.userId, OWNER), eq(member.organizationId, ORG)));
      assert.deepEqual([r.isError, r.out.changed], [false, true]);
      await db.delete(egressRule).where(and(eq(egressRule.organizationId, ORG), eq(egressRule.matchDomain, "two.example.com")));
    });
    await check("an agent that loops on refused calls is cut off, and the calls past the limit leave no row", async () => {
      await db.delete(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
      await resetCalls();
      const codes: string[] = [];
      for (let i = 0; i < 70; i++) codes.push((await apply({ ...HUBSPOT, stepId: `loop-${i}` })).out.code);
      assert.equal(codes.filter((c) => c === "NO_GRANT").length, 60);
      assert.deepEqual([...new Set(codes.slice(60))], ["TOO_MANY_REQUESTS"]);
      const rows = await db.select({ id: agentActivity.id }).from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
      assert.equal(rows.length, 60);
      // The agent's own tools are counted apart and still answer.
      assert.equal((await tool("whoami", {})).isError, false);
      await resetCalls();
    });
    await check("grants that ended more than a week ago are deleted when the organization confirms another", async () => {
      const old = await as(OWNER, "owner").templates.confirmApply({ templateName: "old", vmIds: [AGENT], steps: [HUBSPOT] });
      await db.update(templateApplyGrant).set({ expiresAt: new Date(Date.now() - 8 * 86_400_000) }).where(eq(templateApplyGrant.id, old.grantId));
      await as(OWNER, "owner").templates.confirmApply({ templateName: "new", vmIds: [AGENT], steps: [HUBSPOT] });
      assert.equal((await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, old.grantId))).length, 0);
      await db.delete(templateApplyGrant).where(eq(templateApplyGrant.organizationId, ORG));
    });

    console.log("template settings: the agent's own tools mode and mailbox");
    await resetCalls();
    await check("agent_tools_set_mode narrows the agent's own ControlClaw tools under a grant, and only its own", async () => {
      const step = { stepId: "controlclaw-tools", tool: "agent_tools_set_mode", values: { mode: "read" } };
      assert.equal((await tool("setting_read", { tool: step.tool, values: step.values })).out.holds, false);
      assert.match((await tool("setting_read", { tool: step.tool, values: { mode: "everything" } })).out.message, /"mode"/);
      assert.match((await tool("setting_read", { tool: step.tool, values: { mode: "read", extra: 1 } })).out.message, /"extra" cannot be set/);
      assert.equal((await apply(step)).out.code, "NO_GRANT");
      await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [step] });
      assert.equal((await apply(step)).out.changed, true);
      const rows = await db.select({ id: vm.id, mode: vm.agentMcp }).from(vm).where(eq(vm.organizationId, ORG));
      assert.deepEqual([rows.find((r) => r.id === AGENT)?.mode, rows.find((r) => r.id === PEER)?.mode ?? null], ["read", null]);
      const read = await tool("setting_read", { tool: step.tool, values: step.values });
      assert.deepEqual([read.out.holds, read.out.message], [true, `Edit ControlClaw settings is read only for tpl-bot-${AGENT.slice(0, 6)}`]);
      // Narrowing only, against what the agent has now as well: an agent someone turned off is not
      // opened to "read" by a template, and "follow" is not something a template can ask for.
      await db.update(vm).set({ agentMcp: "off" }).where(eq(vm.id, AGENT));
      assert.equal((await tool("setting_read", { tool: step.tool, values: step.values })).out.holds, true);
      await as(OWNER, "owner").templates.confirmApply({ templateName: "narrow", vmIds: [AGENT], steps: [{ ...step, stepId: "again" }] });
      assert.equal((await tool("setting_apply", { template: "narrow", stepId: "again", tool: step.tool, values: step.values })).out.changed, false);
      assert.equal((await db.select({ mode: vm.agentMcp }).from(vm).where(eq(vm.id, AGENT)))[0]?.mode, "off");
      assert.match((await tool("setting_read", { tool: step.tool, values: { mode: "follow" } })).out.message, /a template can set read or off/);
      await assert.rejects(as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [{ stepId: "x", tool: step.tool, values: { mode: "follow" } }] }), /a template can set read or off/);
      await db.update(vm).set({ agentMcp: null }).where(eq(vm.id, AGENT));
    });
    await check("email_set_agent_outbound: an agent with no mailbox has nothing to set, so the step holds", async () => {
      const read = await tool("setting_read", { tool: "email_set_agent_outbound", values: { mode: "ask" } });
      assert.equal(read.out.holds, true);
      assert.match(read.out.message, /has no mailbox/);
      assert.match((await tool("setting_read", { tool: "email_set_agent_outbound", values: { mode: "anyone" } })).out.message, /"mode"/);
    });

    await check("a step with nothing to act on yet does not use up its write; a write cut off mid-way is free again after 90 seconds", async () => {
      const email = { stepId: "email", tool: "email_set_agent_outbound", values: { mode: "block" } };
      const grant = await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [email, { stepId: "cut", tool: "egress_create_rule", values: { matchDomain: "cut.example.com", effect: "allow" } }] });
      const r = await apply(email);
      assert.deepEqual([r.isError, r.out.changed], [false, false]);
      let [row] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, grant.grantId));
      assert.equal(row.applied[`${AGENT}:email`], undefined);
      // A request that died after taking the write, two minutes ago.
      await db.update(templateApplyGrant).set({ applied: { [`${AGENT}:cut`]: `pending:${new Date(Date.now() - 120_000).toISOString()}` } }).where(eq(templateApplyGrant.id, grant.grantId));
      const cut = await apply({ stepId: "cut", tool: "egress_create_rule", values: { matchDomain: "cut.example.com", effect: "allow" } });
      assert.equal(cut.out.changed, true, JSON.stringify(cut.out));
      [row] = await db.select().from(templateApplyGrant).where(eq(templateApplyGrant.id, grant.grantId));
      assert.match(row.applied[`${AGENT}:cut`] ?? "", /^20\d\d-/);
      await db.delete(egressRule).where(and(eq(egressRule.organizationId, ORG), eq(egressRule.matchDomain, "cut.example.com")));
    });

    console.log("template settings: how a grant ends");
    await check("when the person who confirmed is no longer an owner or admin, the grant is worth nothing", async () => {
      await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
      grantId = (await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [HUBSPOT] })).grantId;
      await db.update(member).set({ role: "member" }).where(and(eq(member.userId, OWNER), eq(member.organizationId, ORG)));
      assert.equal((await apply(HUBSPOT)).out.code, "FORBIDDEN");
      assert.equal((await rules()).length, 0);
      await db.update(member).set({ role: "owner" }).where(and(eq(member.userId, OWNER), eq(member.organizationId, ORG)));
    });
    await check("a finished run ends it for that agent", async () => {
      assert.equal((await tool("setting_finish", { runId: grantId })).isError, false);
      assert.equal((await apply(HUBSPOT)).out.code, "NO_GRANT");
    });
    await check("a revoked or expired grant no longer works, and under a grant a read works with the switch off", async () => {
      const grant = await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT, PEER], steps: [HUBSPOT] });
      await setMode("off");
      assert.equal((await tool("setting_read", { tool: HUBSPOT.tool, values: HUBSPOT.values })).out.holds, false);
      const peer = await apply(HUBSPOT, {}, PEER);
      assert.equal(peer.out.changed, true, JSON.stringify(peer.out));
      await as(OWNER, "owner").templates.revokeApply({ grantId: grant.grantId });
      assert.equal((await apply(HUBSPOT)).out.code, "NO_GRANT");
      const again = await as(OWNER, "owner").templates.confirmApply({ templateName: "sales", vmIds: [AGENT], steps: [HUBSPOT] });
      await db.update(templateApplyGrant).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(templateApplyGrant.id, again.grantId));
      assert.equal((await apply(HUBSPOT)).out.code, "NO_GRANT");
      assert.equal((await rules()).length, 0);
      await setMode("read");
    });
  } finally {
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
    await db.delete(securityRule).where(eq(securityRule.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, OTHER_ORG));
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    await db.delete(user).where(eq(user.id, OWNER));
    await db.delete(user).where(eq(user.id, MEMBER));
    await db.delete(user).where(eq(user.id, ADMIN));
  }
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

void main();
