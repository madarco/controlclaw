/**
 * The console's links to a rule on Security rules. The rest of the per-rule counts is tested in
 * packages/console-ui (src/lib/rule-metrics.test.ts).
 *
 * Run: npx tsx "app/(security)/lib/rule-metrics.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { newRuleHref, ruleHref } from "./rule-metrics";

test("links", () => {
  assert.equal(ruleHref({ type: "apps", ruleId: "ar-1", deleted: false }), "/dashboard/security?type=apps&rule=ar-1");
  assert.equal(ruleHref({ type: "websites", ruleId: "r", deleted: true }), "/dashboard/security?type=websites");
  assert.equal(ruleHref({ type: "email", ruleId: null, deleted: false }), "/dashboard/security?type=email#email");
  assert.equal(newRuleHref("messages"), "/dashboard/security?type=messages&new=1");
});
