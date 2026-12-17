/**
 * DB-backed test for the Auto approve rules where the firewall keeps them
 * (docs/features/security-rules.md#auto-approve-rules): the console's procedures and the MCP tools
 * read and change them through the firewall, a change that lets more through waits for its code,
 * Always allow proposes the rule first, and an older firewall keeps the table. The firewall is stood
 * in for: it answers `autoapprove.*` commands from a list in memory.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(security)/lib/auto-approve-rules.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { and, eq, isNull, like, sql } from "drizzle-orm";
import { createRouterClient } from "@orpc/server";
import { cuid, db } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { member, user } from "@/lib/db/schema/auth";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { autoApproveCopy, permissionRequest, securityRule } from "@/lib/db/schema/permissions";
import { generateEd25519Keypair } from "@/app/(vm)/lib/crypto";
import { router } from "@/lib/orpc.router";
import { catalog } from "@/lib/tools/catalog";
import { callTool } from "@/lib/tools/catalog-tool";
import type { AutoApproveChange, AutoApproveRule } from "@controlclaw/console-ui/lib/auto-approve-schema";
import { mirror, onAutoApproveCommandResult, refreshAutoApproveCopy } from "./auto-approve-rules.server";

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

const FW = cuid();
const AGENT = cuid();
const OWNER = `test-autofw-owner-${cuid().slice(0, 8)}`;
let ORG = "";
const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23" } as const;
const principal = () => ({ kind: "user" as const, userId: OWNER, organizationId: ORG, memberRole: "owner" as const, teamIds: [], scopes: [], clientId: "test" });
const rpc = () => createRouterClient(router, { context: { headers: new Headers(), principal: principal() } });
async function tool(name: string, input: Record<string, unknown> = {}) {
  const found = catalog.find((t) => t.name === name);
  assert.ok(found, `no tool ${name}`);
  return (await callTool(found, rpc(), found.input.parse(input), { memberRole: "owner", organizationId: ORG })) as Record<string, any>;
}

/** The firewall: its rules, and a change held for the code `424242`. Widening is "Allow, new or newly". */
let rules: AutoApproveRule[] = [];
/** Which list the firewall holds: higher after every change. */
let version = 1000;
const held = new Map<string, AutoApproveChange>();
let answering = true;
function apply(change: AutoApproveChange) {
  version += 1;
  if (change.op === "delete") rules = rules.filter((r) => r.id !== change.id);
  else if (change.op === "move") {
    const r = rules.find((x) => x.id === change.id)!;
    rules = rules.filter((x) => x.id !== change.id);
    rules.splice(change.to, 0, r);
  } else if (rules.some((r) => r.id === change.rule.id)) rules = rules.map((r) => (r.id === change.rule.id ? change.rule : r));
  else rules.splice(change.at ?? rules.length, 0, change.rule);
}
function widens(change: AutoApproveChange) {
  if (change.op !== "put" || change.rule.effect !== "allow" || !change.rule.enabled) return false;
  const old = rules.find((r) => r.id === change.rule.id);
  return !old || old.effect !== "allow" || !old.enabled;
}
async function firewallTick() {
  if (!answering) return;
  const open = await db.select().from(firewallCommand).where(and(eq(firewallCommand.mitmVmId, FW), isNull(firewallCommand.result), like(firewallCommand.action, "autoapprove.%")));
  for (const row of open) {
    const payload = row.payload as { changeId?: string; change?: AutoApproveChange };
    let result: Record<string, unknown>;
    if (row.action === "autoapprove.read") result = { ok: true, status: "read", message: "", data: { rules, version } };
    else if (row.action === "autoapprove.propose") {
      if (widens(payload.change!)) {
        held.set(payload.changeId!, payload.change!);
        result = { ok: true, status: "awaiting_code", message: "", data: { changeId: payload.changeId, sentVia: "dev:424242", attemptsLeft: 5 } };
      } else {
        apply(payload.change!);
        result = { ok: true, status: "applied", message: "", data: { rules, version } };
      }
    } else if (row.action === "autoapprove.confirm") {
      apply(held.get(payload.changeId!)!);
      held.delete(payload.changeId!);
      result = { ok: true, status: "applied", message: "", data: { rules, version } };
    } else result = { ok: true, status: "cancelled", message: "", data: {} };
    await db.update(firewallCommand).set({ status: "done", result: result as never }).where(eq(firewallCommand.id, row.id));
  }
}

async function main() {
  ORG = await createThrowawayOrg("autofw");
  await db.insert(user).values({ id: OWNER, name: "Owner", email: `${OWNER}@example.com` });
  await db.insert(member).values({ id: cuid(), organizationId: ORG, userId: OWNER, role: "owner", createdAt: new Date() });
  await db.insert(vm).values([
    { id: FW, organizationId: ORG, name: `mitm-autofw-${FW.slice(0, 6)}`, status: "running", role: "mitm", privateIp: "10.0.0.2", vmPublicKey: generateEd25519Keypair().publicKey, lastSeenAt: new Date(), updateState: { supported: true, progress: null, at: new Date().toISOString() }, ...box },
    { id: AGENT, organizationId: ORG, name: `autofw-${AGENT.slice(0, 6)}`, status: "running", role: "openclaw", privateIp: "10.0.0.3", vmPublicKey: generateEd25519Keypair().publicKey, ...box },
  ]);
  const ticker = setInterval(() => void firewallTick().catch((e) => console.error(e)), 150);
  const keeps = (on: boolean) => db.update(vm).set({ updateState: { supported: true, progress: null, at: new Date().toISOString(), autoApprove: on } }).where(eq(vm.id, FW));

  try {
    await check("an older firewall: the table, as before", async () => {
      const made = await rpc().security.createSecurityRule({ name: "Ask curl", effect: "ask", kinds: ["exec"], titleLike: "curl" });
      assert.equal(made.status, undefined);
      assert.equal((await db.select().from(securityRule).where(eq(securityRule.organizationId, ORG))).length, 1);
      assert.equal((await tool("security_list_rules")).length ?? (await rpc().security.listSecurityRules()).length, 1);
    });

    await keeps(true);

    await check("a firewall that keeps them: the list is its own, not the table", async () => {
      rules = [{ id: "fw1", name: "Block rm", description: "", kinds: ["exec"], title_like: "rm -rf", title_match: "contains", vm_id: null, effect: "block", enabled: true }];
      const list = await rpc().security.listSecurityRules();
      assert.deepEqual(list.map((r) => [r.id, r.priority, r.effect]), [["fw1", 0, "block"]]);
    });

    await check("a new Ask rule applies at once, last in the list; the table becomes a copy of the firewall's list", async () => {
      const made = await rpc().security.createSecurityRule({ name: "Ask curl", effect: "ask", kinds: ["exec"], titleLike: "curl", vmId: AGENT });
      assert.equal(made.status, "applied");
      assert.deepEqual(rules.map((r) => r.name), ["Block rm", "Ask curl"]);
      assert.equal(rules[1]!.vm_id, AGENT);
      // The copy older vm-agents are answered from: the firewall's rules in its order, the table's own gone.
      const copy = await db.select().from(securityRule).where(eq(securityRule.organizationId, ORG)).orderBy(securityRule.priority);
      assert.deepEqual(copy.map((r) => [r.name, r.effect, r.vmId]), [["Block rm", "block", null], ["Ask curl", "ask", AGENT]]);
    });

    await check("priority is the position on the firewall: a Block made with 0 goes first; a move is its own change", async () => {
      const made = await tool("security_create_rule", { name: "Block sudo", effect: "block", kinds: ["exec"], titleLike: "sudo", priority: 0 });
      assert.equal(made.status, "applied");
      assert.equal(rules[0]!.name, "Block sudo");
      const id = rules[0]!.id;
      await assert.rejects(rpc().security.updateSecurityRule({ id, priority: 2, name: "Block sudo now" }), /position on its own/);
      const moved = await rpc().security.updateSecurityRule({ id, priority: 2 });
      assert.equal(moved.status, "applied");
      assert.equal(rules.findIndex((r) => r.id === id), 2);
      await rpc().security.deleteSecurityRule({ id });
    });

    await check("the copy follows the firewall's versions: an older list never comes back", async () => {
      const copied = async () => (await db.select().from(securityRule).where(eq(securityRule.organizationId, ORG))).map((r) => r.id).sort();
      // The status of the oldest change the firewall applied, read again now: its list is older.
      const oldest = await db.query.firewallCommand.findFirst({
        where: and(eq(firewallCommand.mitmVmId, FW), eq(firewallCommand.action, "autoapprove.propose"), sql`${firewallCommand.result}->>'status' = 'applied'`),
        orderBy: (t, { asc }) => [asc(t.createdAt)],
      });
      assert.ok(oldest);
      const before = await copied();
      apply({ op: "delete", id: rules[0]!.id });
      await rpc().security.listSecurityRules();
      const now = await copied();
      assert.notDeepEqual(now, before, "the newer list is copied");
      await rpc().autoApprove.status({ changeId: oldest.id });
      assert.deepEqual(await copied(), now, "an old change's list does not bring a deleted rule back");
      // A read answered with an older list, arriving after the newer one, changes nothing.
      await mirror(ORG, { rules: [{ id: "ghost", name: "Ghost", description: "", kinds: [], title_like: null, title_match: "contains", vm_id: null, effect: "allow", enabled: true }], version: version - 5 });
      assert.deepEqual(await copied(), now);
      // A list with no version is never copied.
      await mirror(ORG, { rules: [] });
      assert.deepEqual(await copied(), now);
    });

    await check("a beat with a newer version reads the list again, once; its answer reaches the copy without a poller", async () => {
      const copy = await db.query.autoApproveCopy.findFirst({ where: eq(autoApproveCopy.organizationId, ORG) });
      answering = false;
      try {
        assert.equal(await refreshAutoApproveCopy({ id: FW, organizationId: ORG }, (copy?.version ?? 0) + 7), true);
        assert.equal(await refreshAutoApproveCopy({ id: FW, organizationId: ORG }, (copy?.version ?? 0) + 8), false, "one read at a time");
        assert.equal(await refreshAutoApproveCopy({ id: FW, organizationId: ORG }, copy?.version ?? 0), false, "not when the copy is as new");
      } finally {
        answering = true;
      }
      // The firewall's answer, as the beat stores it: copied by the results hook.
      apply({ op: "put", rule: { id: "fromfw", name: "Made on the firewall", description: "", kinds: ["exec"], title_like: "uptime", title_match: "exact", vm_id: null, effect: "ask", enabled: true } });
      await onAutoApproveCommandResult({ organizationId: ORG }, { action: "autoapprove.read", result: { ok: true, status: "read", message: "", data: { rules, version } } as never });
      assert.ok((await db.select().from(securityRule).where(eq(securityRule.id, "fromfw"))).length === 1);
    });

    await check("switching it to Allow waits for the code; change_confirm with area auto applies it", async () => {
      const id = rules[1]!.id;
      const cycled = await tool("security_cycle_rule", { id });
      assert.equal(cycled.status, "applied");
      assert.equal(rules.find((r) => r.id === id)!.effect, "block", "ask → block only narrows");
      const allowed = await tool("security_cycle_rule", { id });
      assert.equal(allowed.status, "awaiting_code");
      assert.ok(allowed.changeId);
      assert.equal(rules.find((r) => r.id === id)!.effect, "block", "not in force before the code");
      await tool("change_confirm", { area: "auto", changeId: allowed.changeId, code: "424242" });
      for (let i = 0; i < 150 && rules.find((r) => r.id === id)!.effect !== "allow"; i++) await new Promise((r) => setTimeout(r, 200));
      assert.equal(rules.find((r) => r.id === id)!.effect, "allow");
    });

    await check("update and delete go to the firewall; an unknown id is not found", async () => {
      const id = rules[0]!.id;
      const off = await rpc().security.updateSecurityRule({ id, enabled: false });
      assert.deepEqual([off.status, off.enabled], ["applied", false]);
      await rpc().security.deleteSecurityRule({ id });
      assert.equal(rules.some((r) => r.id === id), false);
      await assert.rejects(rpc().security.deleteSecurityRule({ id: "nope" }), /not found/i);
    });

    await check("Always allow: the rule is proposed first, exact, for the agent, first in the list; the request waits", async () => {
      const [req] = await db.insert(permissionRequest).values({ id: cuid(), organizationId: ORG, vmId: AGENT, kind: "exec", title: "git status --short", detail: [], status: "pending", externalId: `oc:${cuid()}` }).returning();
      await assert.rejects(rpc().requests.approveAlways({ id: req!.id }), /needs its code/);
      const { changeId } = await rpc().requests.alwaysAllowRule({ id: req!.id });
      for (let i = 0; i < 150 && !held.size; i++) await new Promise((r) => setTimeout(r, 200));
      const proposed = [...held.values()][0] as Extract<AutoApproveChange, { op: "put" }>;
      assert.deepEqual([proposed.at, proposed.rule.kinds, proposed.rule.title_like, proposed.rule.title_match, proposed.rule.vm_id, proposed.rule.effect], [0, ["exec"], "git status --short", "exact", AGENT, "allow"]);
      // The Security tab picks the waiting change up.
      const waiting = await rpc().autoApprove.waiting();
      assert.equal(waiting?.changeId, changeId);
      assert.equal((await db.select().from(permissionRequest).where(eq(permissionRequest.id, req!.id)))[0]?.status, "pending");
    });

    await check("the firewall down: reading fails with the reason", async () => {
      answering = false;
      await assert.rejects(rpc().autoApprove.get(), /didn’t answer/);
      answering = true;
    });
  } finally {
    clearInterval(ticker);
    await deleteThrowawayOrg(ORG);
    await db.delete(user).where(eq(user.id, OWNER));
  }
  console.log(fails ? `\n${fails} failed` : "\nall passed");
  process.exit(fails ? 1 : 0);
}

void main();
