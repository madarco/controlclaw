import assert from "node:assert/strict";
import { test } from "node:test";
import { sameSpeech, voiceChanges } from "./phone-voice";
import { phoneCommand, phoneInput, phoneVoiceEditSupported } from "./phone.schema";

const rt = { provider: "gateway" as const, credentialId: "included", model: "openai/gpt-realtime-1.5", maxMinutes: 5 };
const live = { ...rt, model: "openai/gpt-live-1" };
const current = { speech: rt, wake: { enabled: false, words: ["ControlClaw"] }, maxDurationSeconds: 300, maxConcurrentCalls: 1 };

test("a new speech model or a higher limit needs the code; the rest does not", () => {
  const model = voiceChanges(current, { ...current, speech: live }, (s) => (s.model === live.model ? "GPT-Live 1" : s.model));
  assert.deepEqual(model, { changes: ["Realtime voice with GPT-Live 1"], coded: ["Realtime voice with GPT-Live 1"] });
  // Another credential for the same model is a new binding too.
  assert.equal(voiceChanges(current, { ...current, speech: { ...rt, credentialId: "key" } }).coded.length, 1);
  assert.deepEqual(voiceChanges(current, { ...current, speech: null }), { changes: ["Classic speech"], coded: [] });
  assert.deepEqual(voiceChanges(current, { ...current, wake: { enabled: true, words: ["Jarvis"] } }), {
    changes: ["Answer only when called Jarvis"],
    coded: [],
  });
  assert.deepEqual(voiceChanges({ ...current, maxDurationSeconds: 600 }, { ...current, maxDurationSeconds: 60 }), {
    changes: ["1 minute per call (was 10)"],
    coded: [],
  });
  const mixed = voiceChanges({ ...current, maxDurationSeconds: 600 }, { ...current, maxDurationSeconds: 300, maxConcurrentCalls: 2 });
  assert.deepEqual(mixed.coded, ["2 calls at once (was 1)"]);
  assert.equal(mixed.changes.length, 2);
  assert.deepEqual(voiceChanges(current, current), { changes: [], coded: [] });
});

test("settings saved before limits or wake words read as their defaults", () => {
  assert.deepEqual(voiceChanges({ speech: null }, { speech: null, maxDurationSeconds: 300, maxConcurrentCalls: 1 }).changes, []);
  assert.deepEqual(voiceChanges({ speech: rt }, { speech: rt, wake: { enabled: false, words: ["ControlClaw"] }, maxDurationSeconds: 300, maxConcurrentCalls: 1 }).changes, []);
  assert.deepEqual(voiceChanges({ speech: rt }, { speech: rt, wake: { enabled: true, words: ["ControlClaw"] }, maxDurationSeconds: 300, maxConcurrentCalls: 1 }).changes, [
    "Answer only when called ControlClaw",
  ]);
  assert.equal(sameSpeech(null, undefined), true);
  assert.equal(sameSpeech(rt, { ...rt }), true);
  assert.equal(sameSpeech(rt, null), false);
});

test("voice settings go to the firewall as one proposal, only where both boxes take it", () => {
  assert.equal(phoneCommand("voice"), "phone.propose");
  assert.equal(phoneInput.safeParse({ action: "voice", speech: live, maxDurationSeconds: 600, maxConcurrentCalls: 2 }).success, true);
  assert.equal(phoneInput.safeParse({ action: "voice", speech: null, wake: { enabled: true, words: ["ok"] }, maxDurationSeconds: 600, maxConcurrentCalls: 2 }).success, false);
  assert.equal(phoneInput.safeParse({ action: "voice", speech: { ...live, maxMinutes: 30 }, maxDurationSeconds: 600, maxConcurrentCalls: 2 }).success, false);
  assert.equal(phoneInput.safeParse({ action: "voice", speech: null, maxDurationSeconds: 600, maxConcurrentCalls: 6 }).success, false);
  assert.equal(phoneVoiceEditSupported(["phone_voice_edit"], { phoneVoiceEdit: true }), true);
  assert.equal(phoneVoiceEditSupported(["phone_page"], { phoneVoiceEdit: true }), false);
  assert.equal(phoneVoiceEditSupported(["phone_voice_edit"], {}), false);
  assert.equal(phoneVoiceEditSupported(null, null), false);
});
