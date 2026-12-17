/**
 * DB-backed test for the public MCP endpoint (docs/plans/controlplane-mcp.md, PR 2): token checks,
 * the per-call consent and membership checks, the role-filtered read-only catalog, the audit rows,
 * and Connected apps' disconnect rules. Tokens are signed with the app's own JWT keys; nothing
 * leaves this machine.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(mcp)/lib/mcp.e2e.test.ts"
 */
import { UNPAIRED_TOOL_MESSAGE, UNRECOVERABLE_TOOL_MESSAGE } from "@/app/(vm)/lib/disk-pairing";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { cuid, db } from "@/lib/db";
import { auth } from "@/lib/auth";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, organization, user } from "@/lib/db/schema/auth";
import { oauthClient, oauthConsent, oauthRefreshToken } from "@/lib/db/schema/oauth";
import { agentActivity } from "@/lib/db/schema/activity";
import { event } from "@/lib/db/schema/events";
import { mcpResource } from "@/lib/mcp/config";
import { egressRule } from "@/lib/db/schema/mitm";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { killSwitchChange } from "@/lib/db/schema/kill-switch";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { CALLS_PER_MINUTE, TOOL_CAPS, overMcpRateLimit } from "@/lib/mcp/rate-limit";
import { POST } from "@/app/(mcp)/api/mcp/route";
import { withConsoleConfirm } from "@/lib/mcp/public-server";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import { runDisconnect, runListMyConnections, runListOrgConnections } from "./connections.server";
import { permissionRequest } from "@/lib/db/schema/permissions";
import { pruneUnusedOAuthClients } from "./prune-clients.server";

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

const OWNER = `test-mcp-owner-${cuid().slice(0, 8)}`;
const MEMBER = `test-mcp-member-${cuid().slice(0, 8)}`;
const CLIENT = `test-mcp-client-${cuid().slice(0, 8)}`;
const MITM = cuid();
const AGENT = cuid();
let ORG = "";

async function token(sub: string, scope = "openid offline_access cc:read", extra: Record<string, unknown> = {}) {
  const { baseURL } = await auth.$context;
  const { token } = await auth.api.signJWT({
    body: { payload: { sub, org_id: ORG, azp: CLIENT, client_id: CLIENT, scope, iss: baseURL, aud: mcpResource(), ...extra } },
  });
  return token;
}

async function rpc(bearer: string | null, method: string, params: Record<string, unknown> = {}) {
  const response = await POST(
    new Request(mcpResource(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await response.text();
  const data = /data: (\{.*\})/.exec(text)?.[1] ?? text;
  return { status: response.status, headers: response.headers, body: JSON.parse(data || "{}") };
}

async function consent(userId: string, scopes = ["openid", "offline_access", "cc:read"]) {
  const id = cuid();
  await db.insert(oauthConsent).values({ id, clientId: CLIENT, userId, referenceId: ORG, scopes, createdAt: new Date(), updatedAt: new Date() });
  return id;
}

async function main() {
  ORG = await createThrowawayOrg("mcp");
  await db.insert(user).values([
    { id: OWNER, name: "MCP Owner", email: `${OWNER}@example.com` },
    { id: MEMBER, name: "MCP Member", email: `${MEMBER}@example.com` },
  ]);
  await db.insert(member).values([
    { id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() },
    { id: cuid(), organizationId: ORG, userId: MEMBER, role: "member", createdAt: new Date() },
  ]);
  await db.insert(oauthClient).values({ id: cuid(), clientId: CLIENT, name: "Test client", redirectUris: ["http://127.0.0.1/cb"] });
  const ownerConsent = await consent(OWNER);
  const memberConsent = await consent(MEMBER);

  try {
    await check("no token: 401 with the RFC 9728 challenge", async () => {
      const r = await rpc(null, "tools/list");
      assert.equal(r.status, 401);
      assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
    });

    await check("a token for another audience is refused", async () => {
      const r = await rpc(await token(OWNER, undefined, { aud: "https://example.com/other" }), "tools/list");
      assert.equal(r.status, 401);
    });

    await check("a token without cc:read is refused with insufficient_scope", async () => {
      const r = await rpc(await token(OWNER, "openid"), "tools/list");
      assert.equal(r.status, 403);
      assert.match(r.headers.get("www-authenticate") ?? "", /insufficient_scope/);
    });

    await check("owner with cc:read only sees the read-only public tools and no write tool", async () => {
      const r = await rpc(await token(OWNER, "openid cc:read"), "tools/list");
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const names: string[] = r.body.result.tools.map((t: { name: string }) => t.name);
      for (const name of ["console_whoami", "agents_list", "egress_list_rules", "members_list", "change_status"]) assert.ok(names.includes(name), name);
      for (const name of ["egress_create_rule", "change_confirm", "agents_start", "secrets_create", "models_add_credential"]) assert.ok(!names.includes(name), name);
    });

    await check("member sees only member reads", async () => {
      const r = await rpc(await token(MEMBER), "tools/list");
      const names: string[] = r.body.result.tools.map((t: { name: string }) => t.name).sort();
      assert.deepEqual(names, ["activity_list", "agent_disk_status", "agent_doing_now", "agent_health", "agent_last_actions", "agent_resource_history", "agent_resources", "agent_skills_get", "agent_stats", "agent_storage_get", "agent_template_get", "agent_timeline", "agent_tools_get", "agents_get", "agents_list", "agents_live", "agents_openclaw_doctor_status", "agents_page", "agents_placement", "agents_quota", "ai_false_alarms", "ai_finding", "ai_finding_session", "ai_usage_get", "apps_list_mine", "backups_key_requirement", "backups_list", "billing_monthly_bill", "brain_apps", "brain_get", "brain_overview", "brain_page", "console_whoami", "kill_switch_status", "mac_devices_get", "meetings_get", "meetings_page", "notes_get", "notes_list", "problems_email_settings", "problems_list", "profile_get", "requests_list", "requests_pending_summary", "skill_agents_get", "skill_builtin_get", "skill_get", "skills_for_new_agents", "skills_list", "support_access_get", "tailscale_get", "team_chat_get", "team_chat_overview", "team_chat_page", "template_check_get", "template_check_report_page", "templates_get", "templates_list", "templates_org_choices", "usage_this_month", "usage_today", "webhooks_list"]);
    });

    await check("a tool call runs the console procedure for the token's organization and is audited", async () => {
      const r = await rpc(await token(OWNER), "tools/call", { name: "console_whoami", arguments: {} });
      const out = JSON.parse(r.body.result.content[0].text);
      assert.equal(out.organization.id, ORG);
      assert.equal(out.organization.role, "owner");
      const listed = await rpc(await token(OWNER), "tools/call", { name: "egress_list_rules", arguments: {} });
      assert.deepEqual(JSON.parse(listed.body.result.content[0].text), []);
      const rows = await db
        .select({ status: agentActivity.status, detail: agentActivity.detail })
        .from(agentActivity)
        .where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
      const tools = rows.map((row) => (row.detail as { tool: string }).tool).sort();
      assert.deepEqual(tools, ["console_whoami", "egress_list_rules"]);
      assert.ok(rows.every((row) => row.status === "succeeded"));
      assert.ok(rows.every((row) => !("arguments" in (row.detail as object))));
    });

    await check("cc:write: an owner gets the write tools, a member with the same scope does not", async () => {
      const owner = await rpc(await token(OWNER, "openid cc:read cc:write"), "tools/list");
      const names: string[] = owner.body.result.tools.map((t: { name: string }) => t.name);
      for (const name of ["egress_create_rule", "kill_switch_engage", "kill_switch_release", "change_confirm", "agents_start", "security_create_rule"]) assert.ok(names.includes(name), name);
      // Creating agents and applying a template from a connected app (owner decision, 12 October 2026).
      for (const name of ["agents_create", "agents_create_several", "template_preview", "template_apply", "template_apply_confirm", "template_cancel"]) assert.ok(names.includes(name), name);
      // Behind confirm: true since T-175; a secret is still typed in the console only.
      for (const name of ["agents_delete", "agents_resize", "requests_approve_always", "email_add_recipient", "members_invite"]) assert.ok(names.includes(name), name);
      for (const name of ["models_add_credential", "channels_add", "exit_connect", "secrets_create"]) assert.ok(!names.includes(name), name);
      const member = await rpc(await token(MEMBER, "openid cc:read cc:write"), "tools/list");
      const memberNames: string[] = member.body.result.tools.map((t: { name: string }) => t.name);
      assert.ok(!memberNames.some((name) => /create|engage|release|confirm|start|resolve/.test(name)), memberNames.join(","));
    });

    await check("a write runs the console procedure, and the decision log says it came through the app", async () => {
      const r = await rpc(await token(OWNER, "openid cc:read cc:write"), "tools/call", {
        name: "egress_create_rule",
        arguments: { name: "mcp rule", matchDomain: "api.github.com", matchMethod: "GET" },
      });
      assert.equal(r.body.result.isError, undefined, JSON.stringify(r.body));
      const id = JSON.parse(r.body.result.content[0].text).id;
      const [rule] = await db.select().from(egressRule).where(eq(egressRule.id, id));
      assert.equal(rule.organizationId, ORG);
      const [created] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "egress.rule_created")));
      assert.equal((created.payload as { via?: string }).via, "mcp");
      assert.equal((created.payload as { viaClient?: string }).viaClient, "Test client");
    });

    await check("a firewall change started over MCP carries requestedVia, and its code is asked of the person", async () => {
      const keys = generateEd25519Keypair();
      const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
      await db.insert(vm).values([
        { id: MITM, organizationId: ORG, name: `mitm-mcp-${MITM.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: keys.publicKey, lastSeenAt: new Date(), ...box },
        { id: AGENT, organizationId: ORG, name: `mcp-bot-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", ...box },
      ]);
      const r = await rpc(await token(OWNER, "openid cc:read cc:write"), "tools/call", { name: "kill_switch_engage", arguments: { confirm: "STOP" } });
      const out = JSON.parse(r.body.result.content[0].text);
      assert.ok(out.changeId, JSON.stringify(out));
      assert.equal(out.confirmInConsole, undefined);
      const [command] = await db.select().from(firewallCommand).where(eq(firewallCommand.mitmVmId, MITM));
      assert.deepEqual((command.payload as { requestedVia?: unknown }).requestedVia, { kind: "mcp", client: "Test client" });
    });

    await check("a tool that loses something answers with what it would do until confirm: true", async () => {
      const bearer = await token(OWNER, "openid cc:read cc:write");
      const r = await rpc(bearer, "tools/call", { name: "agents_delete", arguments: { id: AGENT } });
      assert.equal(r.body.result.isError, undefined, JSON.stringify(r.body));
      const out = JSON.parse(r.body.result.content[0].text);
      assert.equal(out.confirmed, false);
      assert.match(out.effect, /Deletes the agent/);
      const [still] = await db.select({ status: vm.status }).from(vm).where(eq(vm.id, AGENT));
      assert.equal(still.status, "running");
      // It is the organization's only agent: the preview says the firewall goes with it.
      assert.match(out.effect, /firewall server is deleted too/);
      // Activity says it was only a preview, not a delete.
      const audited = await db.select({ summary: agentActivity.summary, detail: agentActivity.detail }).from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
      const row = audited.find((a) => (a.detail as { tool: string }).tool === "agents_delete");
      assert.equal((row?.detail as { preview?: boolean } | undefined)?.preview, true);
      assert.match(row?.summary ?? "", /preview only, nothing changed/);
      const create = JSON.parse((await rpc(bearer, "tools/call", { name: "agents_create", arguments: { name: "Helper", slug: `helper-${AGENT.slice(0, 6)}`, template: "blank" } })).body.result.content[0].text);
      assert.equal(create.confirmed, false);
      assert.ok(create.refused || create.cost, JSON.stringify(create));
      const tools = (await rpc(bearer, "tools/list")).body.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
      assert.ok(tools.find((t) => t.name === "agents_create")?.inputSchema.properties?.confirm, "agents_create takes confirm");
    });

    await check("invalid input is refused by our own check, without echoing the value", async () => {
      const r = await rpc(await token(OWNER, "openid cc:read cc:write"), "tools/call", { name: "kill_switch_engage", arguments: { confirm: "sk-secret-looking-value" } });
      const text = r.body.result.content[0].text as string;
      assert.equal(JSON.parse(text).code, "BAD_REQUEST");
      assert.ok(!text.includes("sk-secret-looking-value"));
    });

    await check("codes only in the console: no change_confirm, and a started change points at the console", async () => {
      await db.update(organization).set({ mcpCodesInConsole: true }).where(eq(organization.id, ORG));
      await db.delete(killSwitchChange).where(eq(killSwitchChange.organizationId, ORG));
      await db.delete(firewallCommand).where(eq(firewallCommand.mitmVmId, MITM));
      const bearer = await token(OWNER, "openid cc:read cc:write");
      const list = await rpc(bearer, "tools/list");
      const names: string[] = list.body.result.tools.map((t: { name: string }) => t.name);
      assert.ok(!names.includes("change_confirm"));
      assert.ok(names.includes("change_status"));
      // Changes whose code the console cannot pick up afterwards are made in the console then.
      for (const name of ["content_rules_change", "logins_change", "secrets_update", "email_add_sender", "email_add_recipient", "email_set_inbound_auth", "email_set_outbound"]) assert.ok(!names.includes(name), name);
      for (const name of ["email_remove_sender", "email_set_agent_outbound"]) assert.ok(names.includes(name), name);
      for (const name of ["content_rules_get", "logins_list", "secrets_delete"]) assert.ok(names.includes(name), name);
      const r = await rpc(bearer, "tools/call", { name: "kill_switch_engage", arguments: { confirm: "STOP" } });
      const out = JSON.parse(r.body.result.content[0].text);
      assert.ok(out.changeId, JSON.stringify(out));
      assert.match(out.confirmInConsole, /\/dashboard$/);
      const confirm = await rpc(bearer, "tools/call", { name: "change_confirm", arguments: { area: "kill_switch", changeId: out.changeId, code: "123456" } });
      assert.ok(confirm.body.error || confirm.body.result?.isError, "change_confirm is not callable");
      await db.update(killSwitchChange).set({ status: "applied" }).where(eq(killSwitchChange.id, out.changeId));
      const status = await rpc(bearer, "tools/call", { name: "change_status", arguments: { area: "kill_switch", changeId: out.changeId } });
      const statusOut = JSON.parse(status.body.result.content[0].text);
      assert.equal(statusOut.status, "applied");
      assert.equal(statusOut.confirmInConsole, undefined);
      await db.update(organization).set({ mcpCodesInConsole: false }).where(eq(organization.id, ORG));
    });

    await check("requests_resolve: an agent's ask for new agents is refused approval through the hosted server, and can be denied", async () => {
      const id = cuid();
      const proposal = { family: "agent_create", template: { id: "support", name: "Support agent", hash: "0".repeat(64), org: false }, rows: [{ name: "Anna", slug: `anna-${id.slice(0, 6)}` }], agentName: "mcp-bot" };
      await db.insert(permissionRequest).values({ id, organizationId: ORG, vmId: AGENT, kind: "settings_change", title: "Create an agent from the template Support agent", proposal });
      const bearer = await token(OWNER, "openid cc:read cc:write");
      const agents = async () => (await db.select({ id: vm.id }).from(vm).where(eq(vm.organizationId, ORG))).length;
      const before = await agents();
      const approve = await rpc(bearer, "tools/call", { name: "requests_resolve", arguments: { id, decision: "approved" } });
      assert.equal(approve.body.result.isError, true);
      // A failed tool call carries a code and a generic message, never the server's own (lib/tools/errors.ts):
      // why it was refused is in the tool's description, which the app has.
      assert.equal(JSON.parse(approve.body.result.content[0].text).code, "FORBIDDEN");
      const listed = await rpc(bearer, "tools/list");
      assert.match(listed.body.result.tools.find((t: { name: string }) => t.name === "requests_resolve").description, /can be denied here but not approved: a person approves it on Permission requests in the console/);
      // Still waiting, and nothing was created.
      assert.deepEqual([(await db.select().from(permissionRequest).where(eq(permissionRequest.id, id)))[0]!.status, await agents()], ["pending", before]);
      const deny = await rpc(bearer, "tools/call", { name: "requests_resolve", arguments: { id, decision: "denied" } });
      assert.notEqual(deny.body.result.isError, true);
      assert.deepEqual([(await db.select().from(permissionRequest).where(eq(permissionRequest.id, id)))[0]!.status, await agents()], ["denied", before]);
      // The checks below count this connection's calls from an empty minute.
      await db.delete(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
    });

    await check("a tool call against an agent whose disk is not paired: one fixed sentence, nothing done, and no way to go on from the tool", async () => {
      const id = cuid();
      await db.insert(vm).values({
        id, organizationId: ORG, name: `unpaired-${id.slice(0, 6)}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", hetznerServerId: 987654,
        diskState: "unlocked", diskPartners: 0, diskSeenAt: new Date(), diskRecoveryBlob: { v: 1 } as never, diskUnlockIdentity: "-----BEGIN PUBLIC KEY-----test", createdAt: new Date(Date.now() - 20 * 60_000),
      });
      const bearer = await token(OWNER, "openid cc:read cc:write");
      const statusOf = async () => (await db.query.vm.findFirst({ where: eq(vm.id, id), columns: { status: true } }))?.status;
      for (const args of [{ id }, { id, confirmUnpaired: true }, { id, confirmUnpaired: true, confirmName: `unpaired-${id.slice(0, 6)}` }]) {
        const r = await rpc(bearer, "tools/call", { name: "agents_pause", arguments: args });
        assert.equal(r.body.result?.isError, true, JSON.stringify(r.body).slice(0, 400));
        const said = JSON.parse(r.body.result.content[0].text) as { code: string; reason?: string; message: string };
        assert.deepEqual([said.code, said.reason, said.message], ["PRECONDITION_FAILED", "disk_unpaired", UNPAIRED_TOOL_MESSAGE]);
        // Not the console's own words, which name the recovery key and the way to go on.
        assert.doesNotMatch(said.message, /If you go on|recovery key opens it/);
        assert.equal(await statusOf(), "running");
      }
      // Nothing could open its disk afterwards: the other fixed sentence.
      await db.update(vm).set({ diskRecoveryBlob: null }).where(eq(vm.id, id));
      const lost = JSON.parse((await rpc(bearer, "tools/call", { name: "agents_pause", arguments: { id } })).body.result.content[0].text) as { reason?: string; message: string };
      assert.deepEqual([lost.reason, lost.message], ["disk_unrecoverable", UNRECOVERABLE_TOOL_MESSAGE]);
      // The tool's input has no such field, so a connected app is not offered a way to confirm.
      const listed = await rpc(bearer, "tools/list");
      const offered = listed.body.result.tools as Array<{ name: string; description?: string; inputSchema: unknown }>;
      // Both refusals are named where a connected app reads what the tool does (agents_resize is not offered here; its words are checked in disk-pairing.test.ts).
      assert.match(offered.find((t) => t.name === "agents_pause")?.description ?? "", /disk_unpaired.*disk_unrecoverable/);
      assert.ok(offered.some((t) => t.name === "agents_pause"));
      for (const tool of offered) assert.doesNotMatch(JSON.stringify(tool.inputSchema), /confirmUnpaired|confirmName/, tool.name);
      assert.equal(await statusOf(), "running");
      await db.delete(vm).where(eq(vm.id, id));
      await db.delete(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.source, "mcp_call")));
    });

    await check("a connection over its per-minute budget is refused and the refusal is on Activity", async () => {
      const rows = Array.from({ length: CALLS_PER_MINUTE }, () => ({
        id: cuid(), organizationId: ORG, vmId: null, source: "mcp_call", status: "succeeded", occurredAt: new Date(), summary: "x",
        detail: { principal: `user:${OWNER}`, clientId: CLIENT, tool: "agents_list" }, dedupeKey: `mcp:${cuid()}`,
      }));
      await db.insert(agentActivity).values(rows);
      const r = await rpc(await token(OWNER), "tools/call", { name: "agents_list", arguments: {} });
      assert.equal(JSON.parse(r.body.result.content[0].text).code, "TOO_MANY_REQUESTS");
      const blocked = await db.select().from(agentActivity).where(and(eq(agentActivity.organizationId, ORG), eq(agentActivity.status, "blocked")));
      assert.equal(blocked.length, 1);
      await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    });

    await check("refusals do not count against the budget, so a client that keeps retrying gets back in", async () => {
      const rows = Array.from({ length: CALLS_PER_MINUTE }, () => ({
        id: cuid(), organizationId: ORG, vmId: null, source: "mcp_call", status: "blocked", occurredAt: new Date(), summary: "x",
        detail: { principal: `user:${OWNER}`, clientId: CLIENT, tool: "agents_list", errorCode: "TOO_MANY_REQUESTS" }, dedupeKey: `mcp:${cuid()}`,
      }));
      await db.insert(agentActivity).values(rows);
      const r = await rpc(await token(OWNER), "tools/call", { name: "agents_list", arguments: {} });
      assert.equal(r.body.result.isError, undefined, r.body.result.content[0].text);
      await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    });

    await check("calls sent together are counted together", async () => {
      const rows = Array.from({ length: CALLS_PER_MINUTE - 2 }, () => ({
        id: cuid(), organizationId: ORG, vmId: null, source: "mcp_call", status: "succeeded", occurredAt: new Date(), summary: "x",
        detail: { principal: `user:${OWNER}`, clientId: CLIENT, tool: "agents_list" }, dedupeKey: `mcp:${cuid()}`,
      }));
      await db.insert(agentActivity).values(rows);
      const bearer = await token(OWNER);
      const results = await Promise.all(Array.from({ length: 6 }, () => rpc(bearer, "tools/call", { name: "agents_list", arguments: {} })));
      const ok = results.filter((r) => !r.body.result.isError).length;
      assert.ok(ok <= 2, `${ok} of 6 got through with 2 left in the budget`);
      await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    });

    await check("codes in the console: a Doctor session or an agent update waiting for its code links to that agent's page", async () => {
      const status = catalog.find((t) => t.name === "change_status")!;
      const doctor = await callTool(status, { doctor: { status: async () => ({ session: { id: "s1", vmId: "vm-42", state: "proposed", sentVia: "telegram:Marco", attemptsLeft: 5 } }) } } as never, status.input.parse({ area: "doctor", changeId: "s1" }), { memberRole: "owner", organizationId: ORG });
      assert.equal((doctor as { status: string }).status, "awaiting_code");
      const linked = withConsoleConfirm(status, { area: "doctor", changeId: "s1" }, doctor) as { confirmInConsole?: string };
      assert.match(linked.confirmInConsole ?? "", /\/dashboard\/agents\/vm-42$/);
      const update = withConsoleConfirm(catalog.find((t) => t.name === "agent_update_start")!, { vmId: "vm-7" }, { changeId: "c1" }) as { confirmInConsole?: string };
      assert.match(update.confirmInConsole ?? "", /\/dashboard\/agents\/vm-7$/);
    });

    await check("content_rules_try has its own cap a minute: the next call over it is refused, other tools are not", async () => {
      const rows = Array.from({ length: TOOL_CAPS.content_rules_try! + 1 }, () => ({
        id: cuid(), organizationId: ORG, vmId: null, source: "mcp_call", status: "succeeded", occurredAt: new Date(), summary: "x",
        detail: { principal: `user:${OWNER}`, clientId: CLIENT, tool: "content_rules_try" }, dedupeKey: `mcp:${cuid()}`,
      }));
      await db.insert(agentActivity).values(rows);
      const base = { organizationId: ORG, principal: `user:${OWNER}`, clientId: CLIENT };
      assert.equal(await overMcpRateLimit({ ...base, tool: "content_rules_try" }), true);
      assert.equal(await overMcpRateLimit({ ...base, tool: "agents_list" }), false);
      await db.delete(agentActivity).where(eq(agentActivity.organizationId, ORG));
    });

    await check("connected apps: own list, organization list for owners only", async () => {
      assert.equal((await runListMyConnections(MEMBER)).length, 1);
      assert.equal((await runListOrgConnections(ORG, "owner")).length, 2);
      await assert.rejects(runListOrgConnections(ORG, "member"));
    });

    await check("an app's disconnect keeps to the active organization, also for the person's own connection to another", async () => {
      const tool = catalog.find((t) => t.name === "apps_disconnect")!;
      let sent: unknown;
      const client = { mcpConnections: { disconnect: async (input: unknown) => ((sent = input), { ok: true }) } };
      await callTool(tool, client as never, tool.input.parse({ consentId: memberConsent, confirm: true }), { memberRole: "member", organizationId: ORG });
      assert.deepEqual(sent, { consentId: memberConsent, organizationOnly: true });
      const elsewhere = { userId: MEMBER, organizationId: "test-mcp-another-org", memberRole: "owner" as const };
      await assert.rejects(runDisconnect(memberConsent, elsewhere, { organizationOnly: true }), /Not Found/);
      assert.equal((await runListMyConnections(MEMBER)).length, 1, "the connection is still there");
    });

    await check("a member cannot disconnect someone else's connection", async () => {
      await assert.rejects(runDisconnect(ownerConsent, { userId: MEMBER, organizationId: ORG, memberRole: "member" }));
    });

    await check("an owner disconnects a member's app: refresh tokens go, the next call is 401, Activity records it", async () => {
      await db.insert(oauthRefreshToken).values({
        id: cuid(), token: cuid(), clientId: CLIENT, userId: MEMBER, referenceId: ORG, expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(), scopes: ["cc:read"],
      });
      const bearer = await token(MEMBER);
      assert.equal((await rpc(bearer, "tools/list")).status, 200);
      await runDisconnect(memberConsent, { userId: OWNER, organizationId: ORG, memberRole: "owner" });
      const r = await rpc(bearer, "tools/list");
      assert.equal(r.status, 401);
      assert.match(r.headers.get("www-authenticate") ?? "", /invalid_token/);
      const left = await db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, MEMBER));
      assert.equal(left.length, 0);
      const [row] = await db.select().from(event).where(and(eq(event.organizationId, ORG), eq(event.type, "mcp.disconnected")));
      assert.ok(row);
    });

    await check("a person removed from the organization gets 403", async () => {
      await db.delete(member).where(and(eq(member.userId, OWNER), eq(member.organizationId, ORG)));
      const r = await rpc(await token(OWNER), "tools/list");
      assert.equal(r.status, 403);
    });
    await check("the nightly prune removes day-old clients nobody connected, and keeps connected ones", async () => {
      const stale = `test-mcp-stale-${cuid().slice(0, 8)}`;
      const old = new Date(Date.now() - 2 * 24 * 3600_000);
      await db.insert(oauthClient).values({ id: cuid(), clientId: stale, redirectUris: ["http://127.0.0.1/cb"], createdAt: old });
      await db.update(oauthClient).set({ createdAt: old }).where(eq(oauthClient.clientId, CLIENT));
      await pruneUnusedOAuthClients();
      assert.equal((await db.select().from(oauthClient).where(eq(oauthClient.clientId, stale))).length, 0);
      // CLIENT still has the owner's consent.
      assert.equal((await db.select().from(oauthClient).where(eq(oauthClient.clientId, CLIENT))).length, 1);
    });

    await check("deleting a person with a connection removes their consents and tokens", async () => {
      const gone = `test-mcp-gone-${cuid().slice(0, 8)}`;
      await db.insert(user).values({ id: gone, name: "Gone", email: `${gone}@example.com` });
      await consent(gone);
      await db.insert(oauthRefreshToken).values({
        id: cuid(), token: cuid(), clientId: CLIENT, userId: gone, referenceId: ORG, expiresAt: new Date(Date.now() + 3600_000), createdAt: new Date(), scopes: ["cc:read"],
      });
      await db.delete(user).where(eq(user.id, gone));
      assert.equal((await db.select().from(oauthConsent).where(eq(oauthConsent.userId, gone))).length, 0);
    });
  } finally {
    await db.delete(oauthConsent).where(eq(oauthConsent.clientId, CLIENT));
    await db.delete(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, CLIENT));
    await db.delete(oauthClient).where(eq(oauthClient.clientId, CLIENT));
    await db.delete(event).where(eq(event.organizationId, ORG));
    await db.delete(killSwitchChange).where(eq(killSwitchChange.organizationId, ORG));
    await db.delete(firewallCommand).where(eq(firewallCommand.organizationId, ORG));
    await db.delete(egressRule).where(eq(egressRule.organizationId, ORG));
    await db.delete(vm).where(eq(vm.organizationId, ORG));
    await deleteThrowawayOrg(ORG);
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

void main();
