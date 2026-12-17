/**
 * How the Activity page words a model provider change that was applied, by how it was agreed to:
 * a code, first use, or (T-103) the creation of the agent it is for.
 * Run: npx tsx "app/(activity)/lib/llm-activity.test.ts"
 */
import assert from "node:assert/strict";
import { deriveRow } from "./derive";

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

const applied = (payload: Record<string, unknown>) =>
  deriveRow({ id: "e1", type: "llm.applied", createdAt: new Date(0), vmName: "test-speed", payload: { summary: "Use ChatGPT gpt-5.6-sol on test-speed as the main model", ...payload } });

console.log("model provider changes on the Activity page");

t("a new agent's first model says it came with the agent, and that no code was asked", () => {
  const row = applied({ tofu: false, newAgent: true, sentVia: null });
  assert.equal(row.message, "Use ChatGPT gpt-5.6-sol on test-speed as the main model (applied with the agent’s creation, no code)");
  assert.equal(row.source, "system");
});

t("a change confirmed with a code still names the channel", () => {
  const row = applied({ tofu: false, sentVia: "telegram:Owner" });
  assert.equal(row.message, "Use ChatGPT gpt-5.6-sol on test-speed as the main model (code via telegram)");
  assert.equal(row.source, "user");
});

t("a change confirmed with the recovery key says so, not which channel (T-99)", () => {
  assert.match(applied({ tofu: false, sentVia: "recovery-key" }).message, /\(confirmed with the recovery key\)$/);
  const fw = deriveRow({ id: "e2", type: "firewall.update.started", createdAt: new Date(0), vmName: null, payload: { summary: "Update the software on your firewall", sentVia: "recovery-key" } });
  assert.match(fw.message, /started \(confirmed with the recovery key\)/);
  const agent = deriveRow({ id: "e3", type: "agent.update.started", createdAt: new Date(0), vmName: "MJHBot", payload: { summary: "Update MJHBot", sentVia: "recovery-key", tofu: false } });
  assert.match(agent.message, /started \(confirmed with the recovery key\)/);
});

t("first use is unchanged", () => {
  assert.match(applied({ tofu: true }).message, /\(first use, no code\)$/);
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
