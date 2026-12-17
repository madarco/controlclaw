/**
 * DB-backed test for the agent MCP endpoint (docs/plans/controlplane-mcp.md, PR 4): the firewall's
 * token, the organization switch, what an agent may read, and its change requests through to the
 * approver's procedure. The firewall is a key pair made here; nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mcp)/lib/agent-mcp.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq, like } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { vm } from "@/lib/db/schema/vm";
import { egressRule } from "@/lib/db/schema/mitm";
import { llmCredential, agentLlmBinding } from "@/lib/db/schema/llm";
import { permissionRequest, securityRule } from "@/lib/db/schema/permissions";
import { agentActivity } from "@/lib/db/schema/activity";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { router } from "@/lib/orpc.router";
import { POST } from "@/app/(mcp)/api/mcp/agent/route";
import { GET as boxGET, POST as boxPOST } from "@/app/(vm)/api/vm-agent/permission/route";
import { importPKCS8, SignJWT } from "jose";
import { sha256Hex } from "@/lib/mcp/agent-auth";
import { MAX_PENDING_PER_AGENT } from "@/lib/mcp/agent-requests.server";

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
const agentKeys = generateEd25519Keypair();
const FW = cuid();
const AGENT = cuid();
const PEER = cuid();
const OTHER_AGENT = cuid();
const OWNER = `test-amcp-owner-${cuid().slice(0, 8)}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

async function call(method: string, params: Record<string, unknown> = {}, opts: { agentVmId?: string; purpose?: string; key?: string; signer?: string; tamper?: boolean } = {}) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const token = await signJwt(
    { vmId: opts.signer ?? FW, purpose: opts.purpose ?? "agent-mcp", agentVmId: opts.agentVmId ?? AGENT, bodySha256: sha256Hex(body), jti: cuid() },
    opts.key ?? fwKeys.privateKey,
  );
  const response = await POST(
    new Request("http://localhost:3000/api/mcp/agent", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` },
      body: opts.tamper ? body.replace('"id":1', '"id":2') : body,
    }),
  );
  const text = await response.text();
  const data = /data: (\{.*\})/.exec(text)?.[1] ?? text;
  return { status: response.status, body: JSON.parse(data || "{}") };
}
const tools = async () => ((await call("tools/list")).body.result?.tools ?? []).map((t: { name: string }) => t.name).sort();
const tool = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call("tools/call", { name, arguments: args });
  return { isError: r.body.result?.isError === true, out: JSON.parse(r.body.result?.content?.[0]?.text ?? "null"), raw: r };
};
/** With the switch off: the status tool and the bug reports to ControlClaw (docs/features/bug-reports.md). */
const OFF_TOOLS = ["controlclaw_status", "support_get_report", "support_list_reports", "support_reply", "support_report_bug"];
const setMode = (mode: "off" | "read" | "read_and_request") => db.update(organization).set({ agentMcp: mode }).where(eq(organization.id, ORG));
const owner = () =>
  createRouterClient(router, {
    context: { headers: new Headers(), principal: { kind: "user", userId: OWNER, organizationId: ORG, memberRole: "owner", teamIds: [], scopes: [], clientId: "test" } },
  });

async function main() {
  ORG = await createThrowawayOrg("amcp");
  OTHER_ORG = await createThrowawayOrg("amcp-other");
  await db.insert(user).values({ id: OWNER, name: "Agent MCP Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-amcp-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, ...box },
    { id: AGENT, organizationId: ORG, name: `amcp-bot-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: agentKeys.publicKey, ...box },
    { id: PEER, organizationId: ORG, name: `amcp-peer-${PEER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
    { id: OTHER_AGENT, organizationId: OTHER_ORG, name: `amcp-other-${OTHER_AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box },
  ]);
  const credentialId = cuid();
  await db.insert(llmCredential).values({ id: credentialId, organizationId: ORG, provider: "openai", kind: "api_key", hint: "sk-…SENTINELHINT", placeholder: "__SENTINEL_PLACEHOLDER", state: "active" });
  await db.insert(agentLlmBinding).values({ id: cuid(), organizationId: ORG, vmId: AGENT, credentialId, model: "gpt-5", role: "primary", state: "active" });
  const orgRule = cuid();
  await db.insert(egressRule).values({ id: orgRule, organizationId: ORG, name: "org wide", matchDomain: "example.com", effect: "allow" });

  try {
    console.log("agent MCP: auth");
    await check("a new organization starts with ControlClaw tools for agents on", async () => {
      const [row] = await db.select({ mode: organization.agentMcp }).from(organization).where(eq(organization.id, ORG));
      assert.equal(row.mode, "read_and_request");
    });
    await check("the agent's own key cannot sign: only its firewall's", async () => {
      assert.equal((await call("tools/list", {}, { signer: AGENT, key: agentKeys.privateKey })).status, 401);
    });
    await check("a token for another purpose is refused", async () => {
      assert.equal((await call("tools/list", {}, { purpose: "access" })).status, 401);
    });
    await check("a token with no expiry is refused, even when signed by the firewall", async () => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
      const token = await new SignJWT({ vmId: FW, purpose: "agent-mcp", agentVmId: AGENT, bodySha256: sha256Hex(body) })
        .setProtectedHeader({ alg: "EdDSA" })
        .setIssuedAt()
        .sign(await importPKCS8(fwKeys.privateKey, "EdDSA"));
      const r = await POST(new Request("http://localhost:3000/api/mcp/agent", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body }));
      assert.equal(r.status, 401);
    });
    await check("a body that does not match the token is refused", async () => {
      assert.equal((await call("tools/list", {}, { tamper: true })).status, 401);
    });
    await check("an agent of another organization is refused", async () => {
      assert.equal((await call("tools/list", {}, { agentVmId: OTHER_AGENT })).status, 403);
    });
    await check("a firewall that has not said it serves the gate is refused", async () => {
      await db.update(vm).set({ access: null }).where(eq(vm.id, FW));
      assert.equal((await call("tools/list")).status, 403);
      await db.update(vm).set({ access: { controlplaneMcp: true } as never }).where(eq(vm.id, FW));
    });

    console.log("agent MCP: modes and reads");
    await check("off: one tool that says so", async () => {
      await setMode("off");
      assert.deepEqual(await tools(), OFF_TOOLS);
      const r = await tool("controlclaw_status");
      assert.equal(r.out.enabled, false);
    });
    await check("read: reads only, no request tools", async () => {
      await setMode("read");
      assert.deepEqual(await tools(), ["agent_settings", "agents_list", "ai_false_alarms", "ai_finding", "ai_finding_session", "ai_usage", "app_rules", "brain_apps", "egress_rules", "email_rules", "model_check", "my_status", "problems_list", "security_rule_activity", "security_rules", "skill_agents", "skill_get", "skills_list", "support_get_report", "support_list_reports", "support_reply", "support_report_bug", "template_get", "template_state", "templates_list", "whoami"]);
    });
    await check("reads name models, never a key, hint or placeholder", async () => {
      const r = await tool("agent_settings");
      assert.equal(r.out.models[0].model, "gpt-5");
      const all = JSON.stringify(r.out) + JSON.stringify((await tool("agents_list")).out);
      assert.ok(!all.includes("SENTINEL"), all);
      assert.ok(!("credentialId" in r.out.models[0]));
    });
    await check("a peer's settings can be read; an agent of another organization cannot", async () => {
      assert.equal((await tool("agent_settings", { agentId: PEER })).out.agentId, PEER);
      assert.equal((await tool("agent_settings", { agentId: OTHER_AGENT })).isError, true);
    });
    await check("egress rules say which ones the agent may ask to change", async () => {
      const rules = (await tool("egress_rules")).out as Array<{ id: string; yoursToRequestChanges: boolean; appliesTo: string }>;
      const org = rules.find((r) => r.id === orgRule)!;
      assert.equal(org.appliesTo, "every agent");
      assert.equal(org.yoursToRequestChanges, false);
    });
    await check("every call is an Activity row for the agent, without arguments", async () => {
      const rows = await db.select().from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
      assert.ok(rows.length >= 3);
      assert.ok(rows.every((r) => r.vmId === AGENT && r.status !== "started"));
    });

    await check("an agent's own setting narrows the organization's, and never widens it", async () => {
      await setMode("read_and_request");
      await db.update(vm).set({ agentMcp: "read" }).where(eq(vm.id, AGENT));
      assert.ok(!(await tools()).includes("request_egress_rule_create"));
      await db.update(vm).set({ agentMcp: "off" }).where(eq(vm.id, AGENT));
      assert.deepEqual(await tools(), OFF_TOOLS);
      await setMode("off");
      await db.update(vm).set({ agentMcp: "read" }).where(eq(vm.id, AGENT));
      assert.deepEqual(await tools(), OFF_TOOLS, "read on the agent cannot widen an organization that is off");
      await db.update(vm).set({ agentMcp: null }).where(eq(vm.id, AGENT));
    });

    console.log("agent MCP: change requests");
    await setMode("read_and_request");
    let requestId = "";
    await check("a request becomes a pending settings_change card with a structured proposal", async () => {
      const r = await tool("request_egress_rule_create", { host: "api.github.com", method: "GET", effect: "allow", reason: "I need to read issues for the person I work for." });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      requestId = r.out.requestId;
      const [row] = await db.select().from(permissionRequest).where(eq(permissionRequest.id, requestId));
      assert.equal(row.kind, "settings_change");
      assert.equal(row.status, "pending");
      assert.equal(row.vmId, AGENT);
      const proposal = row.proposal as { widening: boolean; input: { vmId: string }; action: string };
      assert.equal(proposal.widening, true);
      assert.equal(proposal.input.vmId, AGENT);
      assert.ok(row.expiresAt && row.expiresAt.getTime() - Date.now() > 23 * 3600_000);
      assert.match(row.title, /Add rule for .*Allow GET api\.github\.com/);
    });
    await check("the same request again returns the same card", async () => {
      const r = await tool("request_egress_rule_create", { host: "api.github.com", method: "GET", effect: "allow", reason: "Again." });
      assert.equal(r.out.requestId, requestId);
      assert.equal(r.out.deduped, true);
    });
    await check("an allow-everything security rule does not decide it", async () => {
      await db.insert(securityRule).values({ id: cuid(), organizationId: ORG, name: "allow all", kinds: [], effect: "allow", priority: 1 });
      const r = await tool("request_egress_rule_create", { host: "pypi.org", effect: "allow", reason: "Install a package." });
      const [row] = await db.select().from(permissionRequest).where(eq(permissionRequest.id, r.out.requestId));
      assert.equal(row.status, "pending");
      await db.delete(securityRule).where(eq(securityRule.organizationId, ORG));
    });
    await check("an org-wide rule cannot be the subject of a request", async () => {
      const r = await tool("request_egress_rule_update", { ruleId: orgRule, effect: "block", reason: "x" });
      assert.equal(r.isError, true);
      assert.equal(r.out.code, "NOT_FOUND");
    });
    await check("no tunnel and no unknown fields sneak in", async () => {
      const r = await tool("request_egress_rule_create", { host: "evil.example", effect: "tunnel", reason: "x" });
      assert.equal(r.isError, true);
      assert.equal(r.out.code, "BAD_REQUEST");
    });
    await check("the request tools never write a rule themselves", async () => {
      const rules = await db.select().from(egressRule).where(eq(egressRule.vmId, AGENT));
      assert.equal(rules.length, 0);
    });
    await check("approving runs the console procedure as the approver: the rule exists, scoped to the agent", async () => {
      const r = await owner().requests.resolvePermissionRequest({ id: requestId, decision: "approved" });
      assert.equal(r.status, "applied", JSON.stringify(r));
      const rules = await db.select().from(egressRule).where(eq(egressRule.vmId, AGENT));
      assert.equal(rules.length, 1);
      assert.equal(rules[0].matchDomain, "api.github.com");
      assert.equal(rules[0].effect, "allow");
      const status = await tool("request_status", { requestId });
      assert.equal(status.out.status, "applied");
    });
    await check("a rule changed since the agent asked is not applied", async () => {
      const [own] = await db.select().from(egressRule).where(eq(egressRule.vmId, AGENT));
      const r = await tool("request_egress_rule_update", { ruleId: own.id, path: "/repos/*", reason: "Only the repos API." });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      await db.update(egressRule).set({ name: "renamed by a person", updatedAt: new Date(Date.now() + 1000) }).where(eq(egressRule.id, own.id));
      const resolved = await owner().requests.resolvePermissionRequest({ id: r.out.requestId, decision: "approved" });
      assert.equal(resolved.status, "failed");
      assert.match(resolved.applyError ?? "", /changed since/);
      const status = await tool("request_status", { requestId: r.out.requestId });
      assert.equal(status.out.status, "failed");
    });
    await check("after a deny, the same request is refused for a day", async () => {
      const r = await tool("request_egress_rule_create", { host: "pastebin.com", effect: "allow", reason: "Share a log." });
      await owner().requests.resolvePermissionRequest({ id: r.out.requestId, decision: "denied" });
      const again = await tool("request_egress_rule_create", { host: "pastebin.com", effect: "allow", reason: "Please." });
      assert.equal(again.isError, true);
      assert.equal(again.out.code, "CONFLICT");
    });
    await check("Always allow is refused for an agent's settings change", async () => {
      const r = await tool("request_egress_rule_create", { host: "always.example", effect: "allow", reason: "x" });
      await assert.rejects(owner().requests.approveAlways({ id: r.out.requestId }));
      await tool("request_cancel", { requestId: r.out.requestId });
      const status = await tool("request_status", { requestId: r.out.requestId });
      assert.equal(status.out.status, "expired");
    });
    await check("the agent box cannot list or settle its own settings change through the box route", async () => {
      const r = await tool("request_egress_rule_create", { host: "selfapprove.example", effect: "allow", reason: "x" });
      const [row] = await db.select().from(permissionRequest).where(eq(permissionRequest.id, r.out.requestId));
      const boxToken = await signJwt({ vmId: AGENT }, agentKeys.privateKey);
      const headers = { authorization: `Bearer ${boxToken}`, "content-type": "application/json" };
      const listed = await (await boxGET(new Request("http://localhost/api/vm-agent/permission", { headers }))).json();
      assert.ok(!JSON.stringify(listed).includes(row.externalId!), "not in the pull list");
      const settle = await boxPOST(new Request("http://localhost/api/vm-agent/permission", { method: "POST", headers, body: JSON.stringify({ permission_id: row.externalId, resolution: "approved" }) }));
      assert.equal(settle.status, 403);
      const [after] = await db.select().from(permissionRequest).where(eq(permissionRequest.id, row.id));
      assert.equal(after.status, "pending");
    });
    await check(`at most ${MAX_PENDING_PER_AGENT} requests wait at once`, async () => {
      await db.delete(permissionRequest).where(and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.status, "pending")));
      for (let i = 0; i < MAX_PENDING_PER_AGENT; i++) {
        const r = await tool("request_egress_rule_create", { host: `host${i}.example`, effect: "block", reason: "x" });
        assert.equal(r.isError, false, JSON.stringify(r.out));
      }
      const over = await tool("request_egress_rule_create", { host: "one-more.example", effect: "block", reason: "x" });
      assert.equal(over.out.code, "TOO_MANY_REQUESTS");
    });
    await check("a narrowing request is marked as such", async () => {
      const [row] = await db.select().from(permissionRequest).where(and(eq(permissionRequest.organizationId, ORG), like(permissionRequest.title, "%host0.example%")));
      assert.equal((row.proposal as { widening: boolean }).widening, false);
    });
  } finally {
    await db.delete(permissionRequest).where(eq(permissionRequest.organizationId, ORG));
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    await db.delete(agentLlmBinding).where(eq(agentLlmBinding.organizationId, ORG));
    await db.delete(llmCredential).where(eq(llmCredential.organizationId, ORG));
    await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, OTHER_ORG));
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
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
