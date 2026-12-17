/**
 * What the Network view says when the AI Gateway refuses an included-tokens call: the marker
 * survives ingest, and each kind gets its own plain reason (no DB, no network).
 * Run: npx tsx "app/(activity)/lib/included-refusal.test.ts"
 */
import assert from "node:assert/strict";
import { egressRecordSchema } from "./activity-ingest.schema";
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

const record = (over: Record<string, unknown> = {}) => ({ flow_id: "f1", ts: 1_700_000_000, host: "ai-gateway.vercel.sh", method: "POST", path: "/v1/chat/completions", effect: "allow", status: 402, ...over });

const row = (detail: Record<string, unknown>) =>
  deriveNetworkRow({ id: "a1", status: "allowed", summary: "POST ai-gateway.vercel.sh/v1/chat/completions", detail, occurredAt: new Date(1_700_000_000_000), vmName: "marcobot" });

console.log("included AI refusals in the Network view");

t("the proxy's marker survives ingest", () => {
  assert.equal(egressRecordSchema.parse(record({ included: "no_credit" })).included, "no_credit");
  assert.equal(egressRecordSchema.parse(record({ included: "used_up" })).included, "used_up");
});

t("the success marker is accepted so the batch is not rejected over it", () => {
  assert.equal(egressRecordSchema.parse(record({ included: "ok", status: 200 })).included, "ok");
});

t("a marker we do not know is dropped rather than failing the batch", () => {
  const parsed = egressRecordSchema.parse(record({ included: "something-else" }));
  assert.equal(parsed.included, null);
  assert.equal(parsed.flow_id, "f1");
});

t("a record with no marker keeps none", () => {
  assert.equal(egressRecordSchema.parse(record()).included ?? null, null);
});

t("our gateway running out says so, and says the organisation did nothing", () => {
  const r = row({ included: "no_credit", statusCode: 402 });
  assert.match(r.message, /ControlClaw’s AI provider is out of credit/);
  assert.equal(r.statusCode, 402);
});

t("the organisation's own allowance running out reads differently", () => {
  const r = row({ included: "used_up", statusCode: 402 });
  assert.match(r.message, /included AI tokens are used up/);
  assert.doesNotMatch(r.message, /ControlClaw/);
});

t("the source slot names it too, where a long host cannot cut it off", () => {
  assert.equal(row({ included: "no_credit", rule: "allow-gateway" }).source, "Included AI");
  assert.equal(row({ included: "used_up" }).source, "Included AI");
  assert.equal(row({ rule: "allow-github" }).source, "allow-github");
});

t("the reason wins over the generic upstream error on the same row", () => {
  const r = row({ included: "no_credit", error: "upstream error", statusCode: 402 });
  assert.doesNotMatch(r.message, /upstream error/);
});

t("a success reads as an ordinary row: the marker is the firewall's business", () => {
  // `toRow` drops `ok` before the detail is stored, so a row can never carry it.
  const r = row({ statusCode: 200 });
  assert.equal(r.message, "POST ai-gateway.vercel.sh/v1/chat/completions");
  assert.equal(r.source, "proxy");
});

t("an ordinary row is untouched", () => {
  const r = row({ statusCode: 200, rule: "allow-github" });
  assert.equal(r.message, "POST ai-gateway.vercel.sh/v1/chat/completions");
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
