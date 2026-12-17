import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CURATED_MODELS,
  MAX_MODEL_CHOICES,
  RECOMMENDED_MODEL,
  agentModelOptions,
  modelChoices,
  modelChoicesFromCatalog,
  modelOffered,
  recommendedModelRef,
} from "./model-choices";
import { catalogEntry } from "./llm.schema";
import { doctorSelectedModel, withLiveModels, type DoctorView } from "@/app/(doctor)/lib/doctor.schema";

// Shaped like an agent's `GET /llm/models?provider=openai` on OpenClaw 2026.9.9, plus the
// non-chat entries a full catalog can carry.
const openaiCatalog = [
  { id: "openai/gpt-6-astra", name: "GPT-6 Astra" },
  { id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol" },
  { id: "openai/gpt-6-sol", name: "GPT-6 Sol" },
  { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol" },
  { id: "openai/gpt-5.5-pro", name: "gpt-5.5-pro" },
  { id: "openai/gpt-5.4", name: "GPT-5.4" },
  { id: "openai/gpt-5.4-mini", name: "GPT-5.4 Mini" },
  { id: "openai/gpt-5.4-nano", name: "GPT-5.4 Nano" },
  { id: "openai/gpt-4o", name: "GPT-4o" },
  { id: "openai/gpt-4o-mini-tts", name: "TTS" },
  { id: "openai/gpt-4o-transcribe", name: "Transcribe" },
  { id: "openai/gpt-image-2", name: "Image" },
  { id: "openai/chat-latest", name: "ChatGPT latest" },
  { id: "openai/gpt-6.1-sol", name: "duplicate" },
];
const anthropicCatalog = [
  { id: "anthropic/claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "anthropic/claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "anthropic/claude-haiku-4-5", name: "Claude Haiku 4.5" },
  { id: "openai/gpt-6.1-sol", name: "wrong provider" },
  { id: "anthropic/vendor/claude-x", name: "nested" },
];

test("OpenAI key: GPT chat models from GPT-5 on, recommended first, bare ids", () => {
  const models = modelChoicesFromCatalog("openai", openaiCatalog)!;
  assert.deepEqual(models.map((m) => m.id), ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-5.6-sol", "gpt-5.5-pro", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano"]);
  assert.equal(models[0].name, "GPT-6.1 Sol");
  assert.equal(models.find((m) => m.id === "gpt-5.5-pro")!.name, "gpt-5.5-pro");
});

test("ChatGPT subscription: no Pro or Nano tiers, nothing the Codex route retired", () => {
  const models = modelChoicesFromCatalog("openai_codex", openaiCatalog)!;
  assert.deepEqual(models.map((m) => m.id), ["gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-5.6-sol"]);
  for (const id of ["gpt-5.5", "gpt-5.6-terra", "gpt-6-luna", "gpt-6.1-sol"]) assert.ok(modelOffered("openai_codex", id), id);
  for (const id of ["gpt-5.4", "gpt-5.4-mini", "gpt-5", "gpt-5.5-pro", "gpt-4o", "o3", "claude-opus-5"]) assert.ok(!modelOffered("openai_codex", id), id);
});

test("Anthropic: Claude models only, Opus 5.5 first", () => {
  assert.deepEqual(modelChoicesFromCatalog("anthropic", anthropicCatalog)!.map((m) => m.id), ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"]);
  assert.ok(!modelOffered("anthropic", "gpt-6.1-sol"));
});

test("a catalog without the recommended model keeps its own order", () => {
  const models = modelChoicesFromCatalog("openai_codex", [{ id: "openai/gpt-6-sol", name: "GPT-6 Sol" }, { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol" }])!;
  assert.deepEqual(models.map((m) => m.id), ["gpt-6-sol", "gpt-5.6-sol"]);
});

test("no catalog, or nothing offered in it: the hand-kept list, recommended first", () => {
  for (const provider of ["openai", "openai_codex", "anthropic"] as const) {
    assert.deepEqual(modelChoices(provider, null), CURATED_MODELS[provider]);
    assert.deepEqual(modelChoices(provider, []), CURATED_MODELS[provider]);
    assert.deepEqual(modelChoices(provider, [{ id: `${provider}/gpt-image-2`, name: "x" }]), CURATED_MODELS[provider]);
    assert.equal(CURATED_MODELS[provider][0].id, RECOMMENDED_MODEL[provider]);
    // The hand-kept list passes the same filter as a live one.
    for (const m of CURATED_MODELS[provider]) assert.ok(modelOffered(provider, m.id), `${provider} ${m.id}`);
  }
  assert.equal(RECOMMENDED_MODEL.openai_codex, "gpt-6.1-sol");
});

test("the agents' catalog default is the recommended model", () => {
  assert.equal(catalogEntry("openai_codex").defaultModel, "openai/gpt-6.1-sol");
  assert.equal(catalogEntry("openai").defaultModel, "openai/gpt-6.1-sol");
  assert.equal(catalogEntry("anthropic").defaultModel, "anthropic/claude-opus-5-5");
  for (const provider of ["openai", "openai_codex", "anthropic"] as const) assert.equal(catalogEntry(provider).defaultModel, recommendedModelRef(provider));
});

test("a long catalog is cut to what Doctor's firewall start intent takes", () => {
  const catalog = Array.from({ length: 60 }, (_, i) => ({ id: `openai/gpt-6-variant-${i}`, name: `v${i}` }));
  assert.equal(modelChoicesFromCatalog("openai", catalog)!.length, MAX_MODEL_CHOICES);
});

test("Model tab: refs from the agent's catalog, or the hand-kept list, and the slot's own model stays", () => {
  const chatgpt = catalogEntry("openai_codex");
  const live = agentModelOptions(chatgpt, openaiCatalog, "");
  assert.deepEqual(live.map((o) => o.id), ["openai/gpt-6.1-sol", "openai/gpt-6-astra", "openai/gpt-6-sol", "openai/gpt-5.6-sol"]);
  const fallback = agentModelOptions(chatgpt, undefined, "");
  assert.deepEqual(fallback.map((o) => o.id), CURATED_MODELS.openai_codex.map((m) => `openai/${m.id}`));
  assert.equal(fallback[0].name, "GPT-6.1 Sol");
  // An existing agent on a model the list no longer offers keeps it, first.
  const kept = agentModelOptions(chatgpt, openaiCatalog, "openai/gpt-5.4-mini");
  assert.equal(kept[0].id, "openai/gpt-5.4-mini");
  assert.equal(kept.length, live.length + 1);
  assert.equal(agentModelOptions(chatgpt, openaiCatalog, "openai/gpt-6-sol").length, live.length);
  // An older agent whose catalog lacks the default still offers it, by its name.
  const older = agentModelOptions(chatgpt, [{ id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol" }], "");
  assert.deepEqual(older, [{ id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol" }, { id: "openai/gpt-5.6-sol", name: "GPT-5.6 Sol" }]);
  // Other providers: the catalog as it is, plus the default.
  const google = catalogEntry("google");
  assert.deepEqual(agentModelOptions(google, [{ id: "google/gemini-3.7-flash", name: "Gemini 3.7 Flash" }], "").map((o) => o.id), [google.defaultModel, "google/gemini-3.7-flash"]);
  assert.deepEqual(agentModelOptions(google, undefined, "").map((o) => o.id), [google.defaultModel]);
});

test("Doctor swaps in live lists by credential and keeps a still-offered choice", () => {
  const view = {
    vmId: "vm",
    name: "bot",
    supported: true,
    reason: null,
    firewallOnline: true,
    canManage: true,
    session: null,
    credentials: [
      { id: "chatgpt", label: "ChatGPT", provider: "openai_codex", clis: ["codex", "pi"], models: [...CURATED_MODELS.openai_codex] },
      { id: "included", label: "Included", provider: "controlclaw_included", clis: ["claude", "codex", "pi"], models: [{ id: "anthropic/claude-haiku-4.5", name: "Claude Haiku 4.5" }] },
    ],
  } satisfies DoctorView;
  assert.equal(withLiveModels(view, null), view);
  const live = withLiveModels(view, [{ id: "chatgpt", models: [{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] }, { id: "included", models: [] }]);
  assert.deepEqual(live.credentials[0].models, [{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }]);
  assert.equal(live.credentials[1], view.credentials[1]);
  assert.equal(doctorSelectedModel(live.credentials[0].models, ""), "gpt-6.1-sol");
  assert.equal(doctorSelectedModel(view.credentials[0].models, "gpt-6-luna"), "gpt-6-luna");
  assert.equal(doctorSelectedModel(live.credentials[0].models, "gpt-6-luna"), "gpt-6.1-sol", "a choice the new list dropped falls back to the first");
  assert.equal(doctorSelectedModel([], "x"), "");
});
