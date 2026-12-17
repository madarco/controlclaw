import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizePhoneActivity } from "./phone-activity";

test("phone stream lines keep any speech model of a known family, and nothing else", () => {
  const line = (model: string, provider = "gateway") =>
    (sanitizePhoneActivity({ rule: `phone stream: open admission inbound ${provider} ${model}`, host: "api.twilio.com" }) as { rule: string }).rule;
  for (const [provider, model] of [["gateway", "openai/gpt-realtime-1.5"], ["gateway", "openai/gpt-realtime-mini"], ["gateway", "openai/gpt-live-1"], ["openai", "gpt-realtime-2.1"], ["codex", "gpt-realtime"], ["classic", "none"]])
    assert.equal(line(model, provider), `phone stream: open admission inbound ${provider} ${model}`);
  for (const [provider, model] of [["gateway", "openai/gpt-realtime-whisper"], ["gateway", "+14155550123"], ["classic", "openai/gpt-realtime-2"], ["codex", "gpt-realtime-2"]])
    assert.equal(line(model, provider), "phone");
});
