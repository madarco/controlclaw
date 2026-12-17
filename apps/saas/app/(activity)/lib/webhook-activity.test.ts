/**
 * What the Activity page does with an inbound webhook delivery (docs/plans/webhooks.md §6).
 *
 * The case that matters here was found on a real pair, not in a unit test: the rows were being
 * written to `agent_activity` correctly and then never read, because the Network view selected
 * `source = 'egress'` only. So the checks below are as much about the view as about the row.
 *
 * Run: npx tsx "app/(activity)/lib/webhook-activity.test.ts"
 */
import assert from "node:assert/strict";
import { SOURCE_TO_ACTIVITY_SOURCES } from "./activity.schema";
import { webhookRecordSchema, WEBHOOK_VERDICT_TO_STATUS } from "./activity-ingest.schema";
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

const row = (over: Record<string, unknown> = {}) => ({
  id: "act_1",
  status: "blocked",
  summary: "Gmail push, refused, the token was for a different audience",
  detail: { hookId: "hk_x", hookName: "Gmail push", verdict: "refused", reason: "the token was for a different audience", forwardStatus: null, bytes: 812, arrived: "via proxy" },
  occurredAt: new Date("2026-09-25T14:02:00Z"),
  vmName: "ops-runner",
  source: "webhook",
  ...over,
});

console.log("\nwebhook rows on the Activity page");

t("the Network view reads webhook rows, not only egress ones", () => {
  // The whole feature promises every delivery shows up. Without this the rows are written and
  // nothing ever selects them, which is exactly what happened on the first real pair.
  assert.ok(SOURCE_TO_ACTIVITY_SOURCES.network.includes("webhook"), "network view must select webhook rows");
  assert.ok(SOURCE_TO_ACTIVITY_SOURCES.network.includes("egress"), "and must not have lost egress");
});

t("a refusal reads as the sentence the owner is meant to read", () => {
  const r = deriveNetworkRow(row());
  assert.equal(r.message, "Gmail push, refused, the token was for a different audience");
  assert.equal(r.verdict, "block");
  assert.equal(r.source, "Webhook (Gmail push)");
  assert.equal(r.agent, "ops-runner");
});

t("a refused delivery shows no status code, because it never reached a listener", () => {
  const r = deriveNetworkRow(row());
  assert.equal(r.statusCode, null, "a zero here would read as a real answer from the box");
});

t("a delivered one carries what the listener answered", () => {
  const r = deriveNetworkRow(row({ status: "allowed", summary: "Gmail push", detail: { hookName: "Gmail push", verdict: "delivered", forwardStatus: 200, bytes: 812, arrived: "via proxy" } }));
  assert.equal(r.verdict, "allow");
  assert.equal(r.statusCode, 200);
  assert.equal(r.message, "Gmail push");
});

t("no egress wording leaks onto a webhook row", () => {
  // deriveNetworkRow appends "(tunnel)", a rule name and residential-exit wording to egress rows.
  // A webhook row shares the view but none of those concepts, so none of them may appear.
  const r = deriveNetworkRow(row({ detail: { ...row().detail, tunnel: true, rule: "some-egress-rule", exit: "residential" } }));
  assert.ok(!r.message.includes("tunnel"), "a delivery is not a tunnelled flow");
  assert.ok(!r.message.includes("residential"), "a delivery did not leave through an exit");
  assert.equal(r.rule, null, "no egress rule decided this; the registration's checks did");
});

t("the row never carries a sender address", () => {
  const r = deriveNetworkRow(row());
  const text = JSON.stringify(r);
  assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(text), "§3.3: the only address available is the proxy's, and a wrong one is worse than none");
});

t("every verdict maps to a status the view already understands", () => {
  for (const [verdict, status] of Object.entries(WEBHOOK_VERDICT_TO_STATUS)) {
    assert.ok(["allowed", "blocked"].includes(status), `${verdict} -> ${status}`);
    const r = deriveNetworkRow(row({ status, detail: { ...row().detail, verdict } }));
    assert.ok(r.verdict === "allow" || r.verdict === "block", `${verdict} must render as a verdict`);
  }
});

t("the ingest schema keeps metadata and drops anything else", () => {
  const parsed = webhookRecordSchema.parse({
    source: "webhook",
    delivery_id: "wh_1",
    ts: 1758000000,
    hook_id: "hk_x",
    hook_name: "Gmail push",
    verdict: "refused",
    reason: "the signature did not match",
    bytes: 812,
    arrived: "via proxy",
    // Things a box must never be able to put on the page, whatever it ships.
    body: "the customer's email",
    headers: { authorization: "Bearer real-token" },
  } as never);
  const text = JSON.stringify(parsed);
  assert.ok(!text.includes("the customer's email"), "a body must never survive ingest");
  assert.ok(!text.includes("real-token"), "a token must never survive ingest");
});

console.log(fails === 0 ? "\nall good\n" : `\n${fails} failing\n`);
process.exit(fails === 0 ? 0 : 1);
