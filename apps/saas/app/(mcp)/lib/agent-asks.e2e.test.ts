/**
 * DB-backed test for agents and templates over the agent MCP (docs/features/mcp.md, "Agents and
 * templates"): what an agent may read, its three asks, the card's data, and approval through to the
 * function behind the console's own button. No machine is made: `create` stands in for
 * `runCreateAgent`, and the batch's worker is not started.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mcp)/lib/agent-asks.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { subscription } from "@/lib/db/schema/payments";
import { vm, vmConfig } from "@/lib/db/schema/vm";
import { agentBatch, agentBatchItem } from "@/lib/db/schema/agent-batch";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { router } from "@/lib/orpc.router";
import { POST } from "@/app/(mcp)/api/mcp/agent/route";
import { sha256Hex } from "@/lib/mcp/agent-auth";
import { agentAskDetails, applyAgentAsk, billedOnTop } from "@/lib/mcp/agent-asks.server";
import { runResolvePermissionRequest } from "@/app/(requests)/lib/permission-request.server";
import { startAgentBatch } from "@/app/(agents)/lib/agent-batch.server";
import type { runCreateAgent } from "@/app/(agents)/lib/create-agent.server";
import { deleteOrgTemplate, saveOrgTemplate } from "@/app/(templates)/lib/org-templates.server";
import type { OrgTemplateFile } from "@/app/(templates)/lib/org-templates.schema";
import { agentWritten, type AgentAskProposal } from "./agent-asks";
import { runAsMcp } from "@/lib/mcp/call-context";
import { catalog } from "@/lib/tools/catalog";
import { costLine } from "../components/AgentAskCard";
import { cancelTemplateRequest, previewTemplateForAgent } from "@/app/(templates)/lib/template-apply.server";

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
const OTHER_AGENT = cuid();
const tag = cuid().slice(0, 6);
const OWNER = `test-asks-owner-${tag}`;
const MEMBER = `test-asks-member-${tag}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const slug = (name: string) => `asks-${tag}-${name}`;

async function call(method: string, params: Record<string, unknown> = {}, agentVmId = AGENT) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const token = await signJwt({ vmId: FW, purpose: "agent-mcp", agentVmId, bodySha256: sha256Hex(body), jti: cuid() }, fwKeys.privateKey);
  const response = await POST(new Request("http://localhost:3000/api/mcp/agent", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` }, body }));
  const text = await response.text();
  return JSON.parse(/data: (\{.*\})/.exec(text)?.[1] ?? (text || "{}"));
}
const tools = async () => ((await call("tools/list")).result?.tools ?? []).map((t: { name: string }) => t.name).sort() as string[];
const tool = async (name: string, args: Record<string, unknown> = {}, agentVmId = AGENT) => {
  const r = await call("tools/call", { name, arguments: args }, agentVmId);
  // A tool that is not offered at all is refused by the protocol, with no result.
  if (r.error) return { isError: true, out: { code: "NOT_OFFERED", message: r.error.message } };
  return { isError: r.result?.isError === true, out: JSON.parse(r.result?.content?.[0]?.text ?? "null") };
};
const setMode = (mode: "off" | "read" | "read_and_request") => db.update(organization).set({ agentMcp: mode }).where(eq(organization.id, ORG));
const as = (userId: string, memberRole: "owner" | "member") => createRouterClient(router, { context: { headers: new Headers(), principal: { kind: "user", userId, organizationId: ORG, memberRole, teamIds: [], scopes: [], clientId: "test" } } });
const requestRow = async (id: string) => (await db.select().from(permissionRequest).where(eq(permissionRequest.id, id)))[0]!;
const clearRequests = () => db.delete(permissionRequest).where(eq(permissionRequest.organizationId, ORG));
const approver = () => ({ userId: OWNER, memberRole: "owner" as const });

const file = (path: string, content: string, executable = false): OrgTemplateFile => ({ path, content, executable });
const YAML = `name: sales-assistant
description: For the sales team.
steps:
  - id: soul
    title: Write the instructions
    file: { path: SOUL.md, from: files/SOUL.md, ifMissing: true }
  - id: crm
    title: Install the CRM tool
    run: { apply: scripts/crm-apply.sh, verify: scripts/crm-verify.sh }
`;
const filesOf = (soul: string): OrgTemplateFile[] => [file("template.yaml", YAML), file("files/SOUL.md", soul), file("scripts/crm-apply.sh", "#!/bin/bash\ntrue\n", true), file("scripts/crm-verify.sh", "#!/bin/bash\ntrue\n", true)];

/** What a create does to the database, without Hetzner. */
const created: Array<{ slug: string; by: string; template: string; note: string | null; snapshot: boolean; timeZone?: string }> = [];
const create: typeof runCreateAgent = async (who, input, options = {}) => {
  const id = options.vmId ?? cuid();
  created.push({ slug: input.slug, by: who.userId, template: input.template, note: input.note ?? null, snapshot: !!options.orgSnapshot, ...(input.timeZone ? { timeZone: input.timeZone } : {}) });
  await db.insert(vm).values({ id, organizationId: who.organizationId, name: input.slug, status: "initializing", role: "openclaw", ...box });
  await db.insert(vmConfig).values({ id: cuid(), vmId: id, metadata: { template: input.template, displayName: input.name, templateApply: true, ...(input.note ? { note: input.note } : {}) } });
  return { id, name: input.slug, hostname: `${input.slug}.example.test`, displayName: input.name, status: "initializing", createdAt: new Date() };
};
/** The real batch start, with nothing sent to the worker. */
const startBatch: typeof startAgentBatch = (actor, input) => startAgentBatch(actor, input, { send: async () => undefined });
const deps = { create, startBatch };

/** Approve as the RPC does it: settle, then carry out. */
async function approve(id: string, who: ReturnType<typeof approver> & { timeZone?: string } = approver()) {
  const settled = await runResolvePermissionRequest(ORG, { id }, "approved", { resolvedBy: "user", actorUserId: who.userId });
  assert.ok(settled, "the request was not pending");
  return applyAgentAsk(settled, who, deps);
}

async function main() {
  ORG = await createThrowawayOrg("asks");
  OTHER_ORG = await createThrowawayOrg("asks-other");
  await db.insert(user).values([
    { id: OWNER, name: "Asks Owner", email: `${OWNER}@example.com` },
    { id: MEMBER, name: "Asks Member", email: `${MEMBER}@example.com` },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member", createdAt: new Date() },
  ]);
  // Team includes 5 agents; two exist, so three more fit.
  await db.insert(subscription).values({ id: cuid(), referenceId: ORG, plan: "team", status: "active", maxTokens: 0, maxCompute: 0 });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-asks-${tag}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, ...box },
    // Its disk is encrypted, so the organization has its recovery key: later agents need nothing more.
    { id: AGENT, organizationId: ORG, name: slug("manager"), status: "running", role: "openclaw", privateIp: "10.0.0.3", diskState: "unlocked", software: { features: ["templates", "templates_apply", "templates_org"] } as never, ...box },
    { id: PEER, organizationId: ORG, name: slug("peer"), status: "running", role: "openclaw", privateIp: "10.0.0.4", software: { features: ["templates", "templates_apply", "templates_org"] } as never, ...box },
    { id: OTHER_AGENT, organizationId: OTHER_ORG, name: slug("theirs"), status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box },
  ]);
  await db.insert(vmConfig).values([
    { id: cuid(), vmId: AGENT, metadata: { displayName: "Manager", template: "chief-of-staff", templateApply: true } },
    { id: cuid(), vmId: PEER, metadata: { displayName: "Peer" } },
  ]);
  const saved = await saveOrgTemplate({ userId: OWNER, organizationId: ORG, memberRole: "owner" }, { name: "Sales agent", files: filesOf("You help the sales team.\n") });
  assert.ok(saved.ok, "the organization's template was not saved");
  const ORG_TEMPLATE = saved.ok ? saved.id : "";

  try {
    console.log("what an agent sees");
    await check("Off: none of it. Read: the templates and their state, no asks. Read and ask: the three asks too", async () => {
      await setMode("off");
      // The status tool, and the bug reports to ControlClaw, which every mode has (docs/features/bug-reports.md).
      assert.deepEqual(await tools(), ["controlclaw_status", "support_get_report", "support_list_reports", "support_reply", "support_report_bug"]);
      await setMode("read");
      const read = await tools();
      for (const name of ["templates_list", "template_get", "template_state"]) assert.ok(read.includes(name), name);
      for (const name of ["request_agent_create", "request_agents_create", "request_template_apply", "batch_state"]) assert.ok(!read.includes(name), name);
      // Called anyway in Read mode: refused, and nothing is put on Permission requests.
      await clearRequests();
      for (const [name, args] of [["request_agent_create", { template: "support", name: "X", reason: "r" }], ["request_agents_create", { template: "support", agents: [{ name: "X" }, { name: "Y" }], reason: "r" }], ["request_template_apply", { template: "support", reason: "r" }], ["batch_state", { batchId: "b" }]] as const)
        assert.equal((await tool(name, args)).isError, true, name);
      assert.equal((await db.select().from(permissionRequest).where(eq(permissionRequest.organizationId, ORG))).length, 0);
      await setMode("read_and_request");
      const ask = await tools();
      for (const name of ["request_agent_create", "request_agents_create", "request_template_apply", "batch_state"]) assert.ok(ask.includes(name), name);
    });
    await check("the list has ControlClaw's templates and the organization's own; one template is its steps and to-do, and nothing of its files", async () => {
      const list = (await tool("templates_list")).out as Array<{ id: string; name: string; yourOrganizations: boolean }>;
      assert.ok(list.some((t) => t.id === "support" && !t.yourOrganizations));
      assert.deepEqual(list.filter((t) => t.yourOrganizations).map((t) => [t.id, t.name]), [[ORG_TEMPLATE, "Sales agent"]]);
      const one = (await tool("template_get", { template: ORG_TEMPLATE })).out;
      assert.deepEqual(one.steps, [{ id: "soul", title: "Write the instructions", kind: "file" }, { id: "crm", title: "Install the CRM tool", kind: "run" }]);
      const text = JSON.stringify(one);
      for (const secret of ["You help the sales team", "crm-apply.sh", "#!/bin/bash"]) assert.ok(!text.includes(secret), `the answer holds "${secret}"`);
      assert.equal((await tool("template_get", { template: "org-nosuchtemplate0000" })).isError, true);
    });
    await check("an agent sees its own template state and a peer's, and nothing of another organization's agent", async () => {
      const own = (await tool("template_state")).out;
      assert.deepEqual([own.agentId, own.name, own.template?.id], [AGENT, "Manager", "chief-of-staff"]);
      const peer = (await tool("template_state", { agentId: PEER })).out;
      assert.deepEqual([peer.agentId, peer.template], [PEER, null]);
      const theirs = await tool("template_state", { agentId: OTHER_AGENT });
      assert.deepEqual([theirs.isError, theirs.out.code], [true, "NOT_FOUND"]);
    });

    console.log("asking for a new agent");
    let createId = "";
    await check("an ask is a card and nothing else: no agent, the template by reference and hash, the subdomain made from the name", async () => {
      const before = (await db.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, ORG))).length;
      const r = await tool("request_agent_create", { template: ORG_TEMPLATE, name: `Anna ${tag}`, note: "for Anna, sales", reason: "Anna joined the sales team." });
      assert.deepEqual([r.isError, r.out.status, r.out.deduped], [false, "pending", false]);
      createId = r.out.requestId;
      const row = await requestRow(createId);
      const proposal = row.proposal as unknown as AgentAskProposal & { family: "agent_create" };
      assert.deepEqual([row.kind, row.vmId, row.status, row.title], ["settings_change", AGENT, "pending", "Create an agent from the template Sales agent"]);
      assert.deepEqual([proposal.family, proposal.template.id, proposal.template.org, proposal.template.hash.length, proposal.rows], ["agent_create", ORG_TEMPLATE, true, 64, [{ name: `Anna ${tag}`, slug: `anna-${tag}`, note: "for Anna, sales" }]]);
      assert.ok(!JSON.stringify(proposal).includes("You help the sales team"), "the proposal holds the template's content");
      assert.equal((await db.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, ORG))).length, before);
      // The same ask again is the same card.
      const again = await tool("request_agent_create", { template: ORG_TEMPLATE, name: `Anna ${tag}`, note: "for Anna, sales", reason: "Again." });
      assert.deepEqual([again.out.requestId, again.out.deduped], [createId, true]);
    });
    await check("what is refused at the ask: a template that is not there, a name or subdomain the console would not take", async () => {
      assert.equal((await tool("request_agent_create", { template: "no-such-template", name: "X", reason: "r" })).out.code, "NOT_FOUND");
      assert.equal((await tool("request_agent_create", { template: "support", name: "X", subdomain: "mitm-evil", reason: "r" })).out.code, "BAD_REQUEST");
      assert.equal((await tool("request_agent_create", { template: "support", name: "X", note: "two\nlines", reason: "r" })).isError, true);
      assert.equal((await tool("request_agents_create", { template: "support", agents: [{ name: "A", subdomain: "same" }, { name: "B", subdomain: "same" }], reason: "r" })).out.code, "BAD_REQUEST");
    });
    await check("the card's data is the console's own: the template's steps and what it runs, each row as the console checks it, and the plan", async () => {
      const d = await agentAskDetails(ORG, "owner", createId);
      assert.deepEqual([d.family, d.template?.name, d.template?.org, d.template?.changed, d.template?.steps.map((s) => s.title)], ["agent_create", "Sales agent", true, false, ["Write the instructions", "Install the CRM tool"]]);
      assert.deepEqual(d.template?.runs?.scripts.map((s) => [s.apply, s.verify]), [["scripts/crm-apply.sh", "scripts/crm-verify.sh"]]);
      assert.deepEqual([d.rows.map((r) => [r.slug, r.problem]), d.plan?.adds, d.plan?.remaining, d.plan?.blocked], [[[`anna-${tag}`, null]], 1, 3, null]);
      // A member sees the card, not what the template runs or which subdomains are taken.
      const m = await agentAskDetails(ORG, "member", createId);
      assert.deepEqual([m.template?.name, m.template?.runs, m.plan], ["Sales agent", null, null]);
      await assert.rejects(agentAskDetails(OTHER_ORG, "owner", createId));
    });
    await check("a member cannot approve, and denying creates nothing and holds the same ask off for a day", async () => {
      await assert.rejects(as(MEMBER, "member").requests.resolvePermissionRequest({ id: createId, decision: "approved" }));
      assert.equal((await requestRow(createId)).status, "pending");
      await as(OWNER, "owner").requests.resolvePermissionRequest({ id: createId, decision: "denied" });
      assert.deepEqual([(await requestRow(createId)).status, created.length], ["denied", 0]);
      const again = await tool("request_agent_create", { template: ORG_TEMPLATE, name: `Anna ${tag}`, note: "for Anna, sales", reason: "Please." });
      assert.deepEqual([again.isError, again.out.code], [true, "CONFLICT"]);
    });
    await check("approving creates the agent with the console's own function, as the approver, and the agent that asked is told its id", async () => {
      await clearRequests();
      const r = await tool("request_agent_create", { template: ORG_TEMPLATE, name: `Ben ${tag}`, note: "for Ben", reason: "Ben joined." });
      const done = await approve(r.out.requestId);
      assert.deepEqual([done.status, done.applyError], ["applied", null]);
      assert.deepEqual(created.at(-1), { slug: `ben-${tag}`, by: OWNER, template: ORG_TEMPLATE, note: "for Ben", snapshot: true });
      const status = (await tool("request_status", { requestId: r.out.requestId })).out;
      const [made] = await db.select({ id: vm.id }).from(vm).where(and(eq(vm.organizationId, ORG), eq(vm.name, `ben-${tag}`)));
      assert.deepEqual([status.status, status.started?.agentId], ["applied", made?.id]);
      const types = (await db.select({ type: event.type }).from(event).where(eq(event.organizationId, ORG))).map((e) => e.type);
      assert.ok(types.includes("settings_change.applied"));
    });
    await check("the template changed or was deleted since the ask: approving creates nothing and says so", async () => {
      await clearRequests();
      const before = created.length;
      const r = await tool("request_agent_create", { template: ORG_TEMPLATE, name: `Cleo ${tag}`, reason: "Cleo joined." });
      // The template is not the one the agent asked about any more (for a system template: a release
      // in between). Here: the ask is made to name older files.
      const row = await requestRow(r.out.requestId);
      const proposal = row.proposal as unknown as AgentAskProposal;
      await db.update(permissionRequest).set({ proposal: { ...proposal, template: { ...proposal.template, hash: "cd".repeat(32) } } as never }).where(eq(permissionRequest.id, row.id));
      assert.equal((await agentAskDetails(ORG, "owner", r.out.requestId)).template?.changed, true);
      const done = await approve(r.out.requestId);
      assert.deepEqual([done.status, /changed or deleted since the agent asked/.test(done.applyError ?? ""), created.length], ["failed", true, before]);
      assert.equal((await tool("request_status", { requestId: r.out.requestId })).out.status, "failed");
    });
    await check("over the plan's limit: the console's own refusal, in its words, and nothing created", async () => {
      await clearRequests();
      await db.update(subscription).set({ plan: "starter" }).where(eq(subscription.referenceId, ORG));
      const real = await tool("request_agent_create", { template: "support", name: `Dan ${tag}`, reason: "Dan joined." });
      const settled = await runResolvePermissionRequest(ORG, { id: real.out.requestId }, "approved", { resolvedBy: "user", actorUserId: OWNER });
      // The real create function: its plan gate answers before any machine is asked for.
      const done = await applyAgentAsk(settled!, approver());
      assert.deepEqual([done.status, /plan includes/.test(done.applyError ?? "")], ["failed", true]);
      await db.update(subscription).set({ plan: "team" }).where(eq(subscription.referenceId, ORG));
    });

    console.log("asking for several");
    await check("one card for the list; approving starts one batch as the approver, and only the agent that asked can follow it", async () => {
      await clearRequests();
      const r = await tool("request_agents_create", { template: "support", agents: [{ name: `Eve ${tag}`, note: "for Eve" }, { name: `Fay ${tag}`, subdomain: slug("fay") }], reason: "Two people joined support." });
      assert.equal(r.isError, false);
      const d = await agentAskDetails(ORG, "owner", r.out.requestId);
      assert.deepEqual([d.family, d.rows.length, d.plan?.adds, d.template?.org], ["agent_batch", 2, 2, false]);
      const done = await approve(r.out.requestId);
      assert.equal(done.status, "applied", done.applyError ?? "");
      const batchId = (done.proposal as { result?: { batchId?: string } }).result?.batchId ?? "";
      const [batch] = await db.select().from(agentBatch).where(eq(agentBatch.id, batchId));
      const items = await db.select().from(agentBatchItem).where(eq(agentBatchItem.batchId, batchId));
      assert.deepEqual([batch?.organizationId, batch?.createdByUserId, batch?.template, items.map((i) => i.slug).sort()], [ORG, OWNER, "support", [slug("fay"), `eve-${tag}`].sort()]);
      const state = (await tool("batch_state", { batchId })).out;
      assert.deepEqual([state.batchId, state.agents.length], [batchId, 2]);
      // A peer did not ask for it: the batch is not there for it.
      assert.equal((await tool("batch_state", { batchId }, PEER)).out.code, "NOT_FOUND");

      // While that batch runs, another ask for several stays waiting instead of failing.
      const second = await tool("request_agents_create", { template: "support", agents: [{ name: `Gil ${tag}` }, { name: `Hal ${tag}` }], reason: "Two more." });
      await assert.rejects(as(OWNER, "owner").requests.resolvePermissionRequest({ id: second.out.requestId, decision: "approved" }), /still being created/);
      assert.equal((await requestRow(second.out.requestId)).status, "pending");
      await db.update(agentBatch).set({ status: "done", finishedAt: new Date() }).where(eq(agentBatch.id, batchId));
    });

    console.log("asking for a template to be applied");
    await check("to itself or to a peer, never to another organization's agent; one waiting ask for a target", async () => {
      await clearRequests();
      const theirs = await tool("request_template_apply", { template: "support", agentId: OTHER_AGENT, reason: "r" });
      assert.deepEqual([theirs.isError, theirs.out.code], [true, "NOT_FOUND"]);
      assert.equal((await tool("request_template_apply", { template: "blank", reason: "r" })).out.code, "BAD_REQUEST");
      const peer = await tool("request_template_apply", { template: "support", agentId: PEER, reason: "Peer should answer customers." });
      assert.equal(peer.isError, false);
      const row = await requestRow(peer.out.requestId);
      assert.deepEqual([row.title, (row.proposal as unknown as { target: { id: string; self: boolean } }).target], ["Apply the template Support agent to Peer", { id: PEER, name: "Peer", self: false }]);
      // Another template for the same target, and the same template from another agent: refused while that one waits.
      assert.equal((await tool("request_template_apply", { template: "chief-of-staff", agentId: PEER, reason: "r" })).out.code, "CONFLICT");
      assert.equal((await tool("request_template_apply", { template: "support", reason: "r" }, PEER)).out.code, "CONFLICT");
      // The very same ask gets its waiting request back. Once the template's files are other ones,
      // the same ask is a second card for that target, and is refused like any other.
      assert.equal((await tool("request_template_apply", { template: "support", agentId: PEER, reason: "Peer should answer customers." })).out.requestId, peer.out.requestId);
      const asked = row.proposal as unknown as { template: { hash: string } };
      await db.update(permissionRequest).set({ proposal: { ...asked, template: { ...asked.template, hash: "0".repeat(64) } } as never }).where(eq(permissionRequest.id, row.id));
      assert.equal((await tool("request_template_apply", { template: "support", agentId: PEER, reason: "Peer should answer customers." })).out.code, "CONFLICT");
      await db.update(permissionRequest).set({ proposal: asked as never }).where(eq(permissionRequest.id, row.id));
      const self = await tool("request_template_apply", { template: "support", reason: "I should answer customers." });
      assert.equal((await requestRow(self.out.requestId)).title, "Apply the template Support agent to Manager (itself)");
    });
    await check("approving asks the target for a preview and changes nothing: applying stays the person's step, with its code", async () => {
      const [waiting] = await db.select().from(permissionRequest).where(and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.status, "pending"), eq(permissionRequest.vmId, AGENT)));
      const peerAsk = (await db.select().from(permissionRequest).where(and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.status, "pending")))).find((r) => (r.proposal as { target?: { id: string } }).target?.id === PEER)!;
      const d = await agentAskDetails(ORG, "owner", peerAsk.id);
      assert.deepEqual([d.family, d.target?.name, d.target?.exists, d.target?.current, d.target?.blocked], ["template_apply", "Peer", true, null, null]);
      const done = await approve(peerAsk.id);
      assert.equal(done.status, "applied");
      const [config] = await db.select({ metadata: vmConfig.metadata }).from(vmConfig).where(eq(vmConfig.vmId, PEER));
      assert.deepEqual([config?.metadata?.templateRequest?.kind, config?.metadata?.templateRequest?.template, config?.metadata?.templateRequest?.byUserId, config?.metadata?.templateApplying, config?.metadata?.templateApply], ["preview", "support", OWNER, undefined, undefined]);
      const status = (await tool("request_status", { requestId: peerAsk.id })).out;
      assert.match(status.started?.next ?? "", /looking at what the template would change/);
      assert.ok(waiting);
    });

    await check("the approver's time zone goes with what approving creates, as the console's own dialog sends it", async () => {
      await clearRequests();
      const asked = await tool("request_agent_create", { template: "support", name: `Zone ${tag}`, reason: "r" });
      const done = await approve(asked.out.requestId, { ...approver(), timeZone: "Europe/Lisbon" });
      assert.deepEqual([done.status, created.at(-1)?.timeZone], ["applied", "Europe/Lisbon"]);
    });

    await check("a time zone the agent asked for wins over the approver's, as agents_create takes one", async () => {
      await clearRequests();
      const asked = await tool("request_agent_create", { template: "support", name: `Tokyo ${tag}`, timeZone: "Asia/Tokyo", reason: "r" });
      assert.equal((await requestRow(asked.out.requestId)).proposal?.timeZone, "Asia/Tokyo");
      const done = await approve(asked.out.requestId, { ...approver(), timeZone: "Europe/Lisbon" });
      assert.deepEqual([done.status, created.at(-1)?.timeZone], ["applied", "Asia/Tokyo"]);
      // The plan's room is counted by later checks: this agent is not kept.
      const made = (done.proposal as { result?: { agentId?: string } } | null)?.result?.agentId;
      if (made) {
        await db.delete(vmConfig).where(eq(vmConfig.vmId, made));
        await db.delete(vm).where(eq(vm.id, made));
      }
      assert.equal((await tool("request_agent_create", { template: "support", name: "X", timeZone: "not a zone!", reason: "r" })).isError, true);
    });

    await check("a connected app cannot approve an agent's ask: a person does, in the console. It can deny one", async () => {
      await clearRequests();
      const asked = await tool("request_agent_create", { template: "support", name: `App ${tag}`, reason: "r" });
      const before = created.length;
      const viaApp = <T>(fn: () => Promise<T>) => runAsMcp({ client: "Some app", principal: `user:${OWNER}` }, fn);
      await assert.rejects(viaApp(() => as(OWNER, "owner").requests.resolvePermissionRequest({ id: asked.out.requestId, decision: "approved" })), /a person approves it: on Permission requests in the ControlClaw console/);
      // Still waiting, and nothing was created.
      assert.deepEqual([(await requestRow(asked.out.requestId)).status, created.length], ["pending", before]);
      const denied = await viaApp(() => as(OWNER, "owner").requests.resolvePermissionRequest({ id: asked.out.requestId, decision: "denied" }));
      assert.deepEqual([denied.status, created.length], ["denied", before]);
      // The tool's own description says so.
      assert.match(catalog.find((t) => t.name === "requests_resolve")!.description, /can be denied here but not approved/);
    });
    await check("what an agent writes has nothing hidden in it, and its name for a new agent is not in the card's title", async () => {
      await clearRequests();
      const asked = await tool("request_agent_create", { template: "support", name: `Anna\u202E\u200B ${tag}`, note: "for\u2066 Anna\uFEFF, ventas é ครับ", reason: "Ap\u200Bprove\u202E this" });
      const row = await requestRow(asked.out.requestId);
      const p = row.proposal as unknown as { rows: Array<{ name: string; note?: string }> };
      assert.deepEqual([p.rows[0]!.name, p.rows[0]!.note], [`Anna ${tag}`, "for Anna, ventas é ครับ"]);
      assert.ok(JSON.stringify(row.detail).includes("Approve this"));
      assert.equal(row.title, "Create an agent from the template Support agent");
      assert.equal(agentWritten("e\u0301cole นมัสเต مَرْحَبًا"), "e\u0301cole นมัสเต مَرْحَبًا");
      // The joiners and the variation selectors are part of the writing: Persian, Hindi, emoji.
      for (const kept of ["می\u200Cخواهم", "क्\u200Dष", "👩\u200D💻", "❤\uFE0F", "✌\uFE0E"]) assert.equal(agentWritten(kept), kept, kept);
      assert.equal(agentWritten("a\u202Ab\u202Ec\u2066d\u2069e\u200Bf\uFEFFg"), "abcdefg");
    });
    await check("the card says what the new agents add to the bill, and what a new preview would replace on the target", async () => {
      await clearRequests();
      // Agents beyond the ones the plan's price includes are billed one by one.
      assert.deepEqual([billedOnTop(5, 2, 2), billedOnTop(5, 4, 3), billedOnTop(5, 7, 2), billedOnTop(1, 0, 1)], [0, 2, 2, 0]);
      const asked = await tool("request_agent_create", { template: "support", name: `Cost ${tag}`, reason: "r" });
      const prices = async () => [{ name: "Team" as const, monthlyBase: 99, monthlyPerAgent: 20, annualBase: 83, annualPerAgent: 17, currency: "USD" }];
      const d = await agentAskDetails(ORG, "owner", asked.out.requestId, { prices });
      // This organization is on Team with fewer than five agents: within what the price includes.
      assert.deepEqual(d.plan?.cost, { extra: 0, perAgent: null, currency: "USD" });
      assert.equal(costLine(d.plan!.cost!, 1, "Team"), "No extra charge: it is within the agents your Team plan's price includes.");
      assert.equal(costLine({ extra: 2, perAgent: 10, currency: "USD" }, 3, "Team"), "2 of them are billed on top of your Team plan: $20 more a month ($10 each), plus each one's server at the provider's price × 1.3.");
      assert.equal(costLine({ extra: 1, perAgent: null, currency: "USD" }, 1, "Team"), "It is billed on top of your Team plan. The price for each is on the Billing page.");

      // Whatever an earlier check left waiting on the peer is dropped first.
      await cancelTemplateRequest({ userId: OWNER, organizationId: ORG, memberRole: "owner" }, PEER).catch(() => undefined);
      const apply = await tool("request_template_apply", { template: "support", agentId: PEER, reason: "r" });
      assert.equal((await agentAskDetails(ORG, "owner", apply.out.requestId)).target?.waiting, null);
      await previewTemplateForAgent({ userId: OWNER, organizationId: ORG, memberRole: "owner" }, PEER, "chief-of-staff");
      assert.equal((await agentAskDetails(ORG, "owner", apply.out.requestId)).target?.waiting, "preview");
      await cancelTemplateRequest({ userId: OWNER, organizationId: ORG, memberRole: "owner" }, PEER);
    });

    console.log("limits");
    await check("the caps on waiting requests cover these asks, counted with rule asks", async () => {
      await clearRequests();
      const outs = [];
      for (let i = 0; i < 6; i++) outs.push(await tool("request_agent_create", { template: "support", name: `Cap ${i} ${tag}`, reason: "r" }));
      assert.deepEqual(outs.map((o) => o.isError), [false, false, false, false, false, true]);
      assert.equal(outs[5]!.out.code, "TOO_MANY_REQUESTS");
    });
    await check("a deleted template: the card says so and approving does nothing", async () => {
      await clearRequests();
      const r = await tool("request_agent_create", { template: ORG_TEMPLATE, name: `Ida ${tag}`, reason: "r" });
      await deleteOrgTemplate({ userId: OWNER, organizationId: ORG, memberRole: "owner" }, ORG_TEMPLATE);
      assert.equal((await agentAskDetails(ORG, "owner", r.out.requestId)).template, null);
      const before = created.length;
      const done = await approve(r.out.requestId);
      assert.deepEqual([done.status, created.length], ["failed", before]);
    });
  } finally {
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    await db.delete(user).where(eq(user.id, OWNER));
    await db.delete(user).where(eq(user.id, MEMBER));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}
void main();
