/**
 * DB-backed test for the template tools a connected app gets (docs/features/mcp.md, "Agents and
 * templates"): who is offered which, what the reads give away, and applying a template to a running
 * agent in three calls with the firewall's code in the middle. The firewall and the agent are stood
 * in for, as in template-code.e2e.test.ts.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(templates)/lib/templates-tools.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm, vmConfig } from "@/lib/db/schema/vm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET, POST } from "@/app/(vm)/api/vm-agent/template/route";
import { router } from "@/lib/orpc.router";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import { publicTools } from "@/lib/mcp/public-server";
import { SCOPE_WRITE } from "@/lib/mcp/config";
import type { MemberRole } from "@/lib/permissions";
import { saveOrgTemplate } from "./org-templates.server";
import { agentActivity } from "@/lib/db/schema/activity";
import { CONFIRMS_PER_MINUTE, overMcpRateLimit } from "@/lib/mcp/rate-limit";
import { withConsoleConfirm } from "@/lib/mcp/public-server";
import { onApplyCommandResult } from "./template-code.server";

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
const OWNER = `test-tpltools-owner-${cuid().slice(0, 8)}`;
let ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

const principal = (memberRole: MemberRole, write = true) => ({ kind: "user" as const, userId: OWNER, organizationId: ORG, memberRole, teamIds: [], scopes: ["cc:read", ...(write ? [SCOPE_WRITE] : [])], clientId: "test" });
const offered = (memberRole: MemberRole, write = true, codesInConsole = false) => publicTools({ principal: principal(memberRole, write), codesInConsole }).map((t) => t.name);
/** A tool as the hosted server runs it: the role check, the console's own procedure, the projection. */
async function tool(name: string, input: Record<string, unknown> = {}, memberRole: MemberRole = "owner") {
  const found = catalog.find((t) => t.name === name);
  assert.ok(found, `no tool ${name}`);
  const client = createRouterClient(router, { context: { headers: new Headers(), principal: principal(memberRole) } });
  return (await callTool(found, client, found.input.parse(input), { memberRole, organizationId: ORG })) as Record<string, any>;
}
async function agentCall(method: "GET" | "POST", body?: unknown) {
  const token = await signJwt({ vmId: AGENT }, keys.privateKey);
  const handler = method === "GET" ? GET : POST;
  const response = await handler(new Request("http://localhost:3000/api/vm-agent/template", { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function firewallAnswers(action: "apply.propose" | "apply.confirm", result: { ok: boolean; status: string; message?: string; data?: Record<string, unknown> }) {
  const [row] = await db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, action))).orderBy(desc(firewallCommand.createdAt));
  assert.ok(row, `no ${action} was sent`);
  await onApplyCommandResult({ id: FW, organizationId: ORG }, { ...row, result: result as never });
  return row;
}

const NEW = ["template_preview", "template_apply", "template_apply_confirm", "template_cancel", "agents_create", "agents_create_several"];
const READS = ["templates_list", "templates_get", "agent_template_get"];

async function main() {
  ORG = await createThrowawayOrg("tpltools");
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-tpltools-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), updateState: { supported: true, applyCode: true, progress: null, at: new Date().toISOString() }, ...box },
    { id: AGENT, organizationId: ORG, name: `tpltools-${AGENT.slice(0, 6)}`, domainSuffix: "vm.controlclaw.com", status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: keys.publicKey, software: { features: ["templates", "templates_apply", "templates_org", "templates_code"] } as never, ...box },
  ]);
  await db.insert(vmConfig).values({ id: cuid(), vmId: AGENT, metadata: { template: "ops", displayName: "Atlas", channels: [] } });
  const saved = await saveOrgTemplate({ userId: OWNER, organizationId: ORG, memberRole: "owner" }, {
    name: "Sales agent",
    files: [
      { path: "template.yaml", executable: false, content: "name: sales-assistant\nsteps:\n  - id: soul\n    title: Write the instructions\n    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }\n  - id: crm\n    title: Install the CRM tool\n    run: { apply: scripts/a.sh, verify: scripts/v.sh }\n" },
      { path: "files/SOUL.md", executable: false, content: "You help the sales team.\n" },
      { path: "scripts/a.sh", executable: true, content: "#!/bin/bash\ncrm install\n" },
      { path: "scripts/v.sh", executable: true, content: "#!/bin/bash\ncrm whoami\n" },
    ],
  });
  assert.ok(saved.ok);
  const ORG_TEMPLATE = saved.ok ? saved.id : "";

  try {
    console.log("who is offered what");
    await check("owners and admins with Change settings get the writes; a member, and a read-only connection, get the reads", async () => {
      for (const role of ["owner", "admin"] as const) for (const name of [...NEW, ...READS, "agent_batch_get"]) assert.ok(offered(role).includes(name), `${role}: ${name}`);
      for (const name of NEW) assert.ok(!offered("owner", false).includes(name), `read-only: ${name}`);
      for (const name of READS) assert.ok(offered("owner", false).includes(name), `read-only: ${name}`);
      for (const name of [...NEW, "agent_batch_get"]) assert.ok(!offered("member").includes(name), `member: ${name}`);
      for (const name of READS) assert.ok(offered("member").includes(name), `member: ${name}`);
    });
    await check("with codes only in the console, the tool that takes the code is not offered", async () => {
      assert.ok(!offered("owner", true, true).includes("template_apply_confirm"));
      assert.ok(offered("owner", true, true).includes("template_apply"));
    });

    console.log("the reads");
    await check("the list: ControlClaw's for everyone, the organization's own for owners and admins only", async () => {
      const list = (await tool("templates_list")) as unknown as Array<{ id: string; organizations: boolean; name: string }>;
      assert.ok(list.some((t) => t.id === "support" && !t.organizations));
      assert.deepEqual(list.filter((t) => t.organizations).map((t) => [t.id, t.name]), [[ORG_TEMPLATE, "Sales agent"]]);
      const forMember = (await tool("templates_list", {}, "member")) as unknown as Array<{ organizations: boolean }>;
      assert.equal(forMember.some((t) => t.organizations), false);
      await assert.rejects(tool("templates_get", { template: ORG_TEMPLATE }, "member"));
    });
    await check("one template: its steps, a sentence on what it runs, its version, and none of its files", async () => {
      const one = await tool("templates_get", { template: ORG_TEMPLATE });
      assert.deepEqual([one.name, one.organizations, one.version.length, one.steps.map((s: { title: string }) => s.title)], ["Sales agent", true, 64, ["Write the instructions", "Install the CRM tool"]]);
      assert.match(one.runs, /script/);
      const text = JSON.stringify(one);
      for (const secret of ["You help the sales team", "crm install", "crm whoami"]) assert.ok(!text.includes(secret), `the answer holds "${secret}"`);
    });

    console.log("applying to a running agent, in three calls");
    let previewId = "";
    await check("template_preview asks the agent and changes nothing; agent_template_get then has the answer and the preview's id", async () => {
      const asked = await tool("template_preview", { vmId: AGENT, template: "example" });
      assert.deepEqual([asked.apply.status, asked.asksConfirmationCode], ["previewing", true]);
      const request = (await agentCall("GET")).body.request;
      assert.equal((await agentCall("POST", { kind: "preview", template: "example", requestId: request.id, report: { result: "would-change", steps: [{ id: "about", kind: "file", status: "would-change" }, { id: "thinking", kind: "openclaw.config", status: "ok" }, { id: "greeting", kind: "file", status: "ok" }], needs: [] } })).status, 200);
      const state = await tool("agent_template_get", { vmId: AGENT });
      previewId = state.apply.previewId;
      assert.deepEqual([state.apply.status, previewId, state.apply.steps.find((s: { change: string }) => s.change === "change")?.says], ["previewed", request.id, "Will be written: the agent has no such file"]);
    });
    await check("template_apply sends the code and applies nothing; no tool ever gives the code back, also from a dev firewall", async () => {
      const started = await tool("template_apply", { vmId: AGENT, previewId });
      assert.equal(started.apply.status, "awaiting_code");
      await firewallAnswers("apply.propose", { ok: true, status: "awaiting_code", data: { summary: 'Apply ControlClaw\'s template "example" to Atlas (atlas.vm.controlclaw.com): 1 of 3 steps on the agent would change', sentVia: "dev:424242", expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptsLeft: 5 } });
      const state = await tool("agent_template_get", { vmId: AGENT });
      assert.deepEqual([state.apply.status, state.apply.sentVia, state.apply.attemptsLeft], ["awaiting_code", "dev", 5]);
      assert.match(state.apply.summary, /atlas\.vm\.controlclaw\.com/);
      assert.ok(!JSON.stringify(state).includes("424242"), "the code is in a tool's answer");
      assert.equal((await db.select({ m: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, AGENT)))[0]?.m?.templateApplying, undefined);
    });
    await check("template_apply_confirm hands the code to the firewall sealed; a wrong one counts down, the right one applies", async () => {
      const sent = await tool("template_apply_confirm", { vmId: AGENT, code: "000000" });
      assert.equal(sent.apply.checking, true);
      const command = await firewallAnswers("apply.confirm", { ok: false, status: "invalid_code", data: { attemptsLeft: 4 } });
      assert.deepEqual([!!command.payloadCiphertext, JSON.stringify(command.payload).includes("000000")], [true, false]);
      assert.equal((await tool("agent_template_get", { vmId: AGENT })).apply.attemptsLeft, 4);
      await db.delete(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, "apply.confirm")));
      await tool("template_apply_confirm", { vmId: AGENT, code: "424242" });
      await firewallAnswers("apply.confirm", { ok: true, status: "applied", data: { tofu: false } });
      const state = await tool("agent_template_get", { vmId: AGENT });
      assert.deepEqual([state.apply.status, state.apply.noCodeAsked], ["applying", null]);
    });
    await check("template_cancel drops what is waiting; a member can do none of it", async () => {
      const after = await tool("template_cancel", { vmId: AGENT });
      assert.equal(after.apply, null);
      for (const [name, input] of [["template_preview", { vmId: AGENT, template: "example" }], ["template_apply", { vmId: AGENT, previewId: "prev-0000-0000" }], ["template_apply_confirm", { vmId: AGENT, code: "424242" }], ["template_cancel", { vmId: AGENT }]] as const)
        await assert.rejects(tool(name, input, "member"), name);
    });
    await check("a code for a template is tried at most 10 times a minute, counted with the other confirm tool", async () => {
      const call = (tool: string) => ({ id: cuid(), organizationId: ORG, vmId: null, source: "mcp_call", status: "failed", occurredAt: new Date(), summary: "x", detail: { principal: `user:${OWNER}`, clientId: "test", tool }, dedupeKey: `mcp:${cuid()}` });
      const over = (tool: string) => overMcpRateLimit({ organizationId: ORG, principal: `user:${OWNER}`, clientId: "test", tool });
      await db.insert(agentActivity).values([...Array.from({ length: CONFIRMS_PER_MINUTE - 4 }, () => call("template_apply_confirm")), ...Array.from({ length: 4 }, () => call("change_confirm"))]);
      assert.deepEqual([await over("template_apply_confirm"), await over("change_confirm")], [false, false]);
      await db.insert(agentActivity).values([call("template_apply_confirm")]);
      assert.deepEqual([await over("template_apply_confirm"), await over("change_confirm"), await over("agent_template_get")], [true, true, false]);
    });
    await check("codes in the console only: the read both template tools point to says where the code is typed", async () => {
      const read = catalog.find((t) => t.name === "agent_template_get")!;
      const out = withConsoleConfirm(read, { vmId: AGENT }, { template: null, apply: { status: "awaiting_code" } }) as { confirmInConsole?: string };
      assert.match(out.confirmInConsole ?? "", new RegExp(`/dashboard/agents/${AGENT}$`));
      assert.equal((withConsoleConfirm(read, { vmId: AGENT }, { template: null, apply: { status: "preview" } }) as { confirmInConsole?: string }).confirmInConsole, undefined);
    });
  } finally {
    await deleteThrowawayOrg(ORG);
    await db.delete(user).where(eq(user.id, OWNER));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}
void main();
