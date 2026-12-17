/**
 * Unit tests for AI usage's arithmetic: prices, who paid, the forecast, the packs (no DB).
 * Run: npx tsx "app/(llm)/lib/ai-usage.test.ts"
 */
import assert from "node:assert/strict";
import { billingOf, costUsd, credentialProviderOf, forecast, formatUsd, priceOf, TOPUP_AMOUNTS_USD, topupFor, topupTokens } from "./ai-usage";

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

console.log("AI usage");

t("the included tokens, keys and subscriptions are told apart", () => {
  assert.equal(billingOf(credentialProviderOf("controlclaw", ""), null), "included");
  assert.equal(billingOf(credentialProviderOf("openai", "openai-responses"), "api_key"), "key");
  assert.equal(billingOf(credentialProviderOf("openai", "openai-codex-responses"), "oauth"), "subscription");
  assert.equal(billingOf(credentialProviderOf("anthropic", "anthropic-messages"), "token"), "subscription");
  assert.equal(billingOf(credentialProviderOf("anthropic", "anthropic-messages"), "api_key"), "key");
  assert.equal(billingOf(credentialProviderOf("vercel-ai-gateway", ""), "api_key"), "key");
  assert.equal(billingOf(credentialProviderOf("my-local-llm", ""), null), "other");
});

// What agents really send for a ChatGPT sign-in (OpenClaw 2026.11.3, 2026-11-16): provider `openai`,
// api `openai-responses` on prod's agents (the same as an OpenAI key) and `openai-chatgpt-responses`
// on a new one. Run rows carry no api at all.
const creds = (org: Record<string, string>, agent: Record<string, string> = {}) => ({ org: new Map(Object.entries(org)), agent: new Map(Object.entries(agent)) });
const who = (api: string, c: ReturnType<typeof creds>) => {
  const p = credentialProviderOf("openai", api, c);
  return `${p}:${billingOf(p, p ? c.org.get(p) : null)}`;
};

t("a ChatGPT-signed-in agent is the subscription, though OpenClaw records openai-responses", () => {
  // A customer's agent: ChatGPT is the agent's primary, no OpenAI key; gpt-6-sol and gpt-6-astra alike.
  const family = creds({ openai_codex: "oauth", controlclaw_included: "api_key" }, { openai_codex: "primary", controlclaw_included: "secondary" });
  assert.equal(who("openai-responses", family), "openai_codex:subscription");
  assert.equal(who("", family), "openai_codex:subscription", "a run row has no api");
  // A new agent on 2026.11.3 (the dev pair, 2026-11-16) records the ChatGPT transport itself.
  assert.equal(who("openai-chatgpt-responses", family), "openai_codex:subscription");
  // customer-A: ChatGPT is only the fallback of one agent; another agent with no OpenAI binding at all.
  assert.equal(who("openai-responses", creds({ openai_codex: "oauth" }, { openai_codex: "secondary" })), "openai_codex:subscription");
  assert.equal(who("openai-responses", creds({ openai_codex: "oauth" })), "openai_codex:subscription", "the org's only OpenAI credential");
  assert.equal(who("openai-agents", creds({ openai_codex: "oauth" })), "openai_codex:subscription", "the Agents API harness");
});

t("an OpenAI key stays pay per use, and an org with both goes by the agent's binding", () => {
  assert.equal(who("openai-responses", creds({ openai: "api_key" }, { openai: "primary" })), "openai:key");
  assert.equal(who("openai-responses", creds({ openai: "api_key" })), "openai:key");
  const both = { openai: "api_key", openai_codex: "oauth" };
  assert.equal(who("openai-responses", creds(both, { openai_codex: "primary" })), "openai_codex:subscription");
  assert.equal(who("openai-responses", creds(both, { openai: "primary" })), "openai:key");
  assert.equal(who("openai-responses", creds(both, { openai: "secondary", openai_codex: "primary" })), "openai_codex:subscription", "bound to both: the primary");
  assert.equal(who("openai-responses", creds(both, { controlclaw_included: "primary" })), "openai:key", "bound to neither: the transport, which says key");
  assert.equal(who("openai-codex-responses", creds(both)), "openai_codex:subscription", "an older OpenClaw that named Codex");
});

t("other providers do not depend on the bindings", () => {
  const c = creds({ anthropic: "token", controlclaw_included: "api_key", openai_codex: "oauth" }, { openai_codex: "primary" });
  assert.equal(billingOf(credentialProviderOf("anthropic", "anthropic-messages", c), "token"), "subscription");
  assert.equal(billingOf(credentialProviderOf("controlclaw", "openai-completions", c), "api_key"), "included", "a fallback on the included tokens");
  assert.equal(billingOf("openai", "oauth"), "subscription", "an OpenAI credential that is a sign-in");
});

t("prices are found by gateway id, by vendor and by Anthropic's own spelling", () => {
  assert.equal(priceOf("controlclaw", "moonshotai/kimi-k2.6")?.id, "moonshotai/kimi-k2.6");
  assert.equal(priceOf("openai", "gpt-5.4-mini")?.id, "openai/gpt-5.4-mini");
  assert.equal(priceOf("anthropic", "claude-haiku-4-5-20251001")?.id, "anthropic/claude-haiku-4.5");
  assert.equal(priceOf("anthropic", "claude-sonnet-5")?.id, "anthropic/claude-sonnet-5");
  assert.equal(priceOf("my-local-llm", "llama-local-7b"), null);
});

t("cost counts cache reads at their own price and output at its", () => {
  const p = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
  assert.equal(costUsd(p, { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }), 1);
  assert.equal(costUsd(p, { input: 0, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 }), 5.1);
  assert.equal(costUsd({ input: 2, output: 4 }, { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0 }), 2, "no cache price: input price");
  assert.equal(costUsd(null, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), null);
});

t("top-ups are dollars at cost, converted at the allowance's rate, and the smallest covering one is picked", () => {
  assert.deepEqual([...TOPUP_AMOUNTS_USD], [10, 25, 50]);
  assert.equal(topupTokens(10), 10_000_000, "$10 is 10M weighted tokens, as the plan's allowance counts them");
  assert.deepEqual(topupFor(3), { amount: 10, covers: true });
  assert.deepEqual(topupFor(10.01), { amount: 25, covers: true });
  assert.deepEqual(topupFor(80), { amount: 50, covers: false });
});

const H = 60 * 60_000;
const D = 24 * H;
const now = Date.UTC(2026, 10, 15, 12);
const resetAt = Date.UTC(2026, 11, 1);

t("no forecast under a day of samples", () => {
  assert.equal(forecast({ samples: [{ at: now - 2 * H, usedUsd: 1 }, { at: now, usedUsd: 2 }], now, usedUsd: 2, availableUsd: 5, resetAt }), null);
});

t("a steady $0.50 a day runs a $5 allowance out before the reset and names the pack", () => {
  const samples = Array.from({ length: 8 }, (_, i) => ({ at: now - (7 - i) * D, usedUsd: 0.5 * i }));
  const f = forecast({ samples, now, usedUsd: 3.5, availableUsd: 5, resetAt })!;
  assert.equal(f.basisDays, 7);
  assert.equal(f.perDay, 500_000);
  // 15.5 days left: 3.5 + 7.75 = $11.25 by the reset.
  assert.equal(f.monthTokens, 11_250_000);
  assert.equal(f.runsOutAt, new Date(now + 3 * D).toISOString());
  assert.equal(f.shortTokens, 6_250_000);
  assert.equal(f.shortUsd, 6.25);
  assert.equal(f.topup, 10);
});

t("a month that fits has no shortfall and no run-out day", () => {
  const samples = [{ at: now - 2 * D, usedUsd: 0.1 }, { at: now, usedUsd: 0.2 }];
  const f = forecast({ samples, now, usedUsd: 0.2, availableUsd: 5, resetAt })!;
  assert.equal(f.shortTokens, 0);
  assert.equal(f.runsOutAt, null);
  assert.equal(f.topup, null);
});

t("the reset on the 1st is new use, not a negative day", () => {
  const n = Date.UTC(2026, 11, 2, 12);
  const samples = [
    { at: n - 3 * D, usedUsd: 4 },
    { at: n - 2 * D, usedUsd: 4.5 },
    { at: n - 1 * D, usedUsd: 0.5 },
    { at: n, usedUsd: 1 },
  ];
  const f = forecast({ samples, now: n, usedUsd: 1, availableUsd: 5, resetAt: Date.UTC(2027, 0, 1) })!;
  assert.equal(f.perDay, 500_000);
});

t("used up already: it runs out now", () => {
  const samples = [{ at: now - 2 * D, usedUsd: 4 }, { at: now, usedUsd: 5 }];
  const f = forecast({ samples, now, usedUsd: 5, availableUsd: 5, resetAt })!;
  assert.equal(f.runsOutAt, new Date(now).toISOString());
});

t("dollars read as people write them", () => {
  assert.equal(formatUsd(4.2), "$4.20");
  assert.equal(formatUsd(0.004), "< $0.01");
  assert.equal(formatUsd(1234.5), "$1,234.50");
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
