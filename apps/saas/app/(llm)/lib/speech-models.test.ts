import assert from "node:assert/strict";
import { test } from "node:test";
import { FALLBACK_SPEECH_MODELS } from "@controlclaw/meetings";
import { setGatewayFetch, speechModels } from "./ai-gateway-keys.server";

// Shaped like the Gateway's public /v1/models on 2026-10-05.
const catalog = {
  data: [
    { id: "openai/gpt-live-1", name: "GPT-Live 1", type: "realtime", owned_by: "openai", pricing: { realtime_session_duration_cost_per_second: "0.0008334" } },
    { id: "openai/gpt-realtime-2.1", name: "gpt-realtime-2.1", type: "realtime", owned_by: "openai", pricing: { input: "0.000004", audio_input_token_cost: "0.000032", audio_output_token_cost: "0.000064" } },
    { id: "openai/gpt-realtime-mini", name: "GPT-Realtime mini", type: "realtime", owned_by: "openai", pricing: { audio_input_token_cost: "0.00001", audio_output_token_cost: "0.00002" } },
    { id: "openai/gpt-realtime-whisper", name: "gpt-realtime-whisper", type: "transcription", owned_by: "openai", pricing: {} },
    { id: "google/gemini-3.8-live", name: "Gemini 3.8 Live", type: "realtime", owned_by: "google", pricing: { audio_input_token_cost: "0.000003", audio_output_token_cost: "0.000012" } },
    { id: "spacexai/grok-voice-think-fast-2.0", type: "realtime", owned_by: "spacexai", pricing: { realtime_session_duration_cost_per_second: "0.001334" } },
    { id: "openai/gpt-realtime-free", name: "unpriced", type: "realtime", owned_by: "openai", pricing: {} },
    { id: "anthropic/claude-sonnet-5", type: "language", owned_by: "anthropic", pricing: { input: "0.000003", output: "0.000015" } },
  ],
};

test("the voice models come from the Gateway catalog, priced, OpenAI families only, live first", async () => {
  setGatewayFetch((async () => Response.json(catalog)) as typeof fetch);
  const models = await speechModels(1_000_000);
  assert.deepEqual(models.map((m) => m.id), ["openai/gpt-live-1", "openai/gpt-realtime-2.1", "openai/gpt-realtime-mini"]);
  assert.equal(models[0].perSecond, 0.0008334);
  assert.equal(models[2].audioIn, 0.00001);
});

test("a failed or unusable read keeps the last good list", async () => {
  let calls = 0;
  setGatewayFetch((async () => { calls++; throw new Error("down"); }) as typeof fetch);
  // Far past the first test's hour, so the cache does not answer.
  assert.deepEqual((await speechModels(10_000_000_000)).map((m) => m.id), ["openai/gpt-live-1", "openai/gpt-realtime-2.1", "openai/gpt-realtime-mini"]);
  assert.equal(calls, 1);
  // An error status, or a list with nothing usable, also keeps the last good list.
  setGatewayFetch((async () => Response.json({ error: "rate limited" }, { status: 429 })) as typeof fetch);
  assert.equal((await speechModels(20_000_000_000)).length, 3);
  setGatewayFetch((async () => Response.json({ data: [catalog.data[3], catalog.data[4]] })) as typeof fetch);
  assert.equal((await speechModels(30_000_000_000)).length, 3);
  assert.ok(FALLBACK_SPEECH_MODELS.some((m) => m.id === "openai/gpt-live-1"));
});
