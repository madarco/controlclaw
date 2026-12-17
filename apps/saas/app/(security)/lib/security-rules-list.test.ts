/**
 * The one list on Security rules (docs/plans/unified-security-rules.md): each type's row (what it
 * matches, its action, who it is for, its count, whether a change needs a code), the order, and the
 * type and agent filters. No database.
 */
import assert from "node:assert/strict";
import type { ContentRule } from "@controlclaw/console-ui/lib/agent/content-rules-schema";
import type { EgressRuleListItem } from "@/app/(mitm)/lib/egress.schema";
import { BRAIN_RULE_PRIORITY_BLOCK } from "@/app/(mitm)/lib/brain-rules";
import type { SecurityRuleListItem } from "./security.schema";
import { buildRows, channelsShort, filterRows, tabCounts, typeCounts, type RuleSources } from "./security-rules-list";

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

const NOW = new Date(0).toISOString();
const content: ContentRule[] = [
  { id: "pay", name: "Pay", policy: "Don't share salaries.", direction: "both", channels: ["telegram", "slack", "email", "webhook", "web", "teamchat", "voice", "apps"], patterns: ["salary"], detectors: [], action: "block", reason: "No.", enabled: true },
  { id: "cards", name: "Cards", direction: "out", channels: ["email"], patterns: [], detectors: ["card"], action: "hold", reason: "No.", enabled: false },
];
const site = (p: Partial<EgressRuleListItem> & { id: string }): EgressRuleListItem => ({
  name: p.id, matchDomain: "example.com", matchPath: null, matchMethod: null, matchPort: null, effect: "allow", exit: "firewall", exitCountry: null,
  priority: 100, enabled: true, vmId: null, aiReview: false, aiPolicy: null, createdAt: NOW, updatedAt: NOW, ...p,
});
const auto = (p: Partial<SecurityRuleListItem> & { id: string; name: string }): SecurityRuleListItem => ({
  description: "", condDisplay: null, cond: "kind = payment", enabled: true, locked: false, priority: 10, kinds: [], titleLike: null, titleMatch: "contains", vmId: null, effect: "ask", createdAt: NOW, updatedAt: NOW, ...p,
});

const sources: RuleSources = {
  content,
  contentCounts: { pay: 3 },
  email: { senders: [{ value: "@acme.com", mailbox: "agentmail:a@agentmail.to" }], recipients: [{ value: "bob@x.com", mailbox: null }] },
  mailboxes: [{ ref: "agentmail:a@agentmail.to", label: "a@agentmail.to", provider: "agentmail" }],
  websites: [
    site({ id: "brain-block", matchDomain: "*", effect: "block", vmId: "brain", priority: BRAIN_RULE_PRIORITY_BLOCK }),
    site({ id: "all", aiReview: true, aiPolicy: "Uploads" }),
    site({ id: "one", vmId: "a1", effect: "require_permission", matchMethod: "POST", matchPath: "/x" }),
    site({ id: "other", vmId: "a2", effect: "tunnel", matchPort: 22 }),
  ],
  auto: [auto({ id: "x", name: "Large payments" }), auto({ id: "y", name: "Deletes", vmId: "a2", effect: "block" })],
  autoCounts: { "Large payments": 4 },
  boxes: [
    { id: "a1", name: "Alpha", kind: "agent" },
    { id: "a2", name: "Beta", kind: "agent" },
    { id: "brain", name: "Your brain", kind: "brain" },
  ],
};
const rows = buildRows(sources);
const by = (key: string) => rows.find((r) => r.key === key)!;

t("rows come by type: Messages, Email, Websites, Auto approve, each in its own order", () => {
  assert.deepEqual(rows.map((r) => r.type), ["messages", "messages", "email", "email", "websites", "websites", "websites", "websites", "auto", "auto"]);
  assert.deepEqual(rows.filter((r) => r.type === "websites").map((r) => r.name), ["brain-block", "all", "one", "other"]);
});

t("a Messages row: the sentence, what else matches, its action, its count, a code for every change", () => {
  const r = by("messages:pay");
  assert.equal(r.detail, "Don't share salaries.");
  assert.match(r.match, /Both · All channels · Also: “salary”/);
  assert.deepEqual(r.action, { label: "Stop", tone: "block" });
  assert.equal(r.ai, true);
  assert.equal(r.count, "Acted on 3 messages in 7 days");
  assert.equal(r.code, "every");
  assert.equal(r.scope, "All agents");
  const off = by("messages:cards");
  assert.equal(off.ai, false);
  assert.equal(off.enabled, false);
  assert.equal(off.count, "Not acted on in 7 days");
  assert.equal(off.detail, "Card numbers");
});

t("an Email row: the address, which way, the mailbox, only adding needs a code, no switch", () => {
  const s = rows.find((r) => r.type === "email" && r.list === "senders")!;
  assert.equal(s.name, "@acme.com");
  assert.equal(s.match, "Can email your agents");
  assert.equal(s.scope, "a@agentmail.to");
  assert.equal(s.code, "adding");
  assert.equal(s.enabled, null);
  assert.equal(rows.find((r) => r.type === "email" && r.list === "recipients")!.scope, "All mailboxes");
});

t("a Website row: the match, the box, the action, the AI note, no code", () => {
  const r = by("websites:one");
  assert.match(r.match, /^POST example\.com\/x · order 100$/);
  assert.equal(r.scope, "Alpha");
  assert.deepEqual(r.action, { label: "Ask", tone: "ask" });
  assert.equal(r.code, null);
  assert.equal(by("websites:all").detail, "What the AI looks for: Uploads");
  assert.equal(by("websites:all").ai, true);
  assert.match(by("websites:other").match, /:22 · not inspected/);
  assert.equal(by("websites:brain-block").type === "websites" && (by("websites:brain-block") as { managed: boolean }).managed, true);
});

t("an Auto approve row: its condition, its count by name, no code", () => {
  assert.equal(by("auto:x").count, "Matched 4 requests in 7 days");
  assert.equal(by("auto:y").count, "No requests in 7 days");
  assert.equal(by("auto:y").scope, "Beta");
  assert.equal(by("auto:x").code, null);
  assert.equal(buildRows({ ...sources, autoCounts: null }).find((r) => r.key === "auto:x")!.count, null);
});

t("unfiltered: everything but the brain's managed rules", () => {
  const keys = filterRows(rows, { type: null, box: null }).map((r) => r.key);
  assert.ok(!keys.includes("websites:brain-block"));
  assert.equal(keys.length, rows.length - 1);
});

t("one agent: its own rules and those for all agents; Messages and Email stay", () => {
  const keys = filterRows(rows, { type: null, box: "a1" }).map((r) => r.key);
  assert.ok(keys.includes("websites:one") && keys.includes("websites:all") && keys.includes("auto:x"));
  assert.ok(!keys.includes("websites:other") && !keys.includes("auto:y") && !keys.includes("websites:brain-block"));
  assert.equal(keys.filter((k) => k.startsWith("messages:") || k.startsWith("email:")).length, 4);
});

t("the brain: website rules only, its managed ones included", () => {
  const keys = filterRows(rows, { type: null, box: "brain", brain: true }).map((r) => r.key);
  assert.deepEqual(keys, ["websites:brain-block", "websites:all"]);
});

t("type filter and the chips' counts", () => {
  assert.deepEqual(filterRows(rows, { type: "auto", box: null }).map((r) => r.key), ["auto:x", "auto:y"]);
  assert.deepEqual(typeCounts(rows, { box: null }), { messages: 2, email: 2, websites: 3, apps: 0, auto: 2 });
  assert.deepEqual(typeCounts(rows, { box: "a2" }), { messages: 2, email: 2, websites: 2, apps: 0, auto: 2 });
});

t("the tabs' counts: the brain narrows Websites only", () => {
  assert.deepEqual(tabCounts(rows, { box: null }), typeCounts(rows, { box: null }));
  assert.deepEqual(tabCounts(rows, { box: "brain", brain: true }), { messages: 2, email: 2, websites: 2, apps: 0, auto: 2 });
});

t("channels in a cell: all, two, or two and a count", () => {
  assert.equal(channelsShort(["telegram", "slack", "email", "web", "webhook", "teamchat", "voice", "apps"]), "All channels");
  assert.equal(channelsShort(["telegram", "email"]), "Telegram, Email");
  assert.equal(channelsShort(["telegram", "slack", "email", "voice"]), "Telegram, Slack +2");
});

t("rules the firewall did not give are not rows", () => {
  const none = buildRows({ ...sources, content: null, email: null });
  assert.ok(none.every((r) => r.type === "websites" || r.type === "auto"));
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nsecurity rules list: all passed");
