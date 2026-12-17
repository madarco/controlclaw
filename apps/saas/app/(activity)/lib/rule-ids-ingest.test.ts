/**
 * What the firewall ships for the per-rule counts (docs/plans/rule-metrics.md): the rule's id on
 * Websites and Integrations records, the name on Messages records, a send the email rules let
 * through, and incoming mail they held back. Old records without them still parse.
 *
 * Run: npx tsx "app/(activity)/lib/rule-ids-ingest.test.ts"
 */
import assert from "node:assert/strict";
import { SOURCE_TO_ACTIVITY_SOURCES } from "./activity.schema";
import { parseActivityRecord, SOURCES_BY_ROLE } from "./activity-ingest.schema";
import { deriveNetworkRow } from "./derive";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};
const parse = (raw: Record<string, unknown>) => {
  const r = parseActivityRecord(raw, 0);
  assert.ok(r.ok, JSON.stringify(r));
  return r.record as Record<string, unknown>;
};

const egress = { flow_id: "f1", ts: 1792600000, host: "pastebin.example.com", effect: "block", rule: "No pastebins" };

t("an egress record keeps the rule's id, and an old one parses without it", () => {
  assert.equal(parse({ ...egress, rule_id: "r-block" }).rule_id, "r-block");
  assert.equal(parse(egress).rule_id, undefined);
  // A firewall that sends ids says null when no rule decided: kept apart from an older firewall's absent field.
  assert.equal(parse({ ...egress, rule_id: null }).rule_id, null);
  // A malformed id costs the field, not the record.
  assert.equal(parse({ ...egress, rule_id: { x: 1 } }).rule_id, null);
  assert.equal(parse({ ...egress, host: "api.agentmail.to", rule_id: null }).rule_id, null, "AgentMail records keep it too");
});

t("a send the email rules let through, and the reason of a refused one", () => {
  assert.equal(parse({ ...egress, host: "api.agentmail.to", effect: "allow", rule: null, email: "sent" }).email, "sent");
  assert.equal(parse({ ...egress, host: "api.agentmail.to", rule: "email", email_reason: "not_allowed" }).email_reason, "not_allowed");
  assert.equal(parse({ ...egress, email: "bogus" }).email, null);
});

t("a connector call keeps the Integrations rule's id", () => {
  const call = { source: "connector_call", id: "c1", ts: 1792600000, vm_id: "vm-1", route: "mcp_proxy", decision: "blocked", by: "app_rule", rule: "No deletes" };
  assert.equal(parse({ ...call, rule_id: "ar-1" }).rule_id, "ar-1");
  assert.equal(parse(call).rule_id, undefined);
});

t("a content-rule line keeps the rule's name, cut to 80", () => {
  const line = { source: "content_rule", id: "l1", ts: 1792600000, rule: "cr-pay", channel: "telegram", direction: "out", action: "block" };
  assert.equal(parse({ ...line, name: "Salaries and pay" }).name, "Salaries and pay");
  assert.equal(String(parse({ ...line, name: "x".repeat(200) }).name).length, 80);
  assert.equal(parse(line).name, undefined);
});

t("held-back mail: a firewall source, reason only, on the Network view", () => {
  const rec = parse({ source: "email_held", id: "h1", ts: 1792600000, direction: "in", provider: "gmail", reason: "not_allowed", from: "x@y.com", subject: "s" });
  assert.deepEqual(rec, { source: "email_held", id: "h1", ts: 1792600000, direction: "in", provider: "gmail", reason: "not_allowed" }, "sender and subject stripped");
  assert.ok(SOURCES_BY_ROLE.mitm.includes("email_held"));
  assert.ok(!SOURCES_BY_ROLE.openclaw.includes("email_held"));
  assert.ok(SOURCE_TO_ACTIVITY_SOURCES.network.includes("email_held"));
  const row = deriveNetworkRow({ id: "a1", status: "blocked", summary: "Email held back (Gmail): the sender is not on the list", detail: { reason: "not_allowed" }, occurredAt: new Date(0), vmName: null, source: "email_held" });
  assert.equal(row.verdict, "block");
  assert.equal(row.source, "Email rules");
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
