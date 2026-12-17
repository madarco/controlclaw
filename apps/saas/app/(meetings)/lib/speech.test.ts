import assert from "node:assert/strict";
import { test } from "node:test";
import { FALLBACK_SPEECH_MODELS } from "@controlclaw/meetings";
import { agentSpeechFamilies, callPrice, defaultSpeechModel, speechChoices, speechPrice } from "./speech";

test("an updated agent is offered every model of the families its adapter drives", () => {
  const families = agentSpeechFamilies(["meetings_page", "speech_realtime"]);
  assert.deepEqual(families, ["realtime"]);
  const gateway = speechChoices(FALLBACK_SPEECH_MODELS, "gateway", families).map((c) => c.model);
  assert.deepEqual(gateway, ["openai/gpt-realtime-1.5", "openai/gpt-realtime-2", "openai/gpt-realtime-2.1", "openai/gpt-realtime-mini"]);
  // An OpenAI key asks for the same models without the Gateway prefix.
  assert.equal(speechChoices(FALLBACK_SPEECH_MODELS, "openai", families)[0].model, "gpt-realtime-1.5");
  // gpt-live only once the adapter says it drives it, and then it is the default.
  const live = speechChoices(FALLBACK_SPEECH_MODELS, "gateway", agentSpeechFamilies(["speech_realtime", "speech_live"]));
  assert.equal(defaultSpeechModel(live), "openai/gpt-live-1");
});

test("an agent that reports no speech families keeps the one model its adapter runs", () => {
  assert.deepEqual(speechChoices(FALLBACK_SPEECH_MODELS, "gateway", []).map((c) => c.model), ["openai/gpt-realtime-1.5"]);
  assert.deepEqual(speechChoices(FALLBACK_SPEECH_MODELS, "openai", []).map((c) => c.model), ["gpt-realtime-1.5"]);
  assert.deepEqual(speechChoices(FALLBACK_SPEECH_MODELS, "codex", ["realtime", "live"]).map((c) => c.model), ["gpt-realtime"]);
});

test("prices: per connected hour or minute for gpt-live, an estimate for token-billed models", () => {
  const live = FALLBACK_SPEECH_MODELS.find((m) => m.id === "openai/gpt-live-1")!;
  const full = FALLBACK_SPEECH_MODELS.find((m) => m.id === "openai/gpt-realtime-2.1")!;
  const mini = FALLBACK_SPEECH_MODELS.find((m) => m.id === "openai/gpt-realtime-mini")!;
  assert.equal(speechPrice(live), "$3 an hour while connected");
  assert.equal(callPrice(live), "$0.05 a minute while connected");
  assert.equal(speechPrice(full), "billed by use, about $1.50–$3 an hour in a meeting");
  assert.equal(callPrice(full), "billed by use, about $0.04–$0.08 a minute");
  assert.match(speechPrice(mini)!, /^billed by use, about \$0\.4[67]–\$0\.9[34] an hour in a meeting$/);
});

