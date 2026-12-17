/**
 * "block" is for refusals; "failed" is for things of ours that did not work.
 *
 * Written after production showed a model push that timed out on a new box with the same red
 * "block" badge as a request the firewall refused (2026-09-27): an owner reading their first day's
 * Activity page saw the firewall apparently blocking their own agent's setup.
 *
 * Run: npx tsx "app/(activity)/lib/failed-badge.test.ts"
 */
import assert from "node:assert/strict";
import { auditVerdict } from "./activity.schema";
import { deriveAuditRow, deriveRow } from "./derive";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (e) {
    fails++;
    console.log(`FAIL  ${name} — ${(e as Error).message}`);
  }
};

const AT = new Date("2026-09-27T16:07:10Z");
const event = (type: string, payload: Record<string, unknown> = {}) => deriveRow({ id: "e", type, payload, createdAt: AT, vmName: "family" });

t("a model push the box did not answer is a failure, not a block", () => {
  const row = event("llm.failed", { kind: "push", summary: "Applying the model to the agent", error: "The agent did not answer in time." });
  assert.equal(row.verdict, "error");
});

t("every operation that failed reads as failed", () => {
  for (const type of ["channel.failed", "agent.update.failed", "firewall.update.failed", "ssh.failed", "websearch.failed", "connector.failed", "tailscale.failed", "channel.orphaned"]) {
    assert.equal(event(type, { summary: "x" }).verdict, "error", type);
  }
  assert.equal(event("firewall.result", { ok: false, action: "restart" }).verdict, "error", "a firewall command that failed");
});

t("a person or a rule saying no is still a block", () => {
  assert.equal(event("permission.denied", { title: "Run rm -rf" }).verdict, "block");
});

t("a tool call that failed or timed out is a failure; one a rule blocked is a block", () => {
  assert.equal(auditVerdict("failed"), "error");
  assert.equal(auditVerdict("timed_out"), "error");
  assert.equal(auditVerdict("blocked"), "block");
  assert.equal(auditVerdict("succeeded"), "allow");
  const row = deriveAuditRow({ id: "a", status: "failed", summary: "web_fetch", detail: { toolName: "web_fetch" }, occurredAt: AT, vmName: "family", source: "tool_action" });
  assert.equal(row.verdict, "error");
  assert.equal(row.status, "failed", "the label on the badge is the status word");
});

if (fails) {
  console.error(`\n${fails} failed`);
  process.exit(1);
}
console.log("\nfailed-badge: all ok");
