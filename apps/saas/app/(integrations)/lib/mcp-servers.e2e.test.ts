/**
 * DB-backed test for the organization's MCP servers, control-plane side (docs/plans/mcp-servers.md):
 * proposals carry the credential only in their encrypted part, the firewall's answers settle the
 * rows, the OAuth callback is routed to the right firewall and only for that organization, and the
 * firewall's own list brings the rows in line (a server a template gave).
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(integrations)/lib/mcp-servers.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db, cuid } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { firewallCommand, vm, type VmAccessState } from "@/lib/db/schema/vm";
import { mcpServer, mcpServerAssignment, mcpServerChange } from "@/lib/db/schema/mcp-servers";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import {
  onMcpServerCommandResult,
  runAddMcpServer,
  runAssignMcpServer,
  runListAgentMcpServers,
  runListMcpServers,
  runMcpOauthCallback,
  runReadMcpServers,
  runRemoveMcpServer,
} from "./mcp-servers.server";

let ORG = "";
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

const mitmId = cuid();
const ocId = cuid();
const tag = cuid().slice(0, 8);
const KEY = `Bearer key-${tag}-do-not-store`;
const actor = { userId: "test-user", memberRole: "owner" };

const commands = () => db.query.firewallCommand.findMany({ where: eq(firewallCommand.mitmVmId, mitmId) });
const lastCommand = async (action: string) => (await commands()).filter((c) => c.action === action).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
/** The firewall answering a command, as its heartbeat would. */
async function answer(action: string, result: Record<string, unknown>) {
  const box = (await db.query.vm.findFirst({ where: eq(vm.id, mitmId) }))!;
  const row = await lastCommand(action);
  await db.update(firewallCommand).set({ result: result as never }).where(eq(firewallCommand.id, row.id));
  await onMcpServerCommandResult(box, { ...row, result: result as never });
}

async function main() {
  ORG = await createThrowawayOrg("mcp-servers");
  await db.insert(vm).values([
    {
      id: mitmId,
      organizationId: ORG,
      name: `mitm-mcp-${tag}`,
      provider: "hetzner",
      status: "running",
      role: "mitm",
      secured: true,
      ramGb: 4,
      zone: "eu",
      serverType: "cx23",
      vmPublicKey: generateEd25519Keypair().publicKey,
      lastSeenAt: new Date(),
      access: { mcpServers: true, at: new Date().toISOString() } as unknown as VmAccessState,
    },
    { id: ocId, organizationId: ORG, name: `mcp-bot-${tag}`, provider: "hetzner", status: "running", role: "openclaw", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", vmPublicKey: generateEd25519Keypair().publicKey },
  ]);

  let serverId = "";
  await check("adding a header server: the key rides only the encrypted part, and the rows wait for the firewall", async () => {
    const { changeId } = await runAddMcpServer(ORG, actor, { name: "docs", url: "https://mcp.docs.example.com/mcp", auth: "header", headerName: "Authorization", headerValue: KEY, vmIds: [ocId] });
    const cmd = await lastCommand("mcpservers.propose");
    assert.equal(JSON.stringify(cmd.payload).includes(KEY), false, "not in the plain part");
    assert.ok(cmd.payloadCiphertext, "the encrypted part is there");
    assert.equal(cmd.payload.changeId, changeId);
    assert.deepEqual([cmd.payload.kind, cmd.payload.name, cmd.payload.auth, cmd.payload.headerName], ["add", "docs", "header", "Authorization"]);
    const s = (await db.query.mcpServer.findFirst({ where: and(eq(mcpServer.organizationId, ORG), eq(mcpServer.name, "docs")) }))!;
    serverId = s.id;
    assert.equal(s.state, "pending");
    await assert.rejects(runAddMcpServer(ORG, actor, { name: "other", url: "https://x.example.com/mcp", auth: "none", vmIds: [] }), /in progress/);
    await assert.rejects(runRemoveMcpServer(ORG, actor, serverId), /still being added/, "an add in flight is cancelled first, or its answer would bring the server back");
  });

  await check("the firewall's answer settles the server, its tools and the agent", async () => {
    await answer("mcpservers.propose", {
      ok: true,
      status: "applied",
      data: { tofu: true, summary: "Add the MCP server docs (mcp.docs.example.com) and give it to x", applied: [ocId], failed: [], server: { name: "docs", state: "active", serverName: "Docs", toolsAt: new Date().toISOString(), tools: [{ name: "search", description: "Search the docs", annotations: { readOnlyHint: true }, inputSchema: { huge: true } }] } },
    });
    const view = await runListMcpServers(ORG, "owner");
    const s = view.servers.find((x) => x.id === serverId)!;
    assert.equal(s.state, "active");
    assert.equal(s.serverName, "Docs");
    assert.deepEqual(s.tools, [{ name: "search", title: null, description: "Search the docs", annotations: { readOnlyHint: true } }], "metadata only: no schema kept");
    assert.deepEqual(s.agents.map((a) => [a.vmId, a.state]), [[ocId, "active"]]);
    assert.equal(view.pending, null);
    const agent = await runListAgentMcpServers(ORG, ocId, "owner");
    assert.equal(agent.servers.find((x) => x.id === serverId)?.assigned, true);
    assert.ok(agent.recent.some((c) => c.kind === "add" && c.serverId === serverId), "the add that gave this agent the server is in its history");
  });

  await check("taking it away waits for the firewall, then the row goes", async () => {
    await runAssignMcpServer(ORG, actor, { serverId, vmId: ocId, on: false });
    const cmd = await lastCommand("mcpservers.propose");
    assert.deepEqual([cmd.payload.kind, (cmd.payload.agents as Array<{ vmId: string }>)[0]?.vmId], ["unassign", ocId]);
    await answer("mcpservers.propose", { ok: true, status: "applied", data: { tofu: false, name: "docs", vmId: ocId, assigned: false, applied: [ocId], failed: [] } });
    const row = await db.query.mcpServerAssignment.findFirst({ where: and(eq(mcpServerAssignment.serverId, serverId), eq(mcpServerAssignment.vmId, ocId)) });
    assert.equal(row?.state, "removed");
  });

  await check("a push after a box came up does not settle a row still waiting for its own code", async () => {
    await runAssignMcpServer(ORG, actor, { serverId, vmId: ocId, on: true });
    await answer("mcpservers.propose", { ok: true, status: "awaiting_code", data: { sentVia: "telegram:x", attemptsLeft: 5, expiresAt: new Date(Date.now() + 600_000).toISOString() } });
    await db.insert(firewallCommand).values({ id: cuid(), organizationId: ORG, mitmVmId: mitmId, action: "mcpservers.push", payload: { vmId: ocId } });
    await answer("mcpservers.push", { ok: true, status: "applied", data: { vmId: ocId, servers: [], applied: [ocId], failed: [] } });
    const row = await db.query.mcpServerAssignment.findFirst({ where: and(eq(mcpServerAssignment.serverId, serverId), eq(mcpServerAssignment.vmId, ocId)) });
    assert.equal(row?.state, "pending");
    const pending = (await runListMcpServers(ORG, "owner")).pending!;
    await (await import("./mcp-servers.server")).runCancelMcpServerChange(ORG, actor, pending.id);
  });

  await check("the firewall's own list: a server a template gave shows on the agent", async () => {
    await runReadMcpServers(ORG, actor);
    await answer("mcpservers.read", { ok: true, status: "done", data: { servers: [{ name: "docs", state: "active", agents: [ocId, "vm-of-another-org"], tools: [] }] } });
    const rows = await db.query.mcpServerAssignment.findMany({ where: eq(mcpServerAssignment.serverId, serverId) });
    assert.deepEqual(rows.map((r) => [r.vmId, r.state]), [[ocId, "active"]], "only this organization's agents");
  });

  await check("a server the firewall holds and the console lost is listed again", async () => {
    await runReadMcpServers(ORG, actor);
    await answer("mcpservers.read", { ok: true, status: "done", data: { servers: [{ name: "docs", state: "active", agents: [ocId], tools: [] }, { name: "lost", url: "https://mcp.lost.example.com/mcp", auth: "header", headerName: "X-Key", state: "active", agents: [], tools: [] }] } });
    const lost = (await runListMcpServers(ORG, "owner")).servers.find((x) => x.name === "lost");
    assert.deepEqual([lost?.state, lost?.auth, lost?.headerName], ["active", "header", "X-Key"]);
  });

  await check("OAuth: the sign-in link comes back, and the callback goes to this firewall for this organization only", async () => {
    const { changeId } = await runAddMcpServer(ORG, actor, { name: "notes", url: "https://mcp.notes.example.com/mcp", auth: "oauth", vmIds: [] });
    await answer("mcpservers.propose", { ok: true, status: "awaiting_authorization", data: { authorizationUrl: "https://auth.notes.example.com/authorize?state=st-1", state: `st-${tag}` } });
    const change = (await db.query.mcpServerChange.findFirst({ where: eq(mcpServerChange.id, changeId) }))!;
    assert.equal(change.status, "awaiting_authorization");
    assert.ok(change.oauthStartedAt, "the sign-in's time is kept apart from the change's");
    const stranger = await runMcpOauthCallback({ state: `st-${tag}`, code: "the-code", error: null }, { organizationId: "another-org", userId: "x", memberRole: "owner" });
    assert.equal(stranger.ok, false);
    const member = await runMcpOauthCallback({ state: `st-${tag}`, code: "the-code", error: null }, { organizationId: ORG, userId: "x", memberRole: "member" });
    assert.equal(member.ok, false, "a member who may not manage integrations cannot finish it");
    const ok = await runMcpOauthCallback({ state: `st-${tag}`, code: "the-code", error: null }, { organizationId: ORG, userId: "x", memberRole: "owner" });
    assert.deepEqual([ok.ok, ok.changeId], [true, changeId]);
    const cb = await lastCommand("mcpservers.callback");
    assert.equal(JSON.stringify(cb.payload).includes("the-code"), false, "the code rides the encrypted part");
    assert.equal((await runMcpOauthCallback({ state: "unknown-state", code: "x", error: null }, null)).changeId, null);
  });

  await check("no table holds the key", async () => {
    const dump = JSON.stringify([
      await db.query.mcpServer.findMany({ where: eq(mcpServer.organizationId, ORG) }),
      await db.query.mcpServerAssignment.findMany({ where: eq(mcpServerAssignment.organizationId, ORG) }),
      await db.query.mcpServerChange.findMany({ where: eq(mcpServerChange.organizationId, ORG) }),
      (await commands()).map((c) => ({ ...c, payloadCiphertext: null })),
    ]);
    assert.equal(dump.includes(KEY), false);
  });
}

main()
  .catch((e) => {
    fails++;
    console.error(e);
  })
  .finally(async () => {
    if (ORG) await deleteThrowawayOrg(ORG).catch((e) => console.error("cleanup", e));
    console.log(fails ? `\n${fails} failed` : "\nall passed");
    process.exit(fails ? 1 : 0);
  });
