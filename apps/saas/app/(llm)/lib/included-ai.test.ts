/**
 * Unit tests for the included AI tokens' arithmetic (no DB, no network).
 * Run: npx tsx "app/(llm)/lib/included-ai.test.ts"
 */
import assert from "node:assert/strict";
import { budgetUsdFor, formatTokens, includedAiMeter, INCLUDED_BASE_URL, INCLUDED_DEFAULT_MODEL, INCLUDED_EMBEDDING_MODEL, INCLUDED_EMBEDDING_MODEL_IDS, INCLUDED_MODELS, includedMemorySearch, includedProviderBlock, nextResetAt, tokensForUsd, weightOf } from "./included-ai";
import { catalogEntry, memoryMatches, memorySearchLine, providerBlockMatches, wantedMemoryOf } from "./llm.schema";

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

console.log("included AI tokens");

t("a plan's allowance becomes a dollar budget, never below the gateway's minimum", () => {
  assert.equal(budgetUsdFor(5_000_000), 5);
  assert.equal(budgetUsdFor(30_000_000), 30);
  assert.equal(budgetUsdFor(250_000), 1, "a tiny allowance still asks for the $1 minimum");
});

t("spend converts back to weighted tokens", () => {
  assert.equal(tokensForUsd(1.234567), 1_234_567);
  assert.equal(tokensForUsd(0), 0);
});

t("a model's weight is its price over $0.000001, per token kind", () => {
  // Kimi K2.6 and Opus 5 as the gateway lists them.
  assert.deepEqual(
    weightOf({
      input: "0.00000095",
      output: "0.000004",
      input_cache_read: "0.00000016",
    }),
    { input: 0.95, output: 4, cacheRead: 0.16 },
  );
  assert.deepEqual(weightOf({ input: "0.000005", output: "0.000025" }), {
    input: 5,
    output: 25,
    cacheRead: null,
  });
  assert.equal(weightOf(undefined), null, "a model with no price has no weight");
  assert.equal(weightOf({ input: "nope", output: "1" }), null);
});

t("an Opus token really does cost about 6x a Kimi token", () => {
  const kimi = weightOf({ input: "0.00000095", output: "0.000004" })!;
  const opus = weightOf({ input: "0.000005", output: "0.000025" })!;
  assert.ok(opus.output / kimi.output > 6);
});

t("budgets reset on the first of the next month, in UTC", () => {
  assert.equal(nextResetAt(new Date("2026-09-18T22:00:00Z")).toISOString(), "2026-10-01T00:00:00.000Z");
  assert.equal(nextResetAt(new Date("2026-12-31T23:59:59Z")).toISOString(), "2027-01-01T00:00:00.000Z");
});

t("token counts read like a person would say them", () => {
  assert.equal(formatTokens(5_000_000), "5M");
  assert.equal(formatTokens(1_240_000), "1.2M");
  assert.equal(formatTokens(12_400), "12K");
  assert.equal(formatTokens(430), "430");
});

t("the provider block lists exactly the allowed models, over https", () => {
  const block = includedProviderBlock();
  assert.ok(block.baseUrl.startsWith("https://"));
  assert.deepEqual(
    block.models.map((m) => m.id),
    INCLUDED_MODELS.map((m) => m.id),
  );
  assert.equal(INCLUDED_DEFAULT_MODEL, `controlclaw/${INCLUDED_MODELS[0].id}`);
  for (const m of INCLUDED_MODELS) assert.match(m.id, /^[a-z0-9-]+\/[A-Za-z0-9._-]+$/, `${m.id} is a gateway model id`);
});

t("every included model asks for a prompt cache key; only Claude gets Anthropic cache markers", () => {
  for (const m of includedProviderBlock().models) {
    assert.equal(m.compat.supportsPromptCacheKey, true, m.id);
    assert.equal(m.compat.cacheControlFormat, m.id.startsWith("anthropic/") ? "anthropic" : undefined, m.id);
  }
  assert.ok(includedProviderBlock().models.some((m) => m.compat.cacheControlFormat === "anthropic"), "the Claude entries are still on the list");
});

t("providerBlockMatches: a box from before the switches is behind, the current block is not, an old agent is left alone", () => {
  const wanted = includedProviderBlock();
  const asReported = (compat: (id: string) => Record<string, unknown> | null) => [{ provider: "controlclaw", models: wanted.models.map((m) => ({ id: m.id, compat: compat(m.id) })) }];
  assert.equal(providerBlockMatches(undefined, "controlclaw", wanted), true, "no `blocks` at all: an agent build that cannot say");
  assert.equal(providerBlockMatches(asReported(() => null), "controlclaw", wanted), false);
  assert.equal(providerBlockMatches(asReported((id) => ({ ...wanted.models.find((m) => m.id === id)!.compat })), "controlclaw", wanted), true);
  // Key order is not a difference.
  assert.equal(providerBlockMatches(asReported((id) => (id.startsWith("anthropic/") ? { cacheControlFormat: "anthropic", supportsPromptCacheKey: true } : { supportsPromptCacheKey: true })), "controlclaw", wanted), true);
  assert.equal(providerBlockMatches([], "controlclaw", wanted), false, "a box with no block for the provider");
  const short = asReported((id) => ({ ...wanted.models.find((m) => m.id === id)!.compat }));
  short[0].models.pop();
  assert.equal(providerBlockMatches(short, "controlclaw", wanted), false, "a model missing from the list");
});

t("memory search points at the gateway with OpenAI's small embedding model", () => {
  const m = includedMemorySearch();
  assert.equal(m.provider, "openai-compatible");
  assert.equal(m.baseUrl, INCLUDED_BASE_URL);
  assert.ok(m.baseUrl.startsWith("https://"));
  // The same model OpenClaw reaches for on a direct OpenAI key, so both routes build the same
  // vectors — and spelled the way OpenAI's own API takes it, since the model string is half of
  // what OpenClaw ties a built index to. The gateway resolves either spelling.
  assert.equal(m.model, "text-embedding-3-small");
  assert.equal(m.model, INCLUDED_EMBEDDING_MODEL.id);
});

t("the proxy lets the embedding model through, and nobody can pick it as a model to answer with", () => {
  const entry = catalogEntry("controlclaw_included");
  // Both spellings: OpenClaw sends the configured one, the gateway lists the prefixed one, and an
  // allow-list missing the spelling actually sent is no recall at all, not keyword-only recall.
  for (const id of INCLUDED_EMBEDDING_MODEL_IDS) assert.ok(entry.included!.allowedModels.includes(id), `${id} is refused at the proxy`);
  assert.deepEqual(INCLUDED_EMBEDDING_MODEL_IDS, ["text-embedding-3-small", "openai/text-embedding-3-small"]);
  assert.ok(!INCLUDED_MODELS.some((m) => m.id === INCLUDED_EMBEDDING_MODEL.id));
  assert.ok(!includedProviderBlock().models.some((m) => m.id === INCLUDED_EMBEDDING_MODEL.id));
});

t("only a provider that serves embeddings on the host the proxy swaps gets a memory block", () => {
  assert.ok(catalogEntry("controlclaw_included").memory, "the included tokens pay for embeddings");
  // `memory` says "this credential's own endpoint serves embeddings", not "this agent gets memory
  // search" — every one of these is given the included tokens' block by `wantedMemoryOf` instead.
  // Pointing an agent at its own credential here would be the prod bug T-94 fixed: a ChatGPT
  // subscription's OAuth token is not a Platform API key, and embeddings with one are refused
  // outright (`invalid_issuer`), which for an explicit provider is no recall at all.
  assert.equal(catalogEntry("openai").memory, undefined, "resolves its own embeddings from the auth profile");
  assert.equal(catalogEntry("openai_codex").memory, undefined, "a ChatGPT subscription has no embeddings API");
  assert.equal(catalogEntry("anthropic").memory, undefined);
  assert.equal(catalogEntry("google").memory, undefined);
  assert.equal(catalogEntry("openrouter").memory, undefined);
});

t("the sweep converges: nothing wanted is never chased, whatever the box has set", () => {
  const wanted = catalogEntry("controlclaw_included").memory!;
  const box = { provider: wanted.provider, model: wanted.model };

  assert.equal(memoryMatches(box, wanted), true);
  assert.equal(memoryMatches({ provider: null, model: null }, wanted), false, "should have it and does not");
  assert.equal(memoryMatches({ ...box, indexError: "sqlite-vec is not loaded" }, wanted), false, "paused vectors are not recall");
  // A rotated key does not change what the sweep chases: the box reports neither, and the apply
  // is what notices. What matters here is that a settled box is left alone.
  assert.equal(memoryMatches({ provider: "openai-compatible", model: "some-other-model" }, wanted), false);

  // Nothing pays for embeddings. OpenClaw's own docs tell people to set `provider: "none"` for
  // deliberate keyword-only recall, and a box carrying anything hand-set must not be pushed at
  // every hour for ever — the clear rides on the change that caused it, not on the sweep.
  for (const set of [null, "none", "ollama"]) {
    assert.equal(memoryMatches({ provider: set, model: null }, null), true, `provider ${set} is nobody's business`);
  }
});

t("an agent's own embedding provider is not claimed as ours, and not called keyword either", () => {
  assert.match(memorySearchLine("semantic"), /included AI tokens/);
  assert.match(memorySearchLine("semantic-own"), /set on this agent/);
  assert.doesNotMatch(memorySearchLine("semantic-own"), /included AI tokens/, "we did not pay for it");
  assert.match(memorySearchLine("starting"), /being set up/);
  assert.match(memorySearchLine("keyword"), /keyword only/);
  // An agent on its own OpenAI key already searches by meaning, so it must not be told it is off
  // and offered what it has: OpenClaw resolves those embeddings from the key and writes no config,
  // which from here looks exactly like keyword-only and is not.
  assert.match(memorySearchLine("semantic-key"), /^Search by meaning: on/);
  assert.match(memorySearchLine("semantic-key"), /your own OpenAI key/);
  assert.doesNotMatch(memorySearchLine("semantic-key"), /included AI tokens/, "we did not pay for it");
});

t("the off line offers only what the reader can actually do", () => {
  // An organisation with a provider key of its own is never handed the tokens by itself — that
  // would be a confirmation code about a change nobody asked for — so this is the one line that
  // points at the button.
  assert.match(memorySearchLine("keyword-can-enable"), /Turn on your plan’s included AI tokens/);
  assert.match(memorySearchLine("keyword-can-enable"), /Settings → Model providers/);
  assert.match(memorySearchLine("keyword-can-enable"), /whatever model it answers with/, "the point of turning them on");
  // A month that is used up must not be told to turn on what is already on.
  assert.doesNotMatch(memorySearchLine("keyword-exhausted"), /Turn on/);
  assert.match(memorySearchLine("keyword-exhausted"), /used up/);
  assert.match(memorySearchLine("keyword-exhausted"), /1st/, "it comes back with the allowance");
  assert.match(memorySearchLine("keyword-exhausted"), /Keyword search still works/);
  // And no plan at all offers nothing, because there is nothing to offer.
  assert.doesNotMatch(memorySearchLine("keyword"), /Turn on/);
  assert.match(memorySearchLine("keyword"), /keyword only/);
});

/** What `includedEmbeddingsFor` returns when the organisation's allowance can pay, and cannot. */
const INCLUDED_ON = { credentialId: "cred_included" };
/** Exhausted, revoked, no plan: all three come back null. */
const INCLUDED_OFF = null;

t("only a live binding on a paying credential counts as wanting memory search", () => {
  const paying = { provider: "controlclaw_included" as const, state: "active" };
  assert.ok(wantedMemoryOf([paying], INCLUDED_ON));
  // A binding the box never took is not a model the agent answers with. The sweep and the push
  // have to agree about this, or they contradict each other on every hourly run.
  assert.deepEqual(wantedMemoryOf([{ ...paying, state: "failed" }], INCLUDED_ON), wantedMemoryOf([], INCLUDED_ON), "not as a model; the org still pays");
  assert.equal(wantedMemoryOf([{ ...paying, state: "removed" }], INCLUDED_OFF), null);
  // Wherever it sits: an agent on its own OpenAI key with the included tokens as the fallback
  // still gets memory search, through the credential it answers with.
  assert.ok(wantedMemoryOf([{ provider: "openai", state: "active" }, paying], INCLUDED_ON));
  // With nothing to pay for embeddings, the two subscription credentials get nothing written.
  assert.equal(wantedMemoryOf([{ provider: "openai", state: "active" }, { provider: "openai_codex", state: "active" }], INCLUDED_OFF), null);
});

/**
 * The descriptor matrix (T-94): every credential an agent can answer with, against the
 * organisation's included tokens being able to pay, unable to pay, or absent.
 *
 *
 * The rule under test is that the answering credential no longer decides on its own. What decides
 * is: does this credential bring its own embeddings endpoint (the included tokens), does OpenClaw
 * find one by itself (an OpenAI key), or does the organisation's included key pay (everything
 * else, including an agent with no model at all).
 */
t("descriptor matrix: the included tokens pay for embeddings whatever the agent answers with", () => {
  const answering: Array<{ provider: Parameters<typeof catalogEntry>[0]; label: string }> = [
    { provider: "openai_codex", label: "a ChatGPT/Codex subscription" },
    { provider: "anthropic", label: "a Claude subscription" },
    { provider: "google", label: "a Gemini key" },
    { provider: "openrouter", label: "an OpenRouter key" },
    { provider: "vercel_gateway", label: "an AI Gateway key of their own" },
  ];
  for (const { provider, label } of answering) {
    const on = wantedMemoryOf([{ provider, state: "active" }], INCLUDED_ON);
    assert.ok(on, `${label} should get the included embeddings block`);
    assert.equal(on.provider, "openai-compatible");
    assert.equal(on.model, INCLUDED_EMBEDDING_MODEL.id);
    assert.equal(on.baseUrl, INCLUDED_BASE_URL);
    // The nightly sweep runs on the model the agent *answers* with, which is not ours to pay for,
    // so it keeps OpenClaw's own default rather than the `false` we impose on our own tokens.
    assert.equal(on.dreaming, true, `${label} keeps its own dreaming setting`);
    assert.equal(wantedMemoryOf([{ provider, state: "active" }], INCLUDED_OFF), null, `${label} with no included AI is keyword only`);
  }
});

t("descriptor matrix: an agent with no model at all still searches by meaning", () => {
  const none = wantedMemoryOf([], INCLUDED_ON);
  assert.ok(none, "no model is not a reason to lose recall — it still writes memory files");
  assert.equal(none.model, INCLUDED_EMBEDDING_MODEL.id);
  assert.equal(wantedMemoryOf([], INCLUDED_OFF), null);
});

t("descriptor matrix: an own OpenAI key is left exactly as it is", () => {
  // OpenClaw resolves embeddings from the key itself. Writing our block over that would move the
  // index onto another adapter and force a full rebuild, for the same vectors and somebody else's
  // bill — so the included tokens are not offered to it even when they could pay.
  assert.equal(wantedMemoryOf([{ provider: "openai", state: "active" }], INCLUDED_ON), null);
  assert.equal(wantedMemoryOf([{ provider: "openai", state: "active" }], INCLUDED_OFF), null);
  assert.ok(catalogEntry("openai").ownEmbeddings, "the catalog is where that fact lives");
  // A fallback counts as much as a main model: it is a credential the agent answers with.
  assert.equal(wantedMemoryOf([{ provider: "openai_codex", state: "active" }, { provider: "openai", state: "active" }], INCLUDED_ON), null);
});

t("descriptor matrix: answering on the included tokens keeps dreaming off", () => {
  // Then the sweep's completions come out of the same allowance the agent answers on, which is
  // ours, and it is measured at a fifth of a Starter plan a month.
  const own = wantedMemoryOf([{ provider: "controlclaw_included", state: "active" }], INCLUDED_ON);
  assert.ok(own);
  assert.equal(own.dreaming, false);
});

t("descriptor matrix: an allowance that cannot pay takes the block off, even for its own agents", () => {
  // The binding is not enough: an agent answering ON the included tokens must lose the block too
  // when the month is used up. Left on, every embedding request comes back 402 and OpenClaw
  // reports `memory_search` unavailable — no recall at all, where the point was keyword recall.
  assert.equal(wantedMemoryOf([{ provider: "controlclaw_included", state: "active" }], INCLUDED_OFF), null);
  // And it comes back with the allowance on the 1st.
  assert.ok(wantedMemoryOf([{ provider: "controlclaw_included", state: "active" }], INCLUDED_ON));
});

t("descriptor matrix: a dead binding does not stop the included tokens paying", () => {
  // A ChatGPT login the box refused is not a model the agent answers with, but the organisation's
  // embeddings do not depend on it — the agent still has memory files worth searching.
  assert.ok(wantedMemoryOf([{ provider: "openai_codex", state: "failed" }], INCLUDED_ON));
  // An OpenAI key the box never took is not a live `ownEmbeddings` either, so ours applies.
  assert.ok(wantedMemoryOf([{ provider: "openai", state: "failed" }], INCLUDED_ON));
});

t("usage meter: a bar only while the agents run on the included AI", () => {
  const base = { available: true, usedTokens: 4_300_000, includedTokens: 5_000_000 };
  assert.deepEqual(includedAiMeter({ ...base, state: "active" }), { usedTokens: 4_300_000, includedTokens: 5_000_000, percent: 86 });
  assert.equal(includedAiMeter({ ...base, state: "exhausted", usedTokens: 5_100_000 })?.percent, 102);
  assert.ok(includedAiMeter({ ...base, state: "starting" }));
  // A new organization whose firewall will create the key by itself: on, at zero.
  assert.equal(includedAiMeter({ ...base, usedTokens: 0, state: "off", startsAutomatically: true })?.percent, 0);
  // Turned off, failed, or a plan with none: the agents run on their own keys, so no bar.
  assert.equal(includedAiMeter({ ...base, state: "off" }), null);
  assert.equal(includedAiMeter({ ...base, state: "failed" }), null);
  assert.equal(includedAiMeter({ ...base, state: "disabled" }), null);
  assert.equal(includedAiMeter({ ...base, available: false, state: "active" }), null);
  assert.equal(includedAiMeter(null), null);
  // No allowance to divide by.
  assert.equal(includedAiMeter({ ...base, includedTokens: 0, state: "active" })?.percent, 0);
  // A top-up adds to the plan's tokens: one pot.
  assert.deepEqual(includedAiMeter({ ...base, state: "active", topupTokens: 5_000_000 }), { usedTokens: 4_300_000, includedTokens: 10_000_000, percent: 43 });
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
