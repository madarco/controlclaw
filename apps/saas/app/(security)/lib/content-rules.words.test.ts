/**
 * The console's words and templates for content rules, and the open check for the firewall's
 * Content rules page (docs/plans/firewall-content-rules.md §5.3). No database.
 */
import assert from "node:assert/strict";
import { openRefusal } from "@/app/(vm)/lib/open-link.server";
import { contentRuleRecordSchema, CONTENT_ACTION_TO_STATUS } from "@/app/(activity)/lib/activity-ingest.schema";
import { SOURCE_TO_ACTIVITY_SOURCES } from "@/app/(activity)/lib/activity.schema";
import { deriveNetworkRow } from "@/app/(activity)/lib/derive";
import { contentRule } from "./content-rules.schema";
import { CONTENT_TEMPLATES, contentActivityLine, contentRuleId } from "./content-rules.words";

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

t("every template but Your own rule is a sentence the firewall takes, and only records", () => {
  for (const tpl of CONTENT_TEMPLATES) {
    const rule = { ...tpl.rule, ...(tpl.rule.policy ? {} : { policy: undefined }), id: contentRuleId(tpl.rule.name), enabled: true };
    assert.equal(rule.action, "log", tpl.key);
    assert.equal(contentRule.safeParse(rule).success, tpl.key !== "own", tpl.key);
    if (tpl.key !== "own") assert.ok(rule.policy, `${tpl.key} is a sentence first`);
    assert.ok(!rule.channels.includes("web"), `${tpl.key}: websites only when the owner adds them`);
  }
});

t("a rule id from its name fits the firewall's pattern", () => {
  assert.equal(contentRuleId("Customer data", () => 0), "customer-data-0000");
  assert.match(contentRuleId("Données clients ✓"), /^donnees-clients-[a-z0-9]{4}$/);
  assert.match(contentRuleId(""), /^rule-[a-z0-9]{4}$/);
  assert.match(contentRuleId("x".repeat(100)), /^x{40}-[a-z0-9]{4}$/);
});

t("an Activity line carries the rule, what it did, the channel and the way, never the text", () => {
  assert.equal(contentActivityLine({ rule: "customer-data", channel: "telegram", direction: "out", action: "block" }), "Content rule customer-data: stopped, Telegram, from the agent");
  assert.equal(contentActivityLine({ rule: "x", channel: "web", direction: "in", action: "released" }), "Content rule x: sent on approval, Website requests, to the agent");
  assert.equal(contentActivityLine({ rule: "pay", channel: "voice", direction: "in", action: "block", ai: "found" }), "Content rule pay: stopped by the AI, Meetings and calls, to the agent");
  assert.equal(contentActivityLine({ rule: "pay", channel: "email", direction: "out", action: "block", ai: "failed" }), "Content rule pay: stopped (the AI check could not run), Email, from the agent");
  assert.equal(contentRuleRecordSchema.parse({ source: "content_rule", id: "a".repeat(24), ts: 1, rule: "x", channel: "voice", direction: "out", action: "block", ai: "found" }).ai, "found");
  const parsed = contentRuleRecordSchema.parse({ source: "content_rule", id: "a".repeat(24), ts: 1, rule: "x", channel: "voice", direction: "out", action: "hold", vm_id: "vm", purpose: "meeting", text: "secret" });
  assert.equal("text" in parsed, false, "anything else is stripped");
  assert.equal(CONTENT_ACTION_TO_STATUS.hold, "asked");
  assert.equal(contentRuleRecordSchema.safeParse({ source: "content_rule", id: "a", ts: 1, rule: "x", channel: "whatsapp", direction: "out", action: "block" }).success, false);
});

t("the Network view reads content rule rows, and a row carries no egress wording", () => {
  const sources = Object.values(SOURCE_TO_ACTIVITY_SOURCES).flat();
  assert.ok(sources.includes("content_rule"));
  const r = deriveNetworkRow({ id: "a", status: "blocked", summary: "Content rule x: stopped, Telegram, from the agent", detail: { rule: "x", purpose: "meeting" }, occurredAt: new Date(0), vmName: "ops", source: "content_rule" });
  assert.equal(r.source, "Content rules (meeting)");
  assert.equal(r.message, "Content rule x: stopped, Telegram, from the agent");
  assert.equal(r.statusCode, null);
});

t("the firewall's Content rules page needs a firewall that serves it", () => {
  const now = new Date();
  const box = { role: "mitm", secured: true, software: null };
  const ok = { access: { at: "", open: true, contentRules: true, origin: null, freeWindow: false, pending: null, devices: [], deviceCount: 0 }, lastSeenAt: now };
  assert.equal(openRefusal(box, ok, "content-rules", now), null);
  assert.match(openRefusal(box, null, "content-rules", now)!.message, /no firewall/);
  assert.match(openRefusal(box, { ...ok, access: { ...ok.access, contentRules: false } }, "content-rules", now)!.message, /Update your firewall to see what its content rules stopped/);
  assert.match(openRefusal(box, { ...ok, lastSeenAt: new Date(now.getTime() - 3 * 60_000) }, "content-rules", now)!.message, /isn't answering/);
});

console.log(fails === 0 ? "\nAll content rules word tests passed" : `\n${fails} test(s) failed`);
process.exit(fails === 0 ? 0 : 1);
