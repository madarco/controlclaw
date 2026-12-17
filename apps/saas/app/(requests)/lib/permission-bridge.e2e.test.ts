/**
 * DB-backed test for WS13 phase 3: OpenClaw approvals through the permission bridge, rule
 * auto-decisions, box-side resolutions, expiry, and tool/run activity ingest.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(requests)/lib/permission-bridge.e2e.test.ts"
 *      (needs the local Postgres on :5434)
 */
import assert from "node:assert/strict";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { vm } from "@/lib/db/schema/vm";
import { agentActivity, ruleHourly } from "@/lib/db/schema/activity";
import { autoApproveCopy, permissionRequest, securityRule } from "@/lib/db/schema/permissions";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { event } from "@/lib/db/schema/events";
import { and, eq, like } from "drizzle-orm";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { GET as permissionGET, POST as permissionPOST } from "@/app/(vm)/api/vm-agent/permission/route";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { GET as egressRulesGET } from "@/app/(vm)/api/vm-agent/egress-rules/route";
import { runListActivity } from "@/app/(activity)/lib/activity.rpc";
import { expirePermissionRequests } from "./expire.server";
import { runResolvePermissionRequest } from "./permission-request.server";
import { EMAIL_ALWAYS_ALLOW_RULE } from "./requests.schema";
import { loadPendingSummary } from "./requests.rpc";

let ORG = "";
const OTHER_ORG = "test-solo-org";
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

const tag = cuid().slice(0, 8);
const ocKeys = generateEd25519Keypair();
const ocId = cuid();
const mitmKeys = generateEd25519Keypair();
const mitmId = cuid();
const ruleId = cuid();

function req(url: string, body?: unknown, token?: string): Request {
  return new Request(`http://x${url}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const approval = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  permission_id: `oc:${tag}-${id}`,
  kind: "exec",
  title,
  detail: [
    ["agent", "main"],
    ["cwd", "/home/controlclaw"],
  ],
  expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  ...extra,
});

const audit = (source: "tool_action" | "agent_run", i: number, extra: Record<string, unknown> = {}) => ({
  source,
  event_id: `${tag}-ev-${source}-${i}-${extra.status ?? "s"}`,
  sequence: i,
  occurred_at: Date.now() - 10_000 + i * 100,
  status: "started",
  action: source === "tool_action" ? "tool.action.started" : "agent.run.finished",
  run_id: `${tag}-run-1`,
  session_key: "agent:main:main",
  agent_id: "main",
  ...(source === "tool_action" ? { tool_name: "web_fetch", tool_call_id: `${tag}-call-${i}` } : {}),
  ...extra,
});

async function main() {
  ORG = await createThrowawayOrg("perm");
  console.log(`== setup: openclaw + mitm rows under ${ORG} ==`);
  await db.insert(vm).values([
    {
      id: ocId,
      organizationId: ORG,
      name: `appr-bot-${tag}`,
      provider: "hetzner",
      status: "running",
      role: "openclaw",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: ocKeys.publicKey,
      // On the firewall's network: two boxes with none are not behind each other (byoc.md §10).
      hetznerNetworkId: 111,
    },
    {
      id: mitmId,
      organizationId: ORG,
      name: `mitm-appr-${tag}`,
      provider: "hetzner",
      status: "running",
      role: "mitm",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: mitmKeys.publicKey,
      hetznerNetworkId: 111,
    },
  ]);
  const ocToken = await signJwt({ vmId: ocId }, ocKeys.privateKey);
  const mitmToken = await signJwt({ vmId: mitmId }, mitmKeys.privateKey);

  await check("401 without a token", async () => {
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("x", "ls")));
    assert.equal(res.status, 401);
  });

  await check("an OpenClaw box may not raise access requests", async () => {
    const res = await permissionPOST(
      req("/api/vm-agent/permission", { permission_id: `${tag}-egress`, kind: "access", host: "x" }, ocToken),
    );
    assert.equal(res.status, 403);
  });

  await check("a mitm box may not raise exec requests", async () => {
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("m", "rm -rf /"), mitmToken));
    assert.equal(res.status, 403);
  });

  await check("an exec approval lands as a pending request with the box's id, kind and deadline", async () => {
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("1", "uname -a"), ocToken));
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.status, "pending");
    const row = await db.query.permissionRequest.findFirst({
      where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-1`)),
    });
    assert.ok(row);
    assert.equal(row.kind, "exec");
    assert.equal(row.title, "uname -a");
    assert.equal(row.vmId, ocId);
    assert.equal(row.rule, null);
    assert.ok(row.expiresAt && row.expiresAt.getTime() > Date.now());
    assert.deepEqual(row.detail, [
      ["agent", "main"],
      ["cwd", "/home/controlclaw"],
    ]);
  });

  await check("a repeated raise is deduped", async () => {
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("1", "uname -a"), ocToken));
    const body = await res.json();
    assert.equal(body.deduped, true);
    assert.equal(body.status, "pending");
  });

  await check("the box polls its status and the pull API lists only its own requests", async () => {
    const one = await (
      await permissionGET(
        req(`/api/vm-agent/permission?permission_id=${encodeURIComponent(`oc:${tag}-1`)}`, undefined, ocToken),
      )
    ).json();
    assert.equal(one.status, "pending");
    const list = await (await permissionGET(req("/api/vm-agent/permission", undefined, ocToken))).json();
    assert.ok(list.pending.some((p: { permission_id: string }) => p.permission_id === `oc:${tag}-1`));
    const mitmList = await (await permissionGET(req("/api/vm-agent/permission", undefined, mitmToken))).json();
    assert.ok(!mitmList.pending.some((p: { permission_id: string }) => p.permission_id === `oc:${tag}-1`));
  });

  await check("an OpenClaw box's pull list includes the proxy's egress asks; long summaries are cut", async () => {
    const res = await permissionPOST(
      req(
        "/api/vm-agent/permission",
        {
          permission_id: `${tag}-egress-1`,
          scope: `GET api.example.com/${"a".repeat(400)}`,
          summary: `GET api.example.com/${"a".repeat(400)}`,
          host: "api.example.com",
          method: "GET",
          path: `/${"a".repeat(400)}`,
        },
        mitmToken,
      ),
    );
    assert.equal(res.status, 200, await res.text());
    const row = await db.query.permissionRequest.findFirst({
      where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `${tag}-egress-1`)),
    });
    assert.equal(row?.title.length, 200);
    const list = await (await permissionGET(req("/api/vm-agent/permission", undefined, ocToken))).json();
    assert.ok(list.pending.some((p: { permission_id: string }) => p.permission_id === `${tag}-egress-1`));
    await db.delete(permissionRequest).where(eq(permissionRequest.id, row!.id));
  });

  await check("a console decision is visible to the box", async () => {
    const updated = await runResolvePermissionRequest(ORG, { externalId: `oc:${tag}-1` }, "approved", {
      resolvedBy: "user",
    });
    assert.ok(updated);
    const one = await (
      await permissionGET(
        req(`/api/vm-agent/permission?permission_id=${encodeURIComponent(`oc:${tag}-1`)}`, undefined, ocToken),
      )
    ).json();
    assert.equal(one.status, "approved");
  });

  await check("a matching allow rule decides at once and the reply says so", async () => {
    await db.insert(securityRule).values({
      id: ruleId,
      organizationId: ORG,
      name: `Allow git status ${tag}`,
      description: "",
      enabled: true,
      locked: false,
      priority: 10,
      kinds: ["exec"],
      titleLike: "git status",
      vmId: ocId,
      effect: "allow",
    });
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("2", "git status --short"), ocToken));
    const body = await res.json();
    assert.equal(body.status, "approved");
    const row = await db.query.permissionRequest.findFirst({
      where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-2`)),
    });
    assert.equal(row?.status, "approved");
    assert.equal(row?.rule, `Allow git status ${tag}`);
    const ev = await db.query.event.findFirst({
      where: and(eq(event.organizationId, ORG), eq(event.type, "permission.approved")),
      orderBy: (t, { desc }) => [desc(t.createdAt)],
    });
    assert.equal((ev?.payload as { auto?: boolean }).auto, true);
    assert.equal((ev?.payload as { matchedRuleId?: string }).matchedRuleId, ruleId);
  });

  await check("an exact-match rule covers only the whole title", async () => {
    await db.update(securityRule).set({ titleMatch: "exact" }).where(eq(securityRule.id, ruleId));
    const res = await permissionPOST(
      req("/api/vm-agent/permission", approval("2b", "git status --short && rm -rf ~"), ocToken),
    );
    assert.equal((await res.json()).status, "pending");
    const exact = await permissionPOST(req("/api/vm-agent/permission", approval("2c", "Git Status"), ocToken));
    assert.equal((await exact.json()).status, "approved");
    await db.update(securityRule).set({ titleMatch: "contains" }).where(eq(securityRule.id, ruleId));
  });

  await check("something asked in a meeting waits for a person: no rule decides it, and a firewall cannot raise it", async () => {
    const asked = { permission_id: `meet:${tag}-m:1`, kind: "meeting_request", title: "git status: Anna asked to add three tickets in Linear", detail: [["meeting", "2026-10-10T09:00:00.000Z"]], expires_at: null };
    assert.equal((await permissionPOST(req("/api/vm-agent/permission", asked, mitmToken))).status, 403);
    // The allow rule above matches "git status" for this box; it lists only `exec`, so widen it.
    await db.update(securityRule).set({ kinds: ["exec", "meeting_request"] }).where(eq(securityRule.id, ruleId));
    const res = await permissionPOST(req("/api/vm-agent/permission", asked, ocToken));
    assert.equal((await res.json()).status, "pending");
    await db.update(securityRule).set({ kinds: ["exec"] }).where(eq(securityRule.id, ruleId));
    const row = await db.query.permissionRequest.findFirst({
      where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `meet:${tag}-m:1`)),
    });
    assert.equal(row?.kind, "meeting_request");
    assert.equal(row?.expiresAt, null);
    assert.equal(row?.rule, null);
    const long = await permissionPOST(req("/api/vm-agent/permission", { ...asked, permission_id: `meet:${tag}-m:2`, title: "x".repeat(900) }, ocToken));
    assert.equal(long.status, 200);
    const cut = await db.query.permissionRequest.findFirst({
      where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `meet:${tag}-m:2`)),
    });
    assert.equal(cut?.title.length, 200);
    // Carried through the firewall's gate, a meeting ask cannot be settled: it stays a person's.
    const viaGate = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `meet:${tag}-m:1`, resolution: "approved", via_gate: true }, ocToken));
    assert.equal(viaGate.status, 403);
    // Dismissed on the meeting's page: the box clears its own card.
    const cleared = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `meet:${tag}-m:1`, resolution: "denied", resolved_by: "owner-page" }, ocToken));
    assert.equal((await cleared.json()).status, "denied");
  });

  await check("the rule does not fire for another box", async () => {
    const otherKeys = generateEd25519Keypair();
    const otherId = cuid();
    await db.insert(vm).values({
      id: otherId,
      organizationId: ORG,
      name: `appr-other-${tag}`,
      provider: "hetzner",
      status: "running",
      role: "openclaw",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: otherKeys.publicKey,
    });
    const token = await signJwt({ vmId: otherId }, otherKeys.privateKey);
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("3", "git status"), token));
    assert.equal((await res.json()).status, "pending");
    await db.delete(permissionRequest).where(eq(permissionRequest.vmId, otherId));
    await db.delete(vm).where(eq(vm.id, otherId));
  });

  await check("a resolution posted by the box clears a pending request; only its own", async () => {
    await permissionPOST(req("/api/vm-agent/permission", approval("4", "whoami"), ocToken));
    const wrong = await permissionPOST(
      req("/api/vm-agent/permission", { permission_id: `oc:${tag}-4`, resolution: "expired" }, mitmToken),
    );
    assert.equal(wrong.status, 403);
    const res = await permissionPOST(
      req(
        "/api/vm-agent/permission",
        {
          permission_id: `oc:${tag}-4`,
          resolution: "denied",
          resolved_by: "openclaw",
        },
        ocToken,
      ),
    );
    assert.equal((await res.json()).status, "denied");
    const again = await permissionPOST(
      req("/api/vm-agent/permission", { permission_id: `oc:${tag}-4`, resolution: "approved" }, ocToken),
    );
    assert.equal((await again.json()).status, "denied", "a settled request is not changed");
    // Approved by the box itself (answered in OpenClaw): never handed back as a person's approval.
    await permissionPOST(req("/api/vm-agent/permission", approval("4b", "id"), ocToken));
    await permissionPOST(req("/api/vm-agent/permission", { permission_id: `oc:${tag}-4b`, resolution: "approved", resolved_by: "openclaw" }, ocToken));
    const onBox = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=oc:${tag}-4b`, undefined, ocToken))).json();
    assert.equal(onBox.status, "approved_on_box");
    const stored = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-4b`)) });
    assert.deepEqual([stored?.status, stored?.resolvedBy], ["approved", "openclaw"]);
    const missing = await permissionPOST(
      req("/api/vm-agent/permission", { permission_id: `oc:${tag}-nope`, resolution: "expired" }, ocToken),
    );
    assert.equal(missing.status, 404);
  });

  await check("an MCP tool call: a long server host is taken, and the card names the server and the tool", async () => {
    const pid = `perm_${tag}_mcp`;
    const host = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`;
    const raised = await permissionPOST(
      req("/api/vm-agent/permission", {
        permission_id: pid, kind: "app_call", scope: `MCP mcp:${host} delete_doc #1`, summary: "s",
        app: { service: `mcp:${host}`, action: "delete_doc", operation: null, connection: null, rule: "Ask before destructive integration actions" },
        agent_vm_id: ocId,
      }, mitmToken),
    );
    assert.equal(raised.status, 200);
    const row = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, pid)) });
    assert.ok(row?.title.startsWith("Run the tool delete_doc on the MCP server "), row?.title);
    const detail = Object.fromEntries((row?.detail ?? []) as Array<[string, string]>);
    assert.equal(detail["MCP server"], host);
    assert.equal(detail["Tool"], "delete_doc");
    assert.equal(detail["What it does"], "Not said, so it counts as deleting something");
  });

  await check("an MCP tool call: an Auto approve rule for the agent the firewall named answers it; a catch-all does not", async () => {
    const catchAll = cuid();
    const scoped = cuid();
    const base = { organizationId: ORG, description: "", enabled: true, locked: false, effect: "allow" as const };
    // First in order, and matching everything: written for other requests, it must not approve tool calls.
    await db.insert(securityRule).values({ ...base, id: catchAll, name: `Allow all ${tag}`, priority: 0, kinds: [], titleLike: null, vmId: null });
    await db.insert(securityRule).values({
      ...base, id: scoped, name: `Allow search ${tag}`, priority: 1, kinds: [], vmId: ocId,
      titleLike: "web_search on the MCP server search.parallel.ai",
    });
    const raise = (n: string, agent: string | undefined, tool = "web_search") =>
      permissionPOST(
        req("/api/vm-agent/permission", {
          permission_id: `perm_${tag}_auto${n}`, kind: "app_call", scope: `MCP mcp:search.parallel.ai ${tool} #${n}`, summary: "s",
          app: { service: "mcp:search.parallel.ai", action: tool, operation: null, connection: null, rule: "Ask before destructive integration actions" },
          ...(agent ? { agent_vm_id: agent } : {}),
        }, mitmToken),
      ).then((r) => r.json());
    try {
      const yes = await raise("1", ocId);
      assert.equal(yes.status, "approved", "the rule for this agent matches, though the firewall raised it");
      const row = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `perm_${tag}_auto1`)) });
      assert.equal(row?.ruleId, scoped);
      assert.deepEqual(row?.agentVmIds, [ocId]);
      assert.equal((await raise("2", undefined)).status, "pending", "no agent named: the scoped rule does not match");
      assert.equal((await raise("3", ocId, "send_feedback")).status, "pending", "another tool: only the catch-all would match");
      const crafted = await raise("4", ocId, "web_search on the MCP server search.parallel.ai x");
      assert.equal(crafted.status, "pending", "a tool name that holds a rule's text is not matched");
      // A website ask for the same agent is still matched by the box that raised it, not the agent.
      await db.delete(securityRule).where(eq(securityRule.id, catchAll));
      await db.update(securityRule).set({ kinds: [], titleLike: "GET example.org" }).where(eq(securityRule.id, scoped));
      const web = await permissionPOST(
        req("/api/vm-agent/permission", { permission_id: `perm_${tag}_auto5`, kind: "access", scope: "GET example.org/", host: "example.org", method: "GET", path: "/", agent_vm_id: ocId }, mitmToken),
      ).then((r) => r.json());
      assert.equal(web.status, "pending", "a rule for the agent does not widen to the firewall's website asks");
      // The card shows the agent, not the firewall.
      const summary = await loadPendingSummary(ORG);
      const shown = summary.items.find((i) => i.externalId === `perm_${tag}_auto3`);
      assert.equal(shown?.vmName, (await db.query.vm.findFirst({ where: eq(vm.id, ocId), columns: { name: true } }))?.name);
    } finally {
      await db.delete(securityRule).where(eq(securityRule.id, catchAll));
      await db.delete(securityRule).where(eq(securityRule.id, scoped));
    }
  });

  await check("email recipients: who and from where; status with its window; revoked by the firewall only", async () => {
    const pid = `perm_${tag}_email`;
    const raised = await permissionPOST(
      req("/api/vm-agent/permission", {
        permission_id: pid, kind: "email_recipient", scope: "EMAIL agentmail:ana@agentmail.to -> bob@y.com",
        summary: "Send email to bob@y.com from ana@agentmail.to", recipient: "Bob@Y.com", mailbox: "agentmail:ana@agentmail.to",
        host: "api.agentmail.to", method: "POST", path: "/v0/inboxes/…/messages/send",
      }, mitmToken),
    );
    assert.equal((await raised.json()).status, "pending");
    const row = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, pid)) });
    assert.deepEqual(row?.detail, [["Recipient", "bob@y.com"], ["Mailbox", "agentmail:ana@agentmail.to"]]);
    // A firewall's revocation only takes back an approval.
    const early = await permissionPOST(req("/api/vm-agent/permission", { permission_id: pid, resolution: "revoked" }, mitmToken));
    assert.equal((await early.json()).status, "pending");
    await runResolvePermissionRequest(ORG, { externalId: pid }, "approved", { resolvedBy: "user" });
    const approved = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=${pid}`, undefined, ocToken))).json();
    assert.equal(approved.status, "approved");
    assert.equal(approved.kind, "email_recipient");
    assert.ok(Math.abs(new Date(approved.validUntil).getTime() - (Date.now() + 30 * 60_000)) < 60_000);
    const fromAgent = await permissionPOST(req("/api/vm-agent/permission", { permission_id: pid, resolution: "revoked" }, ocToken));
    assert.equal(fromAgent.status, 403, "the agent cannot revoke the firewall's request");
    const revoked = await permissionPOST(req("/api/vm-agent/permission", { permission_id: pid, resolution: "revoked" }, mitmToken));
    assert.equal((await revoked.json()).status, "revoked");
    const after = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=${pid}`, undefined, ocToken))).json();
    assert.equal(after.status, "revoked");
    assert.equal(after.validUntil, null);
    // Anything else cannot be revoked.
    await permissionPOST(req("/api/vm-agent/permission", { permission_id: `${pid}_web`, kind: "access", scope: "GET example.com/", host: "example.com", method: "GET", path: "/" }, mitmToken));
    await runResolvePermissionRequest(ORG, { externalId: `${pid}_web` }, "approved", { resolvedBy: "user" });
    const web = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `${pid}_web`, resolution: "revoked" }, mitmToken));
    assert.equal(web.status, 403);
    // An older firewall sends no recipient: the usual egress rows.
    await permissionPOST(req("/api/vm-agent/permission", { permission_id: `${pid}_old`, kind: "email_recipient", summary: "Send email to c@y.com from ana@agentmail.to", host: "api.agentmail.to", method: "POST", path: "/x" }, mitmToken));
    const old = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `${pid}_old`)) });
    assert.equal(old?.detail[0]?.[0], "host");
  });

  await check("a firewall's ask is read only by the agents it was raised for; Always allow has no end", async () => {
    const otherKeys = generateEd25519Keypair();
    const otherId = cuid();
    await db.insert(vm).values({
      id: otherId, organizationId: ORG, name: `scope-other-${tag}`, provider: "hetzner", status: "running", role: "openclaw",
      secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: otherKeys.publicKey,
    });
    const otherToken = await signJwt({ vmId: otherId }, otherKeys.privateKey);
    const pid = `perm_${tag}_scoped`;
    const ask = (agent: string) =>
      permissionPOST(req("/api/vm-agent/permission", {
        permission_id: pid, kind: "email_recipient", summary: "Send email to s@y.com from g@gmail.com",
        recipient: "s@y.com", mailbox: "gmail:g@gmail.com", host: "gmail.googleapis.com", method: "POST", path: "/x", agent_vm_id: agent,
      }, mitmToken));
    const status = async (token: string) => (await (await permissionGET(req(`/api/vm-agent/permission?permission_id=${pid}`, undefined, token))).json()).status;
    const listed = async (token: string) => (await (await permissionGET(req("/api/vm-agent/permission", undefined, token))).json()).pending.some((p: { permission_id: string }) => p.permission_id === pid);
    await ask(ocId);
    assert.equal(await status(ocToken), "pending");
    assert.equal(await status(otherToken), "unknown", "another agent cannot read it");
    assert.equal(await listed(ocToken), true);
    assert.equal(await listed(otherToken), false);
    // An agent of another org named by the firewall is ignored.
    await ask("vm-of-someone-else");
    assert.equal(await status(otherToken), "unknown");
    // The second agent asks for the same thing: same request, now both may read it.
    await ask(otherId);
    await ask(otherId);
    const row = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, pid)) });
    assert.deepEqual(row?.agentVmIds, [ocId, otherId]);
    assert.equal(await status(otherToken), "pending");
    // Approved by "Always allow": no end; the firewall can still revoke it.
    await runResolvePermissionRequest(ORG, { externalId: pid }, "approved", { resolvedBy: "user", rule: { id: "email-rules", name: EMAIL_ALWAYS_ALLOW_RULE } });
    const always = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=${pid}`, undefined, ocToken))).json();
    assert.equal(always.alwaysAllowed, true);
    assert.equal(always.validUntil, null);
    await db.delete(permissionRequest).where(eq(permissionRequest.externalId, pid));
    await db.delete(vm).where(eq(vm.id, otherId));
  });

  await check("a firewall carries an agent's approval its rules allowed: approved, the agent's, counted under the rule, named from the copy", async () => {
    // The console's copy of the firewall's list names the rule; the firewall's own word is not used.
    await db.insert(securityRule).values({ id: `fw_${tag}`, organizationId: ORG, name: "Allow ls", description: "", enabled: true, locked: false, priority: 500, kinds: ["exec"], titleLike: "ls", vmId: ocId, effect: "allow" });
    const res = await permissionPOST(req("/api/vm-agent/permission", approval("fw1", "ls -la", { agent_vm_id: ocId, decided: { effect: "allow", rule_id: `fw_${tag}`, rule_name: "Whatever the firewall says" } }), mitmToken));
    assert.equal((await res.json()).status, "approved");
    const row = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-fw1`)) });
    assert.equal(row?.vmId, ocId, "the agent's request, not the firewall's");
    assert.equal(row?.ruleId, `fw_${tag}`);
    assert.equal(row?.rule, "Allow ls");
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "permission.approved")), orderBy: (t, { desc }) => [desc(t.createdAt)] });
    assert.equal((ev?.payload as { matchedRuleId?: string }).matchedRuleId, `fw_${tag}`);
    assert.equal((ev?.payload as { auto?: boolean }).auto, true);
    const hit = await db.query.ruleHourly.findFirst({ where: and(eq(ruleHourly.organizationId, ORG), eq(ruleHourly.ruleType, "auto"), eq(ruleHourly.ruleKey, `fw_${tag}`)) });
    assert.equal(hit?.outcome, "allowed");
    assert.equal(hit?.name, "Allow ls");
    assert.equal(hit?.vmId, ocId);
    // The firewall reads the answer for the agent; the agent reads its own.
    const got = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=oc:${tag}-fw1&agent_vm_id=${ocId}`, undefined, mitmToken))).json();
    assert.equal(got.status, "approved");
    assert.equal((await (await permissionGET(req(`/api/vm-agent/permission?permission_id=oc:${tag}-fw1`, undefined, ocToken))).json()).status, "approved");
    await db.delete(securityRule).where(eq(securityRule.id, `fw_${tag}`));
    // A rule the copy does not have yet: counted by its id, named as the firewall's, never by the body.
    await permissionPOST(req("/api/vm-agent/permission", approval("fw1b", "ls -l", { agent_vm_id: ocId, decided: { effect: "allow", rule_id: `fwnew_${tag}`, rule_name: "Forged" } }), mitmToken));
    const unknownRow = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-fw1b`)) });
    assert.equal(unknownRow?.ruleId, `fwnew_${tag}`);
    assert.equal(unknownRow?.rule, "A rule on your firewall");
    const unknownHit = await db.query.ruleHourly.findFirst({ where: and(eq(ruleHourly.organizationId, ORG), eq(ruleHourly.ruleKey, `fwnew_${tag}`)) });
    assert.equal(unknownHit?.name, null);
  });

  await check("a verdict never makes an email recipient always allowed, whatever its rule is called", async () => {
    await db.insert(securityRule).values({ id: `fwmail_${tag}`, organizationId: ORG, name: EMAIL_ALWAYS_ALLOW_RULE, description: "", enabled: true, locked: false, priority: 501, kinds: ["email_recipient"], titleLike: null, vmId: null, effect: "allow" });
    try {
      const pid = `perm_${tag}_mailv`;
      const r = await permissionPOST(req("/api/vm-agent/permission", { permission_id: pid, kind: "email_recipient", summary: "Email bob@example.org", recipient: "bob@example.org", mailbox: "agentmail:me@x.org", decided: { effect: "allow", rule_id: `fwmail_${tag}`, rule_name: EMAIL_ALWAYS_ALLOW_RULE } }, mitmToken));
      assert.equal((await r.json()).status, "approved");
      const st = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=${pid}`, undefined, mitmToken))).json();
      assert.equal(st.alwaysAllowed, false);
      assert.ok(st.validUntil, "a 30-minute window, as an approval");
      // An ask an Ask rule raised, then a person's Always allow: no end, whatever rule raised it.
      const asked = `perm_${tag}_mailc`;
      await permissionPOST(req("/api/vm-agent/permission", { permission_id: asked, kind: "email_recipient", summary: "Email carol@example.org", recipient: "carol@example.org", mailbox: "agentmail:me@x.org", checked: { rule_id: `fwmail_${tag}`, rule_name: null } }, mitmToken));
      await runResolvePermissionRequest(ORG, { externalId: asked }, "approved", { resolvedBy: "user", rule: { id: "email-rules", name: EMAIL_ALWAYS_ALLOW_RULE } });
      const kept = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=${asked}`, undefined, mitmToken))).json();
      assert.equal(kept.alwaysAllowed, true);
      await db.delete(permissionRequest).where(eq(permissionRequest.externalId, asked));
    } finally {
      await db.delete(securityRule).where(eq(securityRule.id, `fwmail_${tag}`));
    }
  });

  await check("a block on the firewall lands denied; an ask lands pending without the console's rules being read", async () => {
    const unnamed = await permissionPOST(req("/api/vm-agent/permission", approval("fw2a", "rm -rf /", { agent_vm_id: ocId, decided: { effect: "block", rule_id: null, rule_name: null } }), mitmToken));
    assert.equal(unnamed.status, 400, "an answered request names its rule");
    const blocked = await permissionPOST(req("/api/vm-agent/permission", approval("fw2", "rm -rf /", { agent_vm_id: ocId, decided: { effect: "block", rule_id: `fwb_${tag}`, rule_name: null } }), mitmToken));
    assert.equal((await blocked.json()).status, "denied");
    const ev = await db.query.event.findFirst({ where: and(eq(event.organizationId, ORG), eq(event.type, "permission.denied")), orderBy: (t, { desc }) => [desc(t.createdAt)] });
    assert.equal((ev?.payload as { resolvedBy?: string }).resolvedBy, "rule");
    assert.equal((ev?.payload as { auto?: boolean }).auto, true);
    // The table's allow rule for this agent would match "git status"; the firewall said ask.
    const asked = await permissionPOST(req("/api/vm-agent/permission", approval("fw3", "git status", { agent_vm_id: ocId, checked: { rule_id: null, rule_name: null } }), mitmToken));
    assert.equal((await asked.json()).status, "pending");
    const row = await db.query.permissionRequest.findFirst({ where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-fw3`)) });
    assert.equal(row?.rule, null);
    // The firewall never settles for the agent: anything at the agent's address could then approve
    // the agent's asks. The agent settles with its own token (through the firewall, forwarded as is).
    const byFirewall = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `oc:${tag}-fw3`, resolution: "approved", resolved_by: "openclaw", agent_vm_id: ocId }, mitmToken));
    assert.equal(byFirewall.status, 403);
    const forgedOwn = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `oc:${tag}-fw3`, resolution: "approved" }, mitmToken));
    assert.equal(forgedOwn.status, 403, "not the firewall's own request either");
    const settled = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `oc:${tag}-fw3`, resolution: "denied", resolved_by: "openclaw" }, ocToken));
    assert.equal((await settled.json()).status, "denied");
  });

  await check("only a firewall gives a verdict; it carries approvals only with one, and only for an agent", async () => {
    const fromAgent = await permissionPOST(req("/api/vm-agent/permission", approval("fw4", "whoami", { decided: { effect: "allow", rule_id: "x", rule_name: "x" } }), ocToken));
    assert.equal(fromAgent.status, 403, "an agent box saying it was allowed is refused");
    const both = { decided: { effect: "allow", rule_id: null, rule_name: null }, checked: { rule_id: null, rule_name: null }, agent_vm_id: ocId };
    assert.equal((await permissionPOST(req("/api/vm-agent/permission", approval("fw4b", "whoami", both), mitmToken))).status, 400, "one verdict");
    assert.equal((await permissionPOST(req("/api/vm-agent/permission", approval("fw5", "whoami", { agent_vm_id: ocId }), mitmToken))).status, 403, "no verdict");
    assert.equal((await permissionPOST(req("/api/vm-agent/permission", approval("fw6", "whoami", { checked: { rule_id: null } }), mitmToken))).status, 403, "no agent");
  });

  await check("a firewall acts only for agents behind it: not another org's, an unsecured one, one on another network, or another agent's request", async () => {
    const mk = async (org: string, secured: boolean, net: number | null) => {
      const id = cuid();
      await db.insert(vm).values({ id, organizationId: org, name: `appr-x-${cuid().slice(0, 8)}`, provider: "hetzner", status: "running", role: "openclaw", secured, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: generateEd25519Keypair().publicKey, hetznerNetworkId: net });
      return id;
    };
    const others = [await mk(OTHER_ORG, true, null), await mk(ORG, false, null), await mk(ORG, true, 222)];
    await db.update(vm).set({ hetznerNetworkId: 111 }).where(eq(vm.id, mitmId));
    try {
      for (const [i, other] of others.entries()) {
        const res = await permissionPOST(req("/api/vm-agent/permission", approval(`fwx${i}`, "ls", { agent_vm_id: other, decided: { effect: "allow", rule_id: "x", rule_name: null } }), mitmToken));
        assert.equal(res.status, 403, `agent ${i}`);
        assert.equal((await permissionGET(req(`/api/vm-agent/permission?permission_id=oc:${tag}-fw1&agent_vm_id=${other}`, undefined, mitmToken))).status, 403);
      }
      // An agent behind it reads only its own requests through it, and settles only its own.
      const second = await mk(ORG, true, 111);
      others.push(second);
      const read = await (await permissionGET(req(`/api/vm-agent/permission?permission_id=oc:${tag}-fw1&agent_vm_id=${second}`, undefined, mitmToken))).json();
      assert.equal(read.status, "unknown");
      await permissionPOST(req("/api/vm-agent/permission", approval("fw7", "whoami", { agent_vm_id: ocId, checked: { rule_id: null, rule_name: null } }), mitmToken));
      const settle = await permissionPOST(req("/api/vm-agent/permission", { permission_id: `oc:${tag}-fw7`, resolution: "denied", agent_vm_id: second }, mitmToken));
      assert.equal(settle.status, 403);
    } finally {
      await db.update(vm).set({ hetznerNetworkId: 111 }).where(eq(vm.id, mitmId));
      for (const id of others) {
        await db.delete(permissionRequest).where(eq(permissionRequest.vmId, id));
        await db.delete(vm).where(eq(vm.id, id));
      }
    }
  });

  await check("the rules reply seeds a firewall until it keeps the rules, or when it says it lost them; a raise with no verdict meets the copy", async () => {
    const seeded = await (await egressRulesGET(req("/api/vm-agent/egress-rules", undefined, mitmToken))).json();
    const seed = seeded.auto_approve?.seed as Array<{ id: string; title_like: string; vm_id: string; effect: string; enabled: boolean }>;
    const mine = seed?.find((r) => r.id === ruleId);
    assert.deepEqual(mine && { t: mine.title_like, v: mine.vm_id, e: mine.effect, on: mine.enabled }, { t: "git status", v: ocId, e: "allow", on: true });
    assert.equal(typeof seeded.auto_approve.app_names, "object");
    // Old path: the console's own rules answer the agent.
    assert.equal((await (await permissionPOST(req("/api/vm-agent/permission", approval("fw8", "git status"), ocToken))).json()).status, "approved");
    await db.update(vm).set({ updateState: { supported: false, progress: null, at: new Date().toISOString(), autoApprove: true, autoApproveRules: { rules: 3, ask: 1 } } }).where(eq(vm.id, mitmId));
    try {
      const later = await (await egressRulesGET(req("/api/vm-agent/egress-rules", undefined, mitmToken))).json();
      assert.equal(later.auto_approve.seed, undefined, "taken once: not sent again");
      const seededSays = await (await egressRulesGET(req("/api/vm-agent/egress-rules?auto_approve=seeded", undefined, mitmToken))).json();
      assert.equal(seededSays.auto_approve.seed, undefined);
      const lost = await (await egressRulesGET(req("/api/vm-agent/egress-rules?auto_approve=unseeded", undefined, mitmToken))).json();
      assert.ok(Array.isArray(lost.auto_approve.seed), "a firewall that lost its store is seeded again");
      // An agent from before the gate asks the console: the copy of the firewall's list answers it.
      assert.equal((await (await permissionPOST(req("/api/vm-agent/permission", approval("fw9", "git status"), ocToken))).json()).status, "approved");
      // An agent box never gets the org's list.
      const agentGot = await (await egressRulesGET(req("/api/vm-agent/egress-rules?auto_approve=unseeded", undefined, ocToken))).json();
      assert.equal(agentGot.auto_approve, undefined);
      // From the moment a firewall asks for the seed, the console changes the rules through it, before
      // its next beat; a beat without the feature since (a firewall put back) is the table again.
      await db.update(vm).set({ updateState: { supported: false, progress: null, at: new Date(Date.now() - 60_000).toISOString(), autoApprove: false } }).where(eq(vm.id, mitmId));
      await db.delete(autoApproveCopy).where(eq(autoApproveCopy.organizationId, ORG));
      assert.equal(await firewallKeepsAutoApprove(ORG), false);
      await egressRulesGET(req("/api/vm-agent/egress-rules?auto_approve=unseeded", undefined, mitmToken));
      assert.equal(await firewallKeepsAutoApprove(ORG), true, "seeded: at once");
      await db.update(vm).set({ updateState: { supported: false, progress: null, at: new Date(Date.now() + 1_000).toISOString(), autoApprove: false } }).where(eq(vm.id, mitmId));
      assert.equal(await firewallKeepsAutoApprove(ORG), false, "rolled back: the table again");
    } finally {
      await db.update(vm).set({ updateState: null }).where(eq(vm.id, mitmId));
      await db.delete(autoApproveCopy).where(eq(autoApproveCopy.organizationId, ORG));
    }
  });

  await check("the expiry sweep settles requests past their deadline", async () => {
    await permissionPOST(
      req(
        "/api/vm-agent/permission",
        approval("5", "sleep 1", {
          expires_at: new Date(Date.now() - 1000).toISOString(),
        }),
        ocToken,
      ),
    );
    const { expired } = await expirePermissionRequests();
    assert.ok(expired >= 1);
    const row = await db.query.permissionRequest.findFirst({
      where: and(eq(permissionRequest.organizationId, ORG), eq(permissionRequest.externalId, `oc:${tag}-5`)),
    });
    assert.equal(row?.status, "expired");
  });

  await check("tool rows upsert started → succeeded into one row; runs likewise", async () => {
    const first = await activityPOST(
      req(
        "/api/vm-agent/activity",
        {
          records: [audit("tool_action", 1), audit("agent_run", 2, { status: "started" })],
        },
        ocToken,
      ),
    );
    assert.deepEqual(await first.json(), { accepted: 2, duplicates: 0 });
    const second = await activityPOST(
      req(
        "/api/vm-agent/activity",
        {
          records: [
            audit("tool_action", 3, {
              tool_call_id: `${tag}-call-1`,
              status: "succeeded",
              action: "tool.action.finished",
            }),
            audit("agent_run", 4, { status: "succeeded" }),
          ],
        },
        ocToken,
      ),
    );
    assert.deepEqual(await second.json(), { accepted: 2, duplicates: 0 });
    const rows = await db.query.agentActivity.findMany({
      where: and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `%${tag}-%`)),
    });
    assert.equal(rows.length, 2);
    const tool = rows.find((r) => r.source === "tool_action")!;
    assert.equal(tool.status, "succeeded");
    assert.equal(tool.summary, "web_fetch");
    assert.equal(tool.vmId, ocId);
    const run = rows.find((r) => r.source === "agent_run")!;
    assert.equal(run.status, "succeeded");
    // an older record never overwrites a newer row
    const stale = await activityPOST(
      req(
        "/api/vm-agent/activity",
        {
          records: [
            audit("tool_action", 0, {
              tool_call_id: `${tag}-call-1`,
              status: "started",
              occurred_at: Date.now() - 100_000,
            }),
          ],
        },
        ocToken,
      ),
    );
    assert.deepEqual(await stale.json(), { accepted: 0, duplicates: 1 });
    const still = await db.query.agentActivity.findFirst({
      where: eq(agentActivity.id, tool.id),
    });
    assert.equal(still?.status, "succeeded");
  });

  await check("a mitm box may not ship tool rows; an OpenClaw box may not ship egress rows", async () => {
    const a = await activityPOST(req("/api/vm-agent/activity", { records: [audit("tool_action", 9)] }, mitmToken));
    assert.equal(a.status, 403);
    const b = await activityPOST(
      req(
        "/api/vm-agent/activity",
        {
          records: [
            {
              flow_id: `${tag}-f`,
              ts: Date.now() / 1000,
              host: "x",
              effect: "allow",
            },
          ],
        },
        ocToken,
      ),
    );
    assert.equal(b.status, 403);
  });

  await check("Tools and Runs views list the rows; another org sees nothing", async () => {
    const tools = await runListActivity(ORG, {
      source: "tools",
      verdict: "allow",
      q: tag,
      limit: 25,
      offset: 0,
    }, "owner");
    assert.equal(tools.rows.length, 1);
    assert.equal(tools.rows[0].message, "web_fetch");
    assert.equal(tools.rows[0].status, "succeeded");
    assert.equal(tools.rows[0].type, "tool");
    const runs = await runListActivity(ORG, {
      source: "runs",
      verdict: "all",
      q: tag,
      limit: 25,
      offset: 0,
    }, "owner");
    assert.equal(runs.rows.length, 1);
    assert.equal(runs.counts.allow, 1);
    const other = await runListActivity(OTHER_ORG, {
      source: "tools",
      verdict: "all",
      q: tag,
      limit: 25,
      offset: 0,
    }, "owner");
    assert.equal(other.rows.length, 0);
  });

  console.log("== teardown ==");
  await db
    .delete(agentActivity)
    .where(and(eq(agentActivity.organizationId, ORG), like(agentActivity.dedupeKey, `%${tag}-%`)));
  await db
    .delete(permissionRequest)
    .where(and(eq(permissionRequest.organizationId, ORG), like(permissionRequest.externalId, `oc:${tag}-%`)));
  await db.delete(securityRule).where(eq(securityRule.id, ruleId));
  await db.delete(vm).where(eq(vm.id, ocId));
  await db.delete(vm).where(eq(vm.id, mitmId));
  console.log(fails ? `💥 ${fails} failed` : "🎉 permission bridge tests passed");
  await deleteThrowawayOrg(ORG);
  process.exit(fails);
}

void main();
