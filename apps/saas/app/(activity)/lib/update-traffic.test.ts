/**
 * What the Network view says about a request the firewall let through because the agent was running
 * a confirmed update (docs/features/agent-updates.md): it is labelled as update traffic, not as a
 * rule of the organization's (no DB, no network).
 * Run: npx tsx "app/(activity)/lib/update-traffic.test.ts"
 */
import assert from "node:assert/strict";
import { UPDATE_TRAFFIC_RULE, egressRecordSchema } from "./activity-ingest.schema";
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

const row = (detail: Record<string, unknown>, status = "allowed") =>
  deriveNetworkRow({ id: "a1", status, summary: "GET pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg", detail, occurredAt: new Date(1_700_000_000_000), vmName: "marcobot" });

console.log("update traffic in the Network view");

t("the proxy's rule name survives ingest", () => {
  const parsed = egressRecordSchema.parse({ flow_id: "f1", ts: 1_700_000_000, host: "pkgs.tailscale.com", effect: "allow", rule: "agent_update", status: 200 });
  assert.equal(parsed.rule, UPDATE_TRAFFIC_RULE);
});

t("it is labelled as update traffic, in the line and in the source slot", () => {
  const r = row({ rule: UPDATE_TRAFFIC_RULE, statusCode: 200 });
  assert.equal(r.source, "Agent update");
  assert.equal(r.message, "GET pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg (update traffic)");
  assert.equal(r.verdict, "allow");
  assert.equal(r.rule, UPDATE_TRAFFIC_RULE);
});

t("an upstream error still says what went wrong", () => {
  const r = row({ rule: UPDATE_TRAFFIC_RULE, error: "connection refused" });
  assert.equal(r.source, "Agent update");
  assert.match(r.message, /connection refused/);
});

t("an ordinary rule keeps its own name", () => {
  const r = row({ rule: "github", statusCode: 200 });
  assert.equal(r.source, "github");
  assert.doesNotMatch(r.message, /update traffic/);
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
