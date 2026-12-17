import assert from "node:assert/strict";
import { test } from "node:test";
import type { SpeechPolicy } from "@controlclaw/meetings";
import { setGatewayFetch } from "@/app/(llm)/lib/ai-gateway-keys.server";
import { assertSpeechModel } from "./speech.server";

setGatewayFetch((async () =>
  Response.json({
    data: [
      { id: "openai/gpt-realtime-1.5", name: "GPT-Realtime 1.5", type: "realtime", owned_by: "openai", pricing: { audio_input_token_cost: "0.000032", audio_output_token_cost: "0.000064" } },
      { id: "openai/gpt-realtime-mini", name: "GPT-Realtime mini", type: "realtime", owned_by: "openai", pricing: { audio_input_token_cost: "0.00001", audio_output_token_cost: "0.00002" } },
    ],
  })) as typeof fetch);
const speech = (model: string): SpeechPolicy => ({ provider: "gateway", credentialId: "included", model, maxMinutes: 30 });
const updated = ["meetings_page", "speech_realtime"];

test("newer models need both an updated agent and an updated firewall", async () => {
  await assertSpeechModel(speech("openai/gpt-realtime-mini"), updated, true);
  await assert.rejects(assertSpeechModel(speech("openai/gpt-realtime-mini"), updated, false), /can’t use that speech model/);
  await assert.rejects(assertSpeechModel(speech("openai/gpt-realtime-mini"), ["meetings_page"], true), /can’t use that speech model/);
  await assertSpeechModel(speech("openai/gpt-realtime-1.5"), ["meetings_page"], false);
});

test("the model an agent already has stays saveable after the catalog stops listing it, if the agent can run it", async () => {
  const retired = speech("openai/gpt-realtime-2");
  await assert.rejects(assertSpeechModel(retired, updated, true), /can’t use that speech model/);
  await assertSpeechModel(retired, updated, true, retired);
  // But not on an agent or firewall that never ran that family.
  await assert.rejects(assertSpeechModel(retired, updated, false, retired), /can’t use that speech model/);
  await assert.rejects(assertSpeechModel(speech("openai/gpt-live-1"), updated, true, speech("openai/gpt-live-1")), /can’t use that speech model/);
});
