/**
 * DB-backed test for the console tools an agent reaches over its own MCP (docs/plans/mcp-parity.md,
 * "Agent MCP"): which tools it gets, a direct change on itself and when it becomes a request
 * instead, a request for another agent, and approving it as the person. The firewall is a key pair
 * made here; nothing leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mcp)/lib/agent-catalog.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq, like } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { egressRule } from "@/lib/db/schema/mitm";
import { connectorConnection } from "@/lib/db/schema/connectors";
import { agentmailInbox } from "@/lib/db/schema/agentmail";
import { googleAccount, googleAssignment } from "@/lib/db/schema/google";
import { agentMeetings } from "@/lib/db/schema/meetings";
import { DEFAULT_MEETING_POLICY } from "@controlclaw/meetings";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { agentActivity } from "@/lib/db/schema/activity";
import { event } from "@/lib/db/schema/events";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { router } from "@/lib/orpc.router";
import { POST } from "@/app/(mcp)/api/mcp/agent/route";
import { sha256Hex } from "@/lib/mcp/agent-auth";
import { applyCatalogAsk } from "@/lib/mcp/agent-catalog.server";
import { runAsMcp } from "@/lib/mcp/call-context";
import { runResolvePermissionRequest } from "@/app/(requests)/lib/permission-request.server";
import type { CatalogAskProposal } from "./catalog-asks";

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
const OWNER = `test-acat-owner-${cuid().slice(0, 8)}`;
const MEMBER = `test-acat-member-${cuid().slice(0, 8)}`;
let ORG = "";
let OTHER_ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;

async function call(method: string, params: Record<string, unknown> = {}) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const token = await signJwt({ vmId: FW, purpose: "agent-mcp", agentVmId: AGENT, bodySha256: sha256Hex(body), jti: cuid() }, fwKeys.privateKey);
  const response = await POST(
    new Request("http://localhost:3000/api/mcp/agent", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${token}` },
      body,
    }),
  );
  const text = await response.text();
  const data = /data: (\{.*\})/.exec(text)?.[1] ?? text;
  return JSON.parse(data || "{}");
}
const tools = async () => ((await call("tools/list")).result?.tools ?? []).map((t: { name: string }) => t.name).sort() as string[];
const tool = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await call("tools/call", { name, arguments: args });
  return { isError: r.result?.isError === true, out: JSON.parse(r.result?.content?.[0]?.text ?? "null") };
};
const setMode = (mode: "off" | "read" | "read_and_request") => db.update(organization).set({ agentMcp: mode }).where(eq(organization.id, ORG));
/** What the console's switch writes when a person sets it: the direct changes run as them. */
const grant = (mode: "read" | "read_and_request", by = OWNER, directChanges = mode === "read_and_request") =>
  db.insert(event).values({ id: cuid(), type: "agent_mcp.mode", organizationId: ORG, actorUserId: by, payload: { mode, ...(directChanges ? { directChanges: true } : {}) } });
const requestRow = async (id: string) => (await db.select().from(permissionRequest).where(eq(permissionRequest.id, id)))[0]!;
const clearRequests = () => db.delete(permissionRequest).where(eq(permissionRequest.organizationId, ORG));
const owner = () =>
  createRouterClient(router, {
    context: { headers: new Headers(), principal: { kind: "user", userId: OWNER, organizationId: ORG, memberRole: "owner", teamIds: [], scopes: [], clientId: "test" } },
  });

async function main() {
  ORG = await createThrowawayOrg("acat");
  OTHER_ORG = await createThrowawayOrg("acat-other");
  await db.insert(user).values({ id: OWNER, name: "Agent catalog owner", email: `${OWNER}@example.com` });
  await db.insert(user).values({ id: MEMBER, name: "Agent catalog member", email: `${MEMBER}@example.com` });
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member", createdAt: new Date() },
  ]);
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-acat-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: fwKeys.publicKey, lastSeenAt: new Date(), access: { controlplaneMcp: true } as never, ...box },
    { id: AGENT, organizationId: ORG, name: `acat-bot-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
    { id: PEER, organizationId: ORG, name: `acat-peer-${PEER.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.4", ...box },
    { id: OTHER_AGENT, organizationId: OTHER_ORG, name: `acat-other-${OTHER_AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.5", ...box },
  ]);

  const CONN = cuid();
  await db.insert(connectorConnection).values({ id: CONN, organizationId: ORG, service: "hubspot", authType: "api_key", label: "Sales CRM", accountLabel: "sales@acme.test" } as never);

  const INBOX = `acat-${AGENT.slice(0, 6)}@agentmail.to`;
  await db.insert(agentmailInbox).values({ id: cuid(), organizationId: ORG, address: INBOX, vmId: AGENT, status: "active" });

  try {
    console.log("which tools an agent gets");
    await check("read and ask: direct tools on itself and request tools; read: none of them", async () => {
      await setMode("read_and_request");
      const names = await tools();
      for (const name of ["agents_stop", "agents_restart", "agents_pause", "kill_switch_engage", "backups_create", "email_remove_sender", "email_remove_recipient", "request_email_add_sender", "request_email_add_recipient", "request_integrations_assign", "request_drive_assign", "request_agents_stop", "request_agents_start", "request_agents_resume", "request_agents_resize", "request_kill_switch_engage", "request_backups_create"])
        assert.ok(names.includes(name), name);
      // Never: resolving a request, releasing a stop, deleting an agent, changing members.
      for (const name of ["requests_resolve", "request_requests_resolve", "kill_switch_release", "request_kill_switch_release", "agents_delete", "request_agents_delete", "members_update_role", "agents_start", "integrations_assign", "drive_assign"])
        assert.ok(!names.includes(name), name);
      await setMode("read");
      assert.ok(!(await tools()).some((n) => n === "agents_stop" || n.startsWith("request_agents")));
      await setMode("read_and_request");
    });
    await check("PR 3: the box's requests, and its own status", async () => {
      const names = await tools();
      for (const name of ["request_agents_hard_reboot", "request_agent_storage_grow", "request_agent_update_start", "my_status"]) assert.ok(names.includes(name), name);
      for (const name of ["agents_hard_reboot", "agent_update_start", "doctor_start", "request_doctor_start", "auto_update_disable", "request_update_all_start"]) assert.ok(!names.includes(name), name);
      const status = (await tool("my_status")).out;
      assert.equal(status.agentId, AGENT);
      assert.ok("today" in status && "latestSample" in status && Array.isArray(status.lastActions), JSON.stringify(status));
    });
    await check("PR 4: its tailnet, its Mac devices and a webhook to itself", async () => {
      const names = await tools();
      for (const name of ["request_tailscale_leave", "request_mac_device_reject", "request_mac_device_remove", "request_mac_device_approve", "request_webhooks_register"]) assert.ok(names.includes(name), name);
      // Every change there needs the firewall's code: never direct.
      for (const name of ["tailscale_leave", "mac_device_reject", "mac_device_remove"]) assert.ok(!names.includes(name), name);
      for (const name of ["firewall_update_start", "firewall_hard_reboot", "exit_credit_buy", "inbound_channels_set", "webhooks_revoke", "request_webhooks_revoke"]) assert.ok(!names.includes(name), name);
      await clearRequests();
      const r = await tool("request_webhooks_register", { name: "GitHub pushes", targetPort: 8790, targetPath: "/hooks/github", checks: [{ kind: "oidc", issuer: "https://accounts.google.com", audience: "https://example.com/hooks" }], reason: "Tell me about pushes." });
      // An HMAC check's secret would be lost through a tool: refused, and set up in the console.
      assert.equal((await tool("request_webhooks_register", { name: "x", targetPort: 8790, checks: [{ kind: "hmac" }], reason: "x" })).isError, true);
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      const p = (await requestRow(r.out.requestId)).proposal as unknown as CatalogAskProposal;
      assert.deepEqual([p.tool, p.input.targetVmId, p.codeArea], ["webhooks_register", AGENT, "webhooks"]);
      // The card says who signs the deliveries and where they go, in words.
      assert.deepEqual(p.details?.slice(0, 3), [["Name", "GitHub pushes"], ["Checked by", "an identity token from https://accounts.google.com, for https://example.com/hooks"], ["Delivered to", "port 8790, path /hooks/github on the agent"]]);
      await clearRequests();
    });
    await check("PR 5: the brain and its own meetings are requests; Team chat and the phone are not the agent's", async () => {
      const names = await tools();
      for (const name of ["request_brain_connect", "request_brain_disconnect", "request_meetings_save"]) assert.ok(names.includes(name), name);
      for (const name of ["brain_connect", "brain_disconnect", "meetings_save", "brain_delete", "request_brain_delete", "team_chat_enable", "request_team_chat_enable", "phone_change", "request_phone_change"]) assert.ok(!names.includes(name), name);
      await clearRequests();
      const r = await tool("request_meetings_save", { instructions: { text: "Take notes; say nothing unless asked.", version: "v1" }, reason: "My owner asked me to be quieter." });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      const p = (await requestRow(r.out.requestId)).proposal as unknown as CatalogAskProposal;
      assert.deepEqual([p.tool, p.input.vmId, p.codeArea], ["meetings_save", AGENT, "meetings"]);
      assert.match(p.title, /^New meeting instructions for /);
      // Instructions alone: the settings that stand are recorded with them, and shown, so approving sends nothing unseen.
      assert.deepEqual(p.input.policy, DEFAULT_MEETING_POLICY);
      assert.ok(p.details?.some(([k]) => k.startsWith("Meetings: enabled")), JSON.stringify(p.details));
      assert.deepEqual(p.details?.at(-1), ["Meeting instructions (written by the agent)", "Take notes; say nothing unless asked."]);

      // A member sees that the agent asked, not the instructions or the input; an owner sees them.
      const asMember = createRouterClient(router, { context: { headers: new Headers(), principal: { kind: "user", userId: MEMBER, organizationId: ORG, memberRole: "member", teamIds: [], scopes: [], clientId: "test" } } });
      const forMember = (await asMember.requests.listPermissionRequests({ status: "pending" })).find((x) => x.id === r.out.requestId)!;
      const mp = forMember.proposal as unknown as CatalogAskProposal;
      assert.ok(!mp.details && JSON.stringify(mp.input) === "{}", JSON.stringify(mp));
      assert.ok(!JSON.stringify(await asMember.requests.pendingSummary()).includes("say nothing unless asked"));
      const forOwner = (await owner().requests.listPermissionRequests({ status: "pending" })).find((x) => x.id === r.out.requestId)!;
      assert.ok(JSON.stringify(forOwner.proposal).includes("say nothing unless asked"));

      // Approving says a code is waiting: the meetings save answers as a change, the agent's id its changeId.
      const [row] = await db.select().from(permissionRequest).where(eq(permissionRequest.id, r.out.requestId));
      const settled = await runResolvePermissionRequest(ORG, { id: row!.id }, "approved", { resolvedBy: "user", actorUserId: OWNER });
      const done = await applyCatalogAsk(settled!, { userId: OWNER, memberRole: "owner", client: { meetings: { get: async () => ({ desired: DEFAULT_MEETING_POLICY }), change: async () => ({ state: "queued" }) } } as never });
      assert.deepEqual((done.proposal as unknown as CatalogAskProposal).result, { changeId: AGENT, status: "queued" });

      // A settings change of the owner's waiting for its code: no instructions-only ask on top of it.
      await db.insert(agentMeetings).values({ vmId: AGENT, organizationId: ORG, desired: { ...DEFAULT_MEETING_POLICY, enabled: true }, applied: DEFAULT_MEETING_POLICY, state: "awaiting_code" } as never);
      assert.equal((await tool("request_meetings_save", { instructions: { text: "x", version: "v1" }, reason: "x" })).out.code, "CONFLICT");
      await db.delete(agentMeetings).where(eq(agentMeetings.vmId, AGENT));
      await clearRequests();
    });
    await check("PR 6: switching one of its skills off is direct, on is a request; running its template again is a request", async () => {
      const names = await tools();
      for (const name of ["skill_agent_set_enabled", "request_template_rerun"]) assert.ok(names.includes(name), name);
      for (const name of ["skill_save", "notes_save", "templates_org_save", "template_settings_grant", "codes_in_console_on", "profile_update"]) assert.ok(!names.includes(name), name);
      await clearRequests();
      const on = await tool("skill_agent_set_enabled", { name: "weather", enabled: true, reason: "I need it back." });
      assert.equal(on.out.done, false, JSON.stringify(on.out));
      assert.match(on.out.next ?? "", /more than you have now/);
      await clearRequests();
    });
    await check("a direct tool never takes a target and the kill switch's typed word is filled in", async () => {
      const list = (await call("tools/list")).result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
      const engage = list.find((t) => t.name === "kill_switch_engage")!;
      assert.ok(!("vmId" in (engage.inputSchema.properties ?? {})) && !("confirm" in (engage.inputSchema.properties ?? {})), JSON.stringify(engage.inputSchema));
      const resize = list.find((t) => t.name === "request_agents_resize")!;
      assert.ok("agentId" in (resize.inputSchema.properties ?? {}) && "size" in (resize.inputSchema.properties ?? {}) && !("vmId" in (resize.inputSchema.properties ?? {})) && !("confirm" in (resize.inputSchema.properties ?? {})));
    });

    console.log("direct changes");
    await check("nobody granted direct changes (no switch event): a direct tool files a request instead", async () => {
      await clearRequests();
      const r = await tool("backups_create", { reason: "Before I change my config." });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      assert.equal(r.out.done, false);
      const row = await requestRow(r.out.requestId);
      const p = row.proposal as unknown as CatalogAskProposal;
      assert.deepEqual([row.kind, p.family, p.tool, p.input.vmId, p.target.self], ["settings_change", "catalog", "backups_create", AGENT, true]);
      assert.match(row.title, /^Back up acat-bot-.* \(itself\) now$/);
    });
    await check("a switch saved before direct changes existed is consent to requests only", async () => {
      await grant("read_and_request", OWNER, false);
      const r = await tool("request_egress_rule_create", { host: "old-grant.example", effect: "block", reason: "x" });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
    });
    await check("with the switch set by a person, a narrowing internet rule is made at once, as the agent", async () => {
      await grant("read_and_request");
      const r = await tool("request_egress_rule_create", { host: "tracker.example", effect: "block", reason: "Stop me reaching it." });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      assert.equal(r.out.done, true, JSON.stringify(r.out));
      const [rule] = await db.select().from(egressRule).where(and(eq(egressRule.vmId, AGENT), eq(egressRule.matchDomain, "tracker.example")));
      assert.equal(rule?.effect, "block");
      const [created] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "egress.rule_created")));
      assert.equal((created.payload as { via?: string }).via, "mcp");
      assert.match(String((created.payload as { viaClient?: string }).viaClient), /^acat-bot-/);
    });
    await check("a widening one is still a request, even with the grant", async () => {
      const r = await tool("request_egress_rule_create", { host: "upload.example", effect: "allow", reason: "Upload a file." });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      assert.equal((await db.select().from(egressRule).where(eq(egressRule.matchDomain, "upload.example"))).length, 0);
    });
    await check("giving itself an app is a request, with the page where the code is typed", async () => {
      await clearRequests();
      const r = await tool("request_integrations_assign", { connectionId: CONN, on: true, reason: "I need the CRM." });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      const p = (await requestRow(r.out.requestId)).proposal as unknown as CatalogAskProposal;
      assert.deepEqual([p.tool, p.codeArea, p.input.vmId, p.input.on], ["integrations_assign", "integrations", AGENT, true]);
      // The card names the app and its account, not the id.
      assert.deepEqual(p.details, [["App", "Sales CRM (hubspot)"], ["Account", "sales@acme.test"], ["Change", "Give it to the agent"]]);
      assert.equal((await tool("request_integrations_assign", { connectionId: "no-such", on: true, reason: "x" })).out.code, "NOT_FOUND");
    });
    await check("a direct tool on itself is not also asked for on itself", async () => {
      assert.match((await tool("request_agents_stop", { agentId: AGENT, reason: "x" })).out.message ?? "", /use agents_stop/);
    });
    await check("the person who granted it lost the role: direct changes become requests again", async () => {
      await db.update(member).set({ role: "member" }).where(and(eq(member.organizationId, ORG), eq(member.userId, OWNER)));
      const r = await tool("request_egress_rule_create", { host: "tracker2.example", effect: "block", reason: "x" });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      await db.update(member).set({ role: "owner" }).where(and(eq(member.organizationId, ORG), eq(member.userId, OWNER)));
    });
    await check("the switch was lowered to read after: no direct change, and no tools to ask with", async () => {
      await grant("read");
      await setMode("read_and_request");
      const r = await tool("request_egress_rule_create", { host: "tracker3.example", effect: "block", reason: "x" });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      await grant("read_and_request");
    });

    console.log("email rules of its own mailbox");
    await check("a new sender is a request for its own mailbox, never every mailbox; the card names the mailbox and the address", async () => {
      await clearRequests();
      const r = await tool("request_email_add_sender", { value: "boss@example.com", reason: "My manager writes to me." });
      assert.equal(r.out.status, "pending", JSON.stringify(r.out));
      const p = (await requestRow(r.out.requestId)).proposal as unknown as CatalogAskProposal;
      assert.deepEqual([p.tool, p.input.entry, p.codeArea], ["email_add_sender", { value: "boss@example.com", mailbox: `agentmail:${INBOX}` }, "email"]);
      assert.deepEqual(p.details, [["Mailbox", `agentmail:${INBOX}`], ["Address", "boss@example.com"], ["Change", "May email this agent"]]);
      assert.equal((await tool("request_email_add_sender", { value: "x@example.com", mailbox: "agentmail:someone-else@agentmail.to", reason: "x" })).out.code, "BAD_REQUEST");
      const list = (await call("tools/list")).result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;
      const props = list.find((t) => t.name === "request_email_add_sender")!.inputSchema.properties ?? {};
      assert.ok("value" in props && "mailbox" in props && !("entry" in props) && !("agentId" in props), JSON.stringify(props));
    });
    await check("removing a sender from its own mailbox is made at once, as a narrowing change", async () => {
      const before = (await db.select({ id: firewallCommand.id }).from(firewallCommand).where(eq(firewallCommand.organizationId, ORG))).length;
      const r = await tool("email_remove_sender", { value: "spam@example.com" });
      assert.equal(r.out.done, true, JSON.stringify(r.out));
      const after = await db.select({ action: firewallCommand.action, payload: firewallCommand.payload }).from(firewallCommand).where(eq(firewallCommand.organizationId, ORG));
      assert.equal(after.length, before + 1);
      const sent = after.find((c) => c.action === "email.propose");
      assert.deepEqual((sent?.payload as { change?: unknown } | undefined)?.change, { action: "remove_sender", entry: { value: "spam@example.com", mailbox: `agentmail:${INBOX}` } });
    });

    await check("a Gmail other agents share is not its own: a removal there is a request, and its own inbox is still direct", async () => {
      const ACC = cuid();
      await db.insert(googleAccount).values({ id: ACC, organizationId: ORG, accountLabel: "team@acme.test", services: ["gmail"] } as never);
      await db.insert(googleAssignment).values([
        { id: cuid(), organizationId: ORG, accountId: ACC, vmId: AGENT },
        { id: cuid(), organizationId: ORG, accountId: ACC, vmId: PEER },
      ] as never);
      const shared = await tool("email_remove_sender", { value: "spam@example.com", mailbox: "gmail:team@acme.test" });
      assert.equal(shared.out.done, false, JSON.stringify(shared.out));
      assert.match(shared.out.next ?? "", /Other agents share this mailbox/);
      const own = await tool("email_remove_sender", { value: "spam2@example.com", mailbox: `agentmail:${INBOX}` });
      assert.equal(own.out.done, true, JSON.stringify(own.out));
      await db.delete(googleAssignment).where(eq(googleAssignment.accountId, ACC));
      await db.delete(googleAccount).where(eq(googleAccount.id, ACC));
    });

    console.log("requests for another agent");
    await check("a request names another agent of the organization; the card holds the console's title and the full input", async () => {
      await clearRequests();
      const r = await tool("request_agents_resize", { agentId: PEER, size: "large", reason: "It runs out of memory." });
      assert.equal(r.isError, false, JSON.stringify(r.out));
      const row = await requestRow(r.out.requestId);
      const p = row.proposal as unknown as CatalogAskProposal;
      assert.deepEqual([p.tool, p.input, p.target.id, p.target.self], ["agents_resize", { vmId: PEER, size: "large" }, PEER, false]);
      assert.match(row.title, /^Resize acat-peer-.* to large$/);
    });
    await check("another organization's agent, or a peer-only tool on itself, is refused", async () => {
      assert.equal((await tool("request_agents_stop", { agentId: OTHER_AGENT, reason: "x" })).out.code, "NOT_FOUND");
      assert.equal((await tool("request_agents_start", { reason: "x" })).isError, true);
    });

    console.log("approving");
    await check("approving runs the same tool as the person, with confirm: true, and keeps the change's id", async () => {
      const [row] = await db.select().from(permissionRequest).where(and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.status, "pending"), like(permissionRequest.title, "Resize %")));
      let got: Record<string, unknown> | null = null;
      const client = {
        agentResize: {
          getResize: async () => { throw new Error("the preview is not read when approving"); },
          resizeAgent: async (input: Record<string, unknown>) => { got = input; return { resizeId: "rz-1", size: "large", changeId: "chg-1", status: "queued" }; },
        },
      };
      const settled = await runResolvePermissionRequest(ORG, { id: row.id }, "approved", { resolvedBy: "user", actorUserId: OWNER });
      const done = await applyCatalogAsk(settled!, { userId: OWNER, memberRole: "owner", client: client as never });
      assert.equal(done.status, "applied", done.applyError ?? "");
      assert.deepEqual(got, { vmId: PEER, size: "large" });
      assert.deepEqual((done.proposal as unknown as CatalogAskProposal).result, { changeId: "chg-1", status: "queued" });
    });
    await check("an approval the console refuses fails with its words; a request cannot be approved through a connected app", async () => {
      const r = await tool("request_agents_stop", { agentId: PEER, reason: "It is looping." });
      await assert.rejects(
        runAsMcp({ client: "Test client", principal: `user:${OWNER}` }, () => owner().requests.resolvePermissionRequest({ id: r.out.requestId, decision: "approved" })),
        (error: unknown) => (error as { code?: string }).code === "FORBIDDEN",
      );
      assert.equal((await requestRow(r.out.requestId)).status, "pending");
    });
    await check("approving is refused, before anything changes, to someone who could not make the change in the console", async () => {
      const r = await tool("request_agents_stop", { agentId: PEER, reason: "Looping again." });
      await db.update(permissionRequest).set({ proposal: { ...((await requestRow(r.out.requestId)).proposal as object), tool: "no_such_tool" } }).where(eq(permissionRequest.id, r.out.requestId));
      await assert.rejects(owner().requests.resolvePermissionRequest({ id: r.out.requestId, decision: "approved" }), (error: unknown) => (error as { code?: string }).code === "FORBIDDEN");
      assert.equal((await requestRow(r.out.requestId)).status, "pending");
    });
    await check("agent_settings lists what the organization has to give: app connections and Drive folders by id and name", async () => {
      const out = (await tool("agent_settings")).out;
      assert.ok(Array.isArray(out.organizationApps) && Array.isArray(out.organizationDriveFolders), JSON.stringify(out));
    });
  } finally {
    await db.delete(permissionRequest).where(eq(permissionRequest.organizationId, ORG));
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
    await db.delete(connectorConnection).where(eq(connectorConnection.organizationId, ORG));
    await db.delete(agentmailInbox).where(eq(agentmailInbox.organizationId, ORG));
    await db.delete(firewallCommand).where(eq(firewallCommand.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, OTHER_ORG));
    await deleteThrowawayOrg(ORG);
    await deleteThrowawayOrg(OTHER_ORG);
    await db.delete(user).where(eq(user.id, OWNER));
    await db.delete(user).where(eq(user.id, MEMBER));
  }
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
  console.log("\nall passed");
  process.exit(0);
}

main();
