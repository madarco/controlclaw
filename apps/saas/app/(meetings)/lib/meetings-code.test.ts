import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MEETING_POLICY, type MeetingPolicy } from "@controlclaw/meetings";
import { meetingsChangeNeedsCode, meetingsSaveBar } from "./meetings-code";

const speech = { provider: "gateway" as const, credentialId: "included", model: "openai/gpt-live-1", maxMinutes: 30 };
const on: MeetingPolicy = { ...DEFAULT_MEETING_POLICY, enabled: true, speech };
const auto = { enabled: true, mode: "transcript" as const, email: true, calendar: "invited" as const, maxPerDay: 5 };

test("turning meetings on, or anything before they were applied, needs a code", () => {
  assert.equal(meetingsChangeNeedsCode(null, on), true);
  assert.equal(meetingsChangeNeedsCode({ ...on, enabled: false }, on), true);
});

test("a new voice needs a code; the same voice with other settings does not", () => {
  assert.equal(meetingsChangeNeedsCode(on, { ...on, speech: { ...speech, maxMinutes: 60 } }), true);
  assert.equal(meetingsChangeNeedsCode(on, { ...on, speech: null }), true);
  assert.equal(meetingsChangeNeedsCode(on, { ...on, defaultMode: "bidi", reminders: false, wake: { enabled: false, words: ["ControlClaw"] } }), false);
});

test("widening joins, Full agent or presenting needs a code; narrowing them does not", () => {
  assert.equal(meetingsChangeNeedsCode(on, { ...on, autoJoin: auto }), true);
  assert.equal(meetingsChangeNeedsCode({ ...on, autoJoin: auto }, { ...on, autoJoin: { ...auto, maxPerDay: 3 } }), false);
  assert.equal(meetingsChangeNeedsCode(on, { ...on, fullAgent: { enabled: true } }), true);
  assert.equal(meetingsChangeNeedsCode({ ...on, fullAgent: { enabled: true } }, { ...on, fullAgent: { enabled: false } }), false);
  assert.equal(meetingsChangeNeedsCode(on, { ...on, present: true }), true);
  assert.equal(meetingsChangeNeedsCode({ ...on, present: true }, { ...on, present: false }), false);
});

test("turning meetings off needs no code, whatever else changes", () => {
  assert.equal(meetingsChangeNeedsCode(on, { ...on, enabled: false }), false);
  assert.equal(meetingsChangeNeedsCode(null, { ...on, enabled: false, speech: null }), false);
});

test("the save bar offers Save again after a code expired or was cancelled", () => {
  for (const state of ["expired", "cancelled"]) {
    const bar = meetingsSaveBar(state, false, false, true);
    assert.equal(bar?.canSave, true);
    assert.match(bar!.text, /Save again for a new code/);
  }
  assert.equal(meetingsSaveBar("out_of_sync", false, false, false)?.canSave, true);
});

test("the save bar waits while a change is out, and is gone when there is nothing to save", () => {
  assert.deepEqual(meetingsSaveBar("queued", false, false, true), { text: "Waiting for firewall…", spinning: true, canSave: false });
  assert.equal(meetingsSaveBar("awaiting_code", true, false, true)?.canSave, false);
  assert.equal(meetingsSaveBar("applied", true, false, true)?.text, "Unsaved changes · needs a confirmation code");
  assert.equal(meetingsSaveBar("applied", false, false, false), null);
  assert.equal(meetingsSaveBar("disabled", false, false, false), null);
});
