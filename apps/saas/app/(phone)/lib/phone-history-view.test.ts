import assert from "node:assert/strict";
import { test } from "node:test";
import type { PhoneCallSummary } from "@controlclaw/phone/history";
import { callStats, endText, errorWords, fallbackWords, latencyText, voiceModelName } from "./phone-history-view";

const NOW = Date.parse("2026-11-24T15:00:00Z");
const c = (over: Partial<PhoneCallSummary>): PhoneCallSummary => ({
  id: "x",
  direction: "inbound",
  from: "…1",
  to: "…2",
  startedAt: NOW - 3_600_000,
  endedAt: NOW,
  durationSeconds: 60,
  state: "completed",
  endReason: "completed",
  active: false,
  mode: "realtime",
  fallback: null,
  provider: null,
  model: null,
  replyModel: null,
  firstResponseMs: 1000,
  errors: [],
  turns: 1,
  ...over,
});

test("end reasons and fallbacks read as words, unknown codes as they come", () => {
  assert.equal(endText(c({ endReason: "hangup-user" })), "Caller hung up");
  assert.equal(endText(c({ endReason: null, state: "weird" })), "weird");
  assert.equal(endText(c({ active: true })), "In progress");
  assert.equal(fallbackWords({ reason: "agent_refused", detail: "clock_skew" }), "The agent refused the realtime stream: its clock is off");
  assert.equal(fallbackWords({ reason: "agent_refused", detail: "new_code" }), "The agent refused the realtime stream");
  assert.equal(fallbackWords({ reason: "plugin_refused", detail: "HTTP 403" }), "The voice plugin refused the realtime stream");
});

test("error codes become sentences; stream codes are left to the fallback", () => {
  assert.deepEqual(errorWords(["stream refused: clock_skew", "reply failed", "call failed"]), ["One reply could not be given in time.", "The call failed."]);
  assert.deepEqual(errorWords(["reply failed ×3"]), ["3 replies could not be given in time."]);
});

test("numbers and model names", () => {
  assert.equal(latencyText(null), "—");
  assert.equal(latencyText(850), "850 ms");
  assert.equal(latencyText(7100), "7.1 s");
  assert.equal(voiceModelName("openai/gpt-realtime-1.5"), "GPT-Realtime 1.5");
  assert.equal(voiceModelName("gpt-live-1"), "GPT-Live 1");
  assert.equal(voiceModelName("openai/gpt-realtime-mini"), "GPT-Realtime mini");
  assert.equal(voiceModelName("anthropic/claude-haiku-4.5"), "claude-haiku-4.5");
});

test("stats cover the last seven days", () => {
  const s = callStats(
    [
      c({ firstResponseMs: 1000 }),
      c({ mode: "fallback", firstResponseMs: 3000, durationSeconds: 30 }),
      c({ mode: "classic", firstResponseMs: null, durationSeconds: null }),
      c({ startedAt: NOW - 8 * 86_400_000 }),
    ],
    NOW,
  );
  assert.deepEqual(s, { calls: 3, talkSeconds: 90, typicalFirstMs: 2000, realtimeTried: 2, realtimeOk: 1, fellBack: 1 });
});
