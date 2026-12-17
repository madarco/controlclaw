/**
 * Pure tests for `planBoxSync`: matching an agent's bindings to what its box says it runs.
 * Run: npx tsx "app/(llm)/lib/box-sync.test.ts"
 */
import assert from "node:assert/strict";
import { LLM_CONFIRM_GRACE_MS, isAgentRefusal, isAgentTimeout, matchBoxRef, parseBoxModelRef, planBoxSync, type SyncBinding, type SyncCredential } from "./box-sync";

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

const NOW = new Date("2026-09-27T18:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;

// The production case (org FYn3…, agent "family"), strings exactly as the box reported them.
const CHATGPT_ON_BOX = "openai/gpt-5.6-sol@openai:controlclaw-chatgpt";
const KIMI_ON_BOX = "controlclaw/moonshotai/kimi-k2.6@controlclaw:included";

const INCLUDED: SyncCredential = { id: "c-included", provider: "controlclaw_included", state: "active" };
const CODEX: SyncCredential = { id: "c-codex", provider: "openai_codex", state: "active" };
const OPENAI: SyncCredential = { id: "c-openai", provider: "openai", state: "active" };
const ANTHROPIC: SyncCredential = { id: "c-anthropic", provider: "anthropic", state: "active" };

const kimi = (o: Partial<SyncBinding> = {}): SyncBinding => ({ id: "b-kimi", credentialId: INCLUDED.id, model: "controlclaw/moonshotai/kimi-k2.6", role: "primary", state: "active", ...o });
const codex = (o: Partial<SyncBinding> = {}): SyncBinding => ({ id: "b-codex", credentialId: CODEX.id, model: "openai/gpt-5.6-sol", role: "primary", state: "active", ...o });

const plan = (o: Partial<Parameters<typeof planBoxSync>[0]>) =>
  planBoxSync({ report: { primary: null, fallbacks: [] }, bindings: [], credentials: [INCLUDED, CODEX], settledAt: ago(10 * MIN), retrying: false, now: NOW, ...o });

console.log("refs");

check("a pinned ref splits into the bare model and our profile", () => {
  assert.deepEqual(parseBoxModelRef(CHATGPT_ON_BOX), { model: "openai/gpt-5.6-sol", profileId: "openai:controlclaw-chatgpt" });
  assert.deepEqual(parseBoxModelRef(KIMI_ON_BOX), { model: "controlclaw/moonshotai/kimi-k2.6", profileId: "controlclaw:included" });
  assert.deepEqual(parseBoxModelRef("openai/gpt-5.6-sol"), { model: "openai/gpt-5.6-sol", profileId: null });
});

check("the profile tells a ChatGPT login from an OpenAI key, though both are OpenClaw's openai", () => {
  const both = [INCLUDED, CODEX, OPENAI];
  assert.equal(matchBoxRef(CHATGPT_ON_BOX, both)?.credentialId, CODEX.id);
  assert.equal(matchBoxRef("openai/gpt-5.6-sol@openai:controlclaw", both)?.credentialId, OPENAI.id);
  assert.equal(matchBoxRef("openai/gpt-5.6-sol", both), null, "bare and ambiguous: left alone");
  assert.equal(matchBoxRef("openai/gpt-5.6-sol", [INCLUDED, CODEX])?.credentialId, CODEX.id, "bare but only one fits");
});

check("only an active credential matches", () => {
  assert.equal(matchBoxRef(CHATGPT_ON_BOX, [INCLUDED, { ...CODEX, state: "pending" }]), null);
  assert.equal(matchBoxRef(CHATGPT_ON_BOX, [INCLUDED, { ...CODEX, state: "failed" }]), null);
});

check("the firewall's timeout is recognised by flag or by its message", () => {
  assert.equal(isAgentTimeout({ vmId: "v", error: "The agent did not answer in time." } as { error: string }), true);
  assert.equal(isAgentTimeout({ error: "anything", timedOut: true }), true);
  assert.equal(isAgentTimeout({ error: "openclaw config set failed: exit 1" }), false);
});

check("a box that answered no is a refusal; a timeout or an unreachable box is not", () => {
  // Production, 2026-10-08, from a firewall that sends no `refused` flag yet.
  assert.equal(isAgentRefusal({ error: "agent 500: model: config.patch would remove entries from array path(s): agents.defaults.model.fallbacks" }), true);
  assert.equal(isAgentRefusal({ error: "anything", refused: true }), true);
  assert.equal(isAgentRefusal({ error: "agent 500: x", timedOut: true }), false);
  assert.equal(isAgentRefusal({ error: "The agent is not running. Start it and try again." }), false);
  assert.equal(isAgentRefusal({ error: "fetch failed" }), false, "a new agent before its certificate exists (T-103) is retried, not failed");
});

console.log("planBoxSync");

check("production: the rows say Kimi, the box runs ChatGPT with Kimi as fallback — the rows follow the box", () => {
  const p = plan({
    report: { primary: CHATGPT_ON_BOX, fallbacks: [KIMI_ON_BOX] },
    bindings: [kimi(), codex({ role: null, state: "removed" })],
  });
  assert.equal(p.kind, "sync");
  if (p.kind !== "sync") return;
  assert.deepEqual(p.primary, { credentialId: CODEX.id, model: "openai/gpt-5.6-sol" });
  assert.deepEqual(p.secondary, { credentialId: INCLUDED.id, model: "controlclaw/moonshotai/kimi-k2.6", onBox: true });
  assert.deepEqual(p.drop, []);
  assert.equal(p.moved, true, "goes on the Activity page");
});

check("rows that already match the box: nothing to do", () => {
  const p = plan({ report: { primary: CHATGPT_ON_BOX, fallbacks: [KIMI_ON_BOX] }, bindings: [codex(), kimi({ role: "secondary" })] });
  assert.equal(p.kind, "none");
});

check("a pending binding the box already shows is confirmed, quietly", () => {
  const p = plan({ report: { primary: CHATGPT_ON_BOX, fallbacks: [KIMI_ON_BOX] }, bindings: [codex({ state: "pending" }), kimi({ role: "secondary" })], settledAt: ago(10_000) });
  assert.equal(p.kind, "sync");
  if (p.kind === "sync") assert.equal(p.moved, false);
});

check("a push that timed out: the box has not caught up yet, so wait", () => {
  const p = plan({ report: { primary: KIMI_ON_BOX, fallbacks: [] }, bindings: [codex({ state: "pending" }), kimi({ role: "secondary" })], settledAt: ago(MIN) });
  assert.equal(p.kind, "wait");
});

check("…and past the grace period it was not taken", () => {
  const p = plan({ report: { primary: KIMI_ON_BOX, fallbacks: [] }, bindings: [codex({ state: "pending" }), kimi({ role: "secondary" })], settledAt: ago(LLM_CONFIRM_GRACE_MS + 1) });
  assert.deepEqual(p, { kind: "not_taken", bindingIds: ["b-codex"] });
});

check("a failed binding being re-sent: wait; after the retries: leave the failure showing", () => {
  const bindings = [codex({ state: "failed" }), kimi({ role: "secondary" })];
  assert.equal(plan({ report: { primary: KIMI_ON_BOX, fallbacks: [] }, bindings, retrying: true }).kind, "wait");
  assert.equal(plan({ report: { primary: KIMI_ON_BOX, fallbacks: [] }, bindings }).kind, "none");
});

check("a failed binding the box does run is made active", () => {
  const p = plan({ report: { primary: CHATGPT_ON_BOX, fallbacks: [] }, bindings: [codex({ state: "failed" })], retrying: true });
  assert.equal(p.kind, "sync");
  if (p.kind === "sync") assert.equal(p.moved, false);
});

check("a main model we do not hold on the box: the rows are left alone", () => {
  assert.equal(plan({ report: { primary: "anthropic/claude-opus-5@anthropic:someone-else", fallbacks: [] }, bindings: [kimi()] }).kind, "none");
  assert.equal(plan({ report: { primary: null, fallbacks: [] }, bindings: [kimi()] }).kind, "none");
});

check("another model of the same provider on the box: the model follows", () => {
  const p = plan({ report: { primary: "openai/gpt-5.5@openai:controlclaw-chatgpt", fallbacks: [] }, bindings: [codex()] });
  assert.equal(p.kind, "sync");
  if (p.kind === "sync") {
    assert.equal(p.primary.model, "openai/gpt-5.5");
    assert.equal(p.moved, true);
  }
});

check("a legacy openai-codex/ ref in the rows is the same model as openai/ on the box", () => {
  const p = plan({ report: { primary: CHATGPT_ON_BOX, fallbacks: [] }, bindings: [codex({ model: "openai-codex/gpt-5.6-sol" })] });
  assert.equal(p.kind, "none");
});

check("no fallback on the box: the old fallback goes", () => {
  const p = plan({ report: { primary: CHATGPT_ON_BOX, fallbacks: [] }, bindings: [codex(), kimi({ role: "secondary" })] });
  assert.equal(p.kind, "sync");
  if (p.kind === "sync") {
    assert.equal(p.secondary, null);
    assert.deepEqual(p.drop, ["b-kimi"]);
  }
});

check("a fallback we cannot name keeps the old one in its slot", () => {
  const anth: SyncBinding = { id: "b-anth", credentialId: ANTHROPIC.id, model: "anthropic/claude-opus-5", role: "secondary", state: "active" };
  const p = plan({ report: { primary: CHATGPT_ON_BOX, fallbacks: ["google/gemini-3@google:not-ours"] }, bindings: [codex(), anth], credentials: [INCLUDED, CODEX, ANTHROPIC] });
  assert.equal(p.kind, "none");
});

check("swapped on the box: main and fallback trade places", () => {
  const p = plan({ report: { primary: KIMI_ON_BOX, fallbacks: [CHATGPT_ON_BOX] }, bindings: [codex(), kimi({ role: "secondary" })] });
  assert.equal(p.kind, "sync");
  if (p.kind === "sync") {
    assert.equal(p.primary.credentialId, INCLUDED.id);
    assert.equal(p.secondary?.credentialId, CODEX.id);
    assert.equal(p.moved, true);
  }
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
