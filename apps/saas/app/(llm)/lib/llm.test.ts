/**
 * Pure tests for `shouldAutoBind`: when the control plane may put the included AI tokens back on
 * an agent that has no model, and when a person's decision means "leave it".
 * Run: npx tsx "app/(llm)/lib/llm.test.ts"
 */
import assert from "node:assert/strict";
import {
  LLM_PUSH_RETRY_WINDOW_MS,
  LLM_REBIND_MAX_PER_DAY,
  LLM_REBIND_RETRY_MS,
  llmPushRetryPlan,
  llmPushRetrying,
  newAgentCodeSentence,
  shouldAutoBind,
  type LlmPushAttempt,
  type RebindHistoryRow,
} from "./llm.schema";

let fails = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
}

const NOW = new Date("2026-09-20T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;

function row(o: Partial<RebindHistoryRow> = {}): RebindHistoryRow {
  return { kind: "bind", status: "expired", createdAt: ago(11 * MIN), requestedByUserId: null, ...o };
}

console.log("shouldAutoBind");

check("an agent nothing was ever asked for is bound", () => {
  assert.equal(shouldAutoBind([], NOW), true);
});

check("a model taken off on purpose stays off", () => {
  assert.equal(shouldAutoBind([row({ kind: "unbind", status: "applied", requestedByUserId: "u1" })], NOW), false);
});

check("a cancelled change is never proposed again", () => {
  assert.equal(shouldAutoBind([row({ status: "cancelled", requestedByUserId: "u1" })], NOW), false);
  assert.equal(shouldAutoBind([row({ status: "cancelled", requestedByUserId: null })], NOW), false, "our own cancelled bind counts too");
});

check("an expired bind waits out the retry window", () => {
  assert.equal(shouldAutoBind([row({ createdAt: ago(2 * MIN) })], NOW), false, "2 minutes ago: too soon");
  assert.equal(shouldAutoBind([row({ createdAt: ago(11 * MIN) })], NOW), true, "11 minutes ago: past the window");
  assert.equal(shouldAutoBind([row({ createdAt: ago(LLM_REBIND_RETRY_MS - 1) })], NOW), false, "one millisecond short");
});

check("a bind refused before the key reached the firewall is retried as soon as it lands (T-109)", () => {
  const refused = [row({ status: "failed", createdAt: ago(2 * MIN) })];
  assert.equal(shouldAutoBind(refused, NOW, ago(1 * MIN)), true, "the key landed after the refusal");
  assert.equal(shouldAutoBind(refused, NOW, ago(3 * MIN)), false, "a key that was already there did not answer it");
  assert.equal(shouldAutoBind(refused, NOW, null), false);
  const three = [row({ status: "failed", createdAt: ago(2 * MIN) }), row({ createdAt: ago(60 * MIN) }), row({ createdAt: ago(120 * MIN) })];
  assert.equal(shouldAutoBind(three, NOW, ago(1 * MIN)), false, "the daily cap still holds");
});

check("a failed bind is retried on the same schedule", () => {
  assert.equal(shouldAutoBind([row({ status: "failed", createdAt: ago(2 * MIN) })], NOW), false);
  assert.equal(shouldAutoBind([row({ status: "failed", createdAt: ago(11 * MIN) })], NOW), true);
});

check("a failed set_model is retried too", () => {
  assert.equal(shouldAutoBind([row({ kind: "set_model", status: "failed", createdAt: ago(11 * MIN) })], NOW), true);
});

check("three automatic attempts in a day is enough asking", () => {
  const three = [row({ createdAt: ago(11 * MIN) }), row({ createdAt: ago(60 * MIN) }), row({ createdAt: ago(120 * MIN) })];
  assert.equal(three.length, LLM_REBIND_MAX_PER_DAY);
  assert.equal(shouldAutoBind(three, NOW), false);
  assert.equal(shouldAutoBind(three.slice(0, 2), NOW), true, "two is still under the cap");
});

check("attempts older than a day do not count toward the cap", () => {
  const old = new Date(NOW.getTime() - 25 * 60 * 60_000);
  assert.equal(shouldAutoBind([row({ createdAt: ago(11 * MIN) }), row({ createdAt: old }), row({ createdAt: old })], NOW), true);
});

check("a person's own failed bind does not count toward the cap", () => {
  const history = [row({ createdAt: ago(11 * MIN) }), row({ createdAt: ago(20 * MIN), requestedByUserId: "u1" }), row({ createdAt: ago(30 * MIN), requestedByUserId: "u1" })];
  assert.equal(shouldAutoBind(history, NOW), true, "only one of the three was ours");
});

check("a bind that applied and whose binding was settled away is proposed again", () => {
  assert.equal(shouldAutoBind([row({ status: "applied", requestedByUserId: "u1" })], NOW), true);
});

check("an unbind that never took leaves the agent with no model, so it is bound", () => {
  assert.equal(shouldAutoBind([row({ kind: "unbind", status: "failed", requestedByUserId: "u1" })], NOW), true);
});

console.log("\nllmPushRetryPlan");

const SEC = 1_000;
function push(o: Partial<LlmPushAttempt> & { at?: number } = {}): LlmPushAttempt {
  const created = ago(o.at ?? 40 * SEC);
  return { status: "failed", createdAt: created, updatedAt: new Date(created.getTime() + 30 * SEC), boxFailed: true, ...o };
}

check("no push at all: nothing to retry", () => {
  assert.equal(llmPushRetryPlan([], NOW).kind, "idle");
});

check("the last push worked: nothing to retry", () => {
  assert.equal(llmPushRetryPlan([push({ status: "done", boxFailed: false }), push({ at: 5 * MIN })], NOW).kind, "idle");
});

check("a push on its way counts as applying", () => {
  const plan = llmPushRetryPlan([push({ status: "sent", at: 5 * SEC })], NOW);
  assert.equal(plan.kind, "in_flight");
  assert.equal(llmPushRetrying(plan), true);
});

check("the box did not answer: the first retry waits 30 s after the failure", () => {
  // Failed 10 s ago (created 40 s ago, settled after its 30 s): due in 20 s.
  const plan = llmPushRetryPlan([push({ at: 40 * SEC })], NOW);
  assert.equal(plan.kind, "waiting");
  assert.equal(llmPushRetrying(plan), true, "the console says Applying model… meanwhile");
  assert.equal(llmPushRetryPlan([push({ at: 61 * SEC })], NOW).kind, "due");
});

check("the wait doubles with each failure in the streak", () => {
  // Two failures: 60 s after the newest settled.
  const two = [push({ at: 70 * SEC }), push({ at: 3 * MIN })];
  assert.equal(llmPushRetryPlan(two, NOW).kind, "waiting", "40 s since it settled, 60 s needed");
  const later = [push({ at: 95 * SEC }), push({ at: 3 * MIN })];
  assert.equal(llmPushRetryPlan(later, NOW).kind, "due");
});

check("the whole window spent: stop and leave it failed", () => {
  const plan = llmPushRetryPlan([push({ at: 2 * MIN }), push({ at: 10 * MIN }), push({ at: LLM_PUSH_RETRY_WINDOW_MS })], NOW);
  assert.equal(plan.kind, "gave_up");
  assert.equal(llmPushRetrying(plan), false, "and the console stops saying applying");
});

check("a retry that came due but was never sent stops counting as applying once the window is over", () => {
  const plan = llmPushRetryPlan([push({ at: LLM_PUSH_RETRY_WINDOW_MS + MIN })], NOW);
  assert.equal(plan.kind, "gave_up");
});

check("a failure the firewall reported without a box failure is not ours to retry", () => {
  assert.equal(llmPushRetryPlan([push({ boxFailed: false, at: 5 * MIN })], NOW).kind, "idle");
});

check("an expired push in a box-failure streak is retried like a failure", () => {
  assert.equal(llmPushRetryPlan([push({ status: "expired", boxFailed: false, at: 4 * MIN }), push({ at: 6 * MIN })], NOW).kind, "due");
});

check("a success earlier ends the streak: only the failures after it count", () => {
  const plan = llmPushRetryPlan([push({ at: 61 * SEC }), push({ status: "done", boxFailed: false, at: 2 * 60 * MIN }), push({ at: 3 * 60 * MIN })], NOW);
  assert.equal(plan.kind, "due");
});

check("New agent says nothing about codes for a container firewall on this console's Docker", () => {
  assert.equal(newAgentCodeSentence("container", false), false);
  assert.equal(newAgentCodeSentence("container", true), false);
  // No firewall yet: one is made on the Docker server picked, as a container, so no codes either.
  assert.equal(newAgentCodeSentence("none", true), false);
});

check("New agent keeps the code sentence for every other firewall", () => {
  assert.equal(newAgentCodeSentence("other", false), true);
  assert.equal(newAgentCodeSentence("other", true), true, "a Hetzner or BYOC firewall sends codes wherever the agent runs");
  assert.equal(newAgentCodeSentence("none", false), true, "no firewall yet, agent at Hetzner");
  assert.equal(newAgentCodeSentence(undefined, true), true, "an older server's answer");
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
