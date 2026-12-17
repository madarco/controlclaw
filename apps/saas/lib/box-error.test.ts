/**
 * What a customer reads when an agent box fails. Every input here is a string that really
 * travelled up to the console.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx lib/box-error.test.ts
 */
import assert from "node:assert/strict";
import { boxErrorMessage, stripAgentStatus } from "./box-error";

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    fails++;
    console.log(`  ❌ ${name}: ${(err as Error).message}`);
  }
}

console.log("box errors the console shows");

check("the message from the incident is no longer shown as it arrived", () => {
  // Production, a customer's organization, 2026-09-28, adding the organization's first Telegram bot.
  const shown = boxErrorMessage("agent 500: gateway call config.patch timed out") ?? "";
  assert.doesNotMatch(shown, /gateway call|config\.patch|agent 500/, "no machine words");
  assert.match(shown, /try again/i, "and it says what to do");
});

check("the firewall's status prefix never reaches the page", () => {
  assert.equal(stripAgentStatus("agent 409: Slack needs both tokens"), "Slack needs both tokens");
  assert.equal(stripAgentStatus("Slack needs both tokens"), "Slack needs both tokens");
});

check("each shape that reaches here gets its own sentence", () => {
  const cases: Array<[string, RegExp]> = [
    ["agent 500: gateway disconnected", /restarted/i],
    ["agent 503: OpenClaw is not running on this box", /Start it/i],
    ["The agent did not answer in time.", /within a minute/i],
    ["connect ECONNREFUSED 10.0.0.3:3100", /could not be reached/i],
    ["agent 500: config changed since last load", /at the same time/i],
    // Production, 2026-10-08: Remove fallback on an agent from before the fix.
    ["agent 500: model: config.patch would remove entries from array path(s): models.providers.controlclaw.models", /could not remove the old setting.*Update the agent/i],
  ];
  for (const [raw, want] of cases) assert.match(boxErrorMessage(raw) ?? "", want, raw);
});

check("a private address is never shown to the customer", () => {
  assert.doesNotMatch(boxErrorMessage("connect ECONNREFUSED 10.0.0.3:3100") ?? "", /10\.0\.0\.3|3100/);
});

check("an error we did not anticipate is passed through, not replaced by a shrug", () => {
  // A specific message nobody wrote a rule for still beats "something went wrong".
  assert.equal(boxErrorMessage("agent 400: botToken required"), "botToken required");
  assert.equal(boxErrorMessage("That pairing request is gone. Ask the person to message the bot again."), "That pairing request is gone. Ask the person to message the bot again.");
});

check("nothing in, nothing out", () => {
  assert.equal(boxErrorMessage(null), null);
  assert.equal(boxErrorMessage(undefined), null);
  assert.equal(boxErrorMessage("   "), null);
  assert.equal(boxErrorMessage("agent 500: "), null);
});

if (fails) {
  console.error(`\n❌ ${fails} check(s) failed`);
  process.exit(1);
}
console.log("\n🎉 BOX ERROR MESSAGES PASSED");
