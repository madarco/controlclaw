/**
 * DB-backed tests for the matches per Security rule (docs/plans/rule-metrics.md): what the ingest
 * adds to `rule_hourly` for each type, that a batch sent twice counts once, the Auto approve count
 * when a request is created, the read with its names, and the prune.
 *
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(security)/lib/rule-metrics.e2e.test.ts"
 */
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, cuid, pool } from "@/lib/db";
import { createThrowawayOrg, deleteThrowawayOrg } from "@/lib/db/test-org";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { ruleHourly } from "@/lib/db/schema/activity";
import { egressRule } from "@/lib/db/schema/mitm";
import { securityRule } from "@/lib/db/schema/permissions";
import { generateEd25519Keypair, signJwt } from "@/app/(vm)/lib/crypto";
import { POST as activityPOST } from "@/app/(vm)/api/vm-agent/activity/route";
import { runCreatePermissionRequest } from "@/app/(requests)/lib/permission-request.server";
import { pruneRuleHourly, ruleActivity, ruleOverview } from "./rule-metrics.server";
import { countAutoApproveHits } from "./security-counts.server";
import { overviewFirewallRules } from "./rule-overview.server";
import { hourOf, rangeSince, topRules } from "./rule-metrics";
import { readRuleActivity } from "@/lib/mcp/agent-reads.server";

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
const fwId = cuid();
const agentA = cuid();
let org = "";

async function ship(records: unknown[]) {
  const token = await signJwt({ vmId: fwId }, keys.privateKey);
  const res = await activityPOST(
    new Request("http://x/api/vm-agent/activity", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ records }) }),
  );
  assert.equal(res.status, 200, await res.clone().text());
}

/** The rollup as `type key outcome` → count, for this organization. */
async function counts(): Promise<Record<string, number>> {
  const rows = await db.select().from(ruleHourly).where(eq(ruleHourly.organizationId, org));
  const out: Record<string, number> = {};
  for (const r of rows) out[`${r.ruleType} ${r.ruleKey} ${r.outcome}`] = (out[`${r.ruleType} ${r.ruleKey} ${r.outcome}`] ?? 0) + r.count;
  return out;
}

const now = () => Date.now() / 1000;
const egress = (over: Record<string, unknown>) => ({ flow_id: cuid(), ts: now() - 30, vm_id: agentA, host: "api.example.com", method: "GET", effect: "allow", status: 200, ...over });
const call = (over: Record<string, unknown>) => ({ source: "connector_call", id: cuid(), ts: now() - 30, vm_id: agentA, route: "mcp_proxy", service: "mcp:mcp.example.com", action_id: "delete_doc", decision: "blocked", by: "app_rule", rule: "No deletes", ...over });

async function main() {
  org = await createThrowawayOrg("rulemetrics");
  const box = { provider: "hetzner", secured: true, ramGb: 4, zone: "eu", serverType: "cx23", status: "running" } satisfies Partial<typeof vm.$inferInsert>;
  await db.insert(vm).values([
    { id: fwId, organizationId: org, name: `fw-${fwId.slice(0, 8)}`, role: "mitm", vmPublicKey: keys.publicKey, ...box },
    { id: agentA, organizationId: org, name: `ra-${agentA.slice(0, 6)}`, role: "openclaw", ...box },
  ]);
  const siteId = cuid();
  const legacyId = cuid();
  const goneId = cuid();
  await db.insert(egressRule).values([
    { id: siteId, organizationId: org, name: "No pastebins", matchDomain: "pastebin.example.com", effect: "block", priority: 10 },
    { id: legacyId, organizationId: org, name: "Docs", matchDomain: "docs.example.com", effect: "allow", priority: 20 },
  ]);
  const payId = cuid();
  await db.insert(securityRule).values({ id: payId, organizationId: org, name: "Small payments", kinds: ["payment"], titleLike: "small", effect: "allow", priority: 1 });

  console.log("rule metrics");

  await check("Websites: by id, by an old firewall's label, the default row; the firewall's own labels and a residential flow's later records are not counted", async () => {
    const batch = [
      egress({ host: "pastebin.example.com", effect: "block", rule: "No pastebins", rule_id: siteId }),
      egress({ host: "pastebin.example.com", effect: "block", rule: "No pastebins", rule_id: siteId }),
      egress({ host: "docs.example.com", rule: "Docs" }),
      egress({ host: "gone.example.com", rule: "Gone", rule_id: goneId }),
      egress({}),
      egress({ rule: "agent_update" }),
      egress({ flow_id: "res-1#1", effect: "residential", rule: "Docs", rule_id: legacyId }),
      // A firewall that sends ids labelled this flow itself: not the rule that shares the label.
      egress({ host: "docs.example.com", rule: "Docs", rule_id: null }),
    ];
    await ship(batch);
    await ship(batch); // sent again: counts once
    const c = await counts();
    assert.equal(c[`websites ${siteId} blocked`], 2);
    assert.equal(c[`websites ${legacyId} allowed`], 1, "the label matched to the rule; the #1 record not counted");
    assert.equal(c[`websites ${goneId} allowed`], 1);
    assert.equal(c["websites default allowed"], 1);
    assert.equal(Object.keys(c).filter((k) => k.includes("agent_update")).length, 0);
  });

  await check("Email: a send let through, a refused and an asked one, mail held back", async () => {
    await ship([
      egress({ host: "gmail.googleapis.com", method: "POST", email: "sent" }),
      egress({ host: "gmail.googleapis.com", method: "POST", email: "sent", status: 400 }),
      egress({ host: "gmail.googleapis.com", method: "POST", effect: "block", status: 403, rule: "email", email_reason: "not_allowed" }),
      egress({ host: "gmail.googleapis.com", method: "POST", effect: "require_permission", status: 451, rule: "email" }),
      egress({ host: "gmail.googleapis.com", method: "POST", effect: "block", status: 403, rule: "email", email_reason: "lookup_failed" }),
      { source: "email_held", id: cuid(), ts: now() - 30, direction: "in", provider: "gmail", reason: "not_allowed" },
    ]);
    const c = await counts();
    assert.equal(c["email out allowed"], 1, "a send the mail service refused is not counted as sent");
    assert.equal(c["email out blocked"], 1, "a refusal because the firewall failed is no rule's");
    assert.equal(c["email out asked"], 1);
    assert.equal(c["email in held"], 1);
  });

  await check("Messages: stop, hold and record by rule id, with the name; a Send and a failed check are not counted", async () => {
    const line = (action: string, rule = "cr-pay") => ({ source: "content_rule", id: cuid(), ts: now() - 30, rule, name: "Salaries and pay", channel: "telegram", direction: "out", action, vm_id: agentA });
    await ship([line("block"), line("hold"), line("log"), line("released"), line("block", "error")]);
    const c = await counts();
    assert.deepEqual([c["messages cr-pay blocked"], c["messages cr-pay held"], c["messages cr-pay recorded"]], [1, 1, 1]);
    assert.equal(c["messages error blocked"], undefined);
  });

  await check("Integrations: a call once, an ask repeated once, the run after it not again; the default; an old firewall by name", async () => {
    const askId = cuid();
    await ship([
      call({ rule_id: "ar-1" }),
      call({ id: askId, decision: "asked", rule_id: "ar-1" }),
      call({ decision: "allowed", by: "default", rule: null }),
      call({ rule: "Old rule" }),
      call({ decision: "held", by: "content_rule", rule: "cr-pay" }),
      call({ by: "gate", rule: "rules loading" }),
    ]);
    // The same ask again before anyone answered, then the approved run.
    await ship([call({ id: askId, decision: "asked", rule_id: "ar-1" }), call({ decision: "allowed", rule_id: "ar-1", follows: askId, run_id: cuid() })]);
    // A batch sent again while the first is still being stored: still once.
    const twice = [call({ rule_id: "ar-2", rule: "Twice" })];
    await Promise.all([ship(twice), ship(twice)]);
    // The same rule from an older firewall, by name only.
    await ship([call({ rule: "No deletes" })]);
    // Asked and approved before the firewall shipped: the ask line and its run in one batch. The ask
    // counts once, and its line arriving again later does not count it again.
    const quick = cuid();
    const quickAsk = call({ id: quick, decision: "asked", rule_id: "ar-3", rule: "Quick" });
    await ship([quickAsk, call({ decision: "allowed", rule_id: "ar-3", rule: "Quick", follows: quick, run_id: cuid() })]);
    await ship([quickAsk]);
    const c = await counts();
    assert.equal(c["apps ar-1 blocked"], 1);
    assert.equal(c["apps ar-1 asked"], 1);
    assert.equal(c["apps ar-1 allowed"], undefined, "the run that followed the ask is the same call");
    assert.equal(c["apps default allowed"], 1);
    assert.equal(c["apps name:Old rule blocked"], 1);
    assert.equal(c["apps ar-2 blocked"], 1, "sent twice at once, counted once");
    assert.equal(c["apps ar-3 asked"], 1, "an ask approved within one batch is counted, once");
    assert.equal(c["apps ar-3 allowed"], undefined);
    assert.equal(Object.keys(c).filter((k) => k.startsWith("apps cr-pay") || k.includes("rules loading")).length, 0);
  });

  await check("Auto approve: the rule that answered by id, the rest as Every other request; an integration ask is not theirs", async () => {
    await runCreatePermissionRequest(org, { vmId: agentA, kind: "payment", title: "A small payment", externalId: "p1" });
    await runCreatePermissionRequest(org, { vmId: agentA, kind: "payment", title: "A small payment", externalId: "p1" }); // a retry
    await runCreatePermissionRequest(org, { vmId: agentA, kind: "exec", title: "rm -rf" });
    await runCreatePermissionRequest(org, { vmId: agentA, kind: "app_call", title: "APP github delete" });
    const c = await counts();
    assert.equal(c[`auto ${payId} allowed`], 1);
    assert.equal(c["auto default asked"], 1);
    // Renamed: the count stays with the rule.
    await db.update(securityRule).set({ name: "Payments under 10" }).where(eq(securityRule.id, payId));
    assert.deepEqual(await countAutoApproveHits(org), { "Payments under 10": 1 });
  });

  await check("the read: names from the tables and the records, deleted rules, the grey rows, and the Firewall page's top six", async () => {
    const items = await ruleActivity(org, "7d");
    const by = (type: string, key: string) => items.find((i) => i.type === type && i.key === key)!;
    assert.equal(by("websites", siteId).name, "No pastebins");
    assert.equal(by("websites", siteId).counts.blocked, 2);
    assert.equal(by("websites", goneId).deleted, true);
    assert.equal(by("websites", "default").name, "Every other site");
    assert.equal(by("websites", "default").builtin, true);
    assert.equal(by("messages", "cr-pay").name, "Salaries and pay");
    assert.equal(by("messages", "cr-pay").total, 3);
    assert.equal(by("apps", "name:Old rule").ruleId, null);
    assert.equal(by("apps", "name:Old rule").name, "Old rule");
    // Counted by name before and by id since: one rule.
    assert.equal(by("apps", "name:No deletes"), undefined);
    assert.deepEqual([by("apps", "ar-1").name, by("apps", "ar-1").counts.blocked, by("apps", "ar-1").counts.asked], ["No deletes", 2, 1]);
    // One agent's counts.
    assert.ok((await ruleActivity(org, "7d", new Date(), agentA)).length > 0);
    assert.deepEqual(await ruleActivity(org, "7d", new Date(), "vm-of-nobody"), []);
    // The agents' MCP: the calling agent's own matches, no Messages rules.
    const mine = await readRuleActivity({ id: agentA, organizationId: org } as Parameters<typeof readRuleActivity>[0], "7d");
    assert.ok(mine.items.length > 0 && mine.items.every((i) => i.type !== "messages"));
    const other = await readRuleActivity({ id: "vm-of-nobody", organizationId: org } as Parameters<typeof readRuleActivity>[0], "7d");
    assert.deepEqual(other.items, [], "another agent sees none of these");
    assert.equal(by("auto", payId).name, "Payments under 10");
    assert.equal(by("email", "in").name, "Everyone else, incoming");
    assert.ok(new Date(by("messages", "cr-pay").lastAt).getTime() > Date.now() - 120_000);
    const top = topRules(items, "active");
    assert.equal(top.length, 6);
    assert.ok(top.filter((i) => i.builtin).length <= 2);
    assert.deepEqual(await ruleActivity(org, "24h", new Date(Date.now() + 3 * 86_400_000)), [], "nothing in a later day's 24 hours");
  });

  await check("the Firewall page's read: the same counts, what each rule does, a sparkline per rule in the right bar", async () => {
    const now = new Date();
    const [plain, overview] = await Promise.all([ruleActivity(org, "24h", now), ruleOverview(org, "24h", now)]);
    assert.equal(overview.length, plain.length);
    const by = (type: string, key: string) => overview.find((i) => i.type === type && i.key === key)!;
    for (const i of overview) {
      assert.equal(i.series.length, 24);
      assert.equal(i.series.reduce((a, b) => a + b, 0), i.total, `${i.type}:${i.key} bars add up to its total`);
    }
    // Everything above was counted this hour: the last bar.
    assert.equal(by("websites", siteId).series[23], by("websites", siteId).total);
    assert.equal(by("websites", siteId).detail, "Blocks pastebin.example.com");
    assert.equal(by("websites", "default").detail?.length ? true : false, true);
    assert.equal(by("email", "in").detail, "Holds back mail from senders not on your list");
    assert.match(by("auto", payId).detail ?? "", /^Approves/);
    assert.equal(by("messages", "cr-pay").detail, null, "a Messages rule is described by the page, from the firewall");
    // The name-keyed Integrations counts fold into the rule, bars included.
    assert.equal(by("apps", "ar-1").series.reduce((a, b) => a + b, 0), by("apps", "ar-1").total);
    // A match three days ago lands in its own 7-hour bar of the 7 days.
    const then = new Date(now.getTime() - 72 * 3_600_000);
    await db.insert(ruleHourly).values({ organizationId: org, vmId: agentA, hour: hourOf(then), ruleType: "websites", ruleKey: siteId, outcome: "blocked", count: 4, lastAt: then });
    const week = (await ruleOverview(org, "7d", now)).find((i) => i.type === "websites" && i.key === siteId)!;
    const bar = Math.floor((hourOf(then).getTime() - rangeSince("7d", now).getTime()) / (7 * 3_600_000));
    assert.equal(week.series[bar], 4);
    assert.equal(week.series[23], by("websites", siteId).total);
  });

  await check("the firewall's rules for the Firewall page: a firewall that is not up is asked nothing", async () => {
    const before = await db.select({ id: firewallCommand.id }).from(firewallCommand).where(eq(firewallCommand.organizationId, org));
    const res = await overviewFirewallRules({ organizationId: org, userId: "u-test", memberRole: "owner" }, true);
    assert.deepEqual(res, { running: false, apps: null, content: null });
    const after = await db.select({ id: firewallCommand.id }).from(firewallCommand).where(eq(firewallCommand.organizationId, org));
    assert.equal(after.length, before.length, "no command queued");
  });

  await check("the prune leaves 13 months", async () => {
    const old = new Date(Date.UTC(2024, 0, 1));
    await db.insert(ruleHourly).values({ organizationId: org, vmId: "", hour: old, ruleType: "websites", ruleKey: "default", outcome: "allowed", count: 5, lastAt: old });
    await pruneRuleHourly();
    const left = await db.select().from(ruleHourly).where(eq(ruleHourly.organizationId, org));
    assert.ok(left.length > 0 && left.every((r) => r.hour > old));
  });

  await deleteThrowawayOrg(org);
  await pool.end();
  if (fails) {
    console.log(`\n${fails} failed`);
    process.exit(1);
  }
}

void main().catch(async (e) => {
  console.error(e);
  if (org) await deleteThrowawayOrg(org).catch(() => {});
  process.exit(1);
});
