/**
 * The Firewall page's Most used rules and Security rules section (T-183): the Apps / MCP tools split,
 * the description line of each kind, the totals, the cards and the count of rules.
 *
 * Run: npx tsx "app/(security)/lib/rule-overview.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { addSeries, autoDetail, builtinDetail, emptyCounts, foldNamedApps, websitesDetail, type RuleCounts, type RuleOverviewItem } from "./rule-metrics";
import { allRulesCount, catTotals, enrichRules, mainOutcome, mostUsed, outcomePills, outcomeTotals, sectionRules, shownCats } from "./rule-overview";
import type { AppRule } from "./app-rules.schema";

const c = (over: Partial<RuleCounts>): RuleCounts => ({ ...emptyCounts(), ...over });
const item = (type: RuleOverviewItem["type"], key: string, counts: RuleCounts, over: Partial<RuleOverviewItem> = {}): RuleOverviewItem => ({
  type,
  key,
  ruleId: key,
  name: key,
  builtin: false,
  deleted: false,
  counts,
  total: Object.values(counts).reduce((a, b) => a + b, 0),
  lastAt: "2026-10-26T10:00:00.000Z",
  detail: null,
  series: new Array(24).fill(0),
  ...over,
});
const appRule = (id: string, service: string | null, then: AppRule["then"]): AppRule => ({ id, name: id, enabled: true, agents: [], service, connectionId: null, match: { kind: "any" }, then });

test("descriptions: Websites, Auto approve and the grey rows", () => {
  assert.equal(websitesDetail({ effect: "block", matchDomain: "pastebin.com", matchPath: null, matchMethod: null }), "Blocks pastebin.com");
  assert.equal(websitesDetail({ effect: "require_permission", matchDomain: "api.stripe.com", matchPath: "/v1", matchMethod: "POST" }), "Asks you before agents reach POST api.stripe.com/v1");
  assert.equal(websitesDetail({ effect: "allow", matchDomain: "x.com", matchPath: null, matchMethod: null, exit: "residential" }), "Lets agents reach x.com, not inspected");
  assert.equal(autoDetail({ effect: "allow", description: " Small payments go through ", condDisplay: null }), "Small payments go through");
  assert.equal(autoDetail({ effect: "block", description: "", condDisplay: "amount > 100" }), "Refuses requests where amount > 100");
  assert.equal(builtinDetail("websites", "default", c({ blocked: 9 })), "Blocks any site not on your list");
  assert.equal(builtinDetail("websites", "default", c({ allowed: 9 })), "Lets agents reach sites no rule names");
  assert.equal(builtinDetail("websites", "default", c({ allowed: 1, blocked: 9 })), "Sites no rule names");
  assert.equal(builtinDetail("email", "in", c({ held: 1 })), "Holds back mail from senders not on your list");
});

test("Integrations rules split into Apps and MCP tools, described from the firewall's rules", () => {
  const items = [item("apps", "gh", c({ allowed: 3 })), item("apps", "fs", c({ blocked: 2 })), item("apps", "gone", c({ allowed: 1 })), item("apps", "default", c({ allowed: 5 }), { builtin: true, ruleId: null, detail: "Calls no integration rule names" })];
  const shown = enrichRules(items, { apps: [appRule("gh", "github", "allow"), appRule("fs", "mcp:fs.example.com", "block")], content: null });
  assert.deepEqual(
    shown.map((s) => [s.key, s.cat, s.detail]),
    [
      ["gh", "apps", "Allows every call to github"],
      ["fs", "mcp", "Blocks every call to the MCP server fs.example.com"],
      ["gone", "apps", "Checks calls to your integrations"],
      ["default", "apps", "Calls no integration rule names"],
    ],
  );
  // Without the firewall's answer every Integrations rule is under Apps.
  assert.ok(enrichRules(items, { apps: null, content: null }).every((s) => s.cat === "apps"));
});

test("a Messages rule reads its sentence; an always-on one says so", () => {
  const shown = enrichRules([item("messages", "pay", c({ held: 1 })), item("messages", "core-secrets", c({ blocked: 1 }))], {
    apps: null,
    content: {
      rules: [{ id: "pay", name: "Pay", direction: "out", channels: ["telegram"], patterns: [], detectors: [], policy: "Don't share pay", action: "hold", reason: "r", enabled: true }],
      core: [{ id: "core-secrets", name: "Leaking secrets" }],
    },
  });
  assert.deepEqual(shown.map((s) => s.detail), ["Don't share pay", "Always on, set by ControlClaw"]);
});

test("totals, tabs, cards and Most used rules", () => {
  const shown = enrichRules(
    [
      item("websites", "default", c({ blocked: 1000 }), { builtin: true, ruleId: null }),
      item("websites", "paste", c({ blocked: 10 })),
      item("email", "in", c({ held: 4 }), { builtin: true, ruleId: null }),
      item("apps", "gh", c({ allowed: 50, asked: 2 })),
      item("auto", "small", c({ allowed: 3 })),
    ],
    { apps: [appRule("gh", "mcp:gh.example.com", "allow")], content: null },
  );
  // The grey rows (Every other site, Everyone else) are no rule's decision: not in the header.
  assert.deepEqual(outcomeTotals(shown), { blocked: 10, asked: 2, allowed: 53, total: 65 });
  const per = catTotals(shown);
  assert.deepEqual([per.websites, per.email, per.apps, per.mcp, per.messages, per.auto], [1010, 4, 0, 52, 0, 3]);
  assert.deepEqual(shownCats(per), ["websites", "email", "apps", "mcp", "auto"]);
  // The grey rows take one card at most.
  assert.deepEqual(sectionRules(shown, "all", "active").map((s) => s.key), ["default", "gh", "paste"]);
  assert.deepEqual(sectionRules(shown, "mcp", "active").map((s) => s.key), ["gh"]);
  assert.deepEqual(mostUsed(shown).map((s) => s.key), ["default", "gh", "paste", "in", "small"]);
});

test("pills, the sparkline's colour, the count of rules, series added up", () => {
  assert.deepEqual(outcomePills(c({ allowed: 2, asked: 1, blocked: 3 })).map((p) => `${p.n} ${p.label}`), ["2 allowed", "1 asked you", "3 blocked"]);
  assert.equal(mainOutcome(c({ allowed: 5, blocked: 5 })), "block");
  assert.equal(mainOutcome(c({ allowed: 1, held: 2 })), "ask");
  assert.equal(mainOutcome(c({ recorded: 2 })), "neutral");
  const shields = { siteRules: 3, securityRules: 2, messageRules: 1, emailRules: 4 };
  assert.equal(allRulesCount(shields, [appRule("a", null, "ask"), { ...appRule("b", null, "ask"), enabled: false }]), 11);
  assert.equal(allRulesCount(shields, null), null);
  assert.equal(allRulesCount({ ...shields, emailRules: null }, []), null);
  assert.deepEqual(addSeries([1, 2], [3, 4, 5]), [4, 6, 5]);
});

test("name-keyed Integrations counts fold into the rule, sparkline too", () => {
  const items = [item("apps", "r1", c({ allowed: 1 }), { name: "No deletes", series: [1, 0] }), item("apps", "name:No deletes", c({ blocked: 2 }), { ruleId: null, name: "No deletes", series: [0, 2] })];
  const out = foldNamedApps(items, [{ id: "r1", name: "No deletes" }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].total, 3);
  assert.deepEqual(out[0].series, [1, 2]);
});

test("once the firewall answered, an Integrations or Messages rule it no longer holds is deleted", () => {
  const items = [
    item("apps", "kept", c({ allowed: 1 })),
    item("apps", "gone", c({ allowed: 1 })),
    item("apps", "default", c({ allowed: 1 }), { builtin: true, ruleId: null }),
    item("apps", "name:Old", c({ allowed: 1 }), { ruleId: null }),
    item("messages", "pay", c({ held: 1 })),
    item("messages", "old", c({ held: 1 })),
    item("messages", "core-secrets", c({ blocked: 1 })),
  ];
  const before = enrichRules(items, { apps: null, content: null });
  assert.ok(before.every((r) => !r.deleted), "unknown until the firewall answers");
  const after = enrichRules(items, {
    apps: [appRule("kept", "github", "allow")],
    content: { rules: [{ id: "pay", name: "Pay", direction: "out", channels: ["telegram"], patterns: [], detectors: [], policy: "Don't share pay", action: "hold", reason: "r", enabled: true }], core: [{ id: "core-secrets", name: "Leaking secrets" }] },
  });
  assert.deepEqual(after.filter((r) => r.deleted).map((r) => r.key), ["gone", "old"]);
});
