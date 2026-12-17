import test from "node:test";
import assert from "node:assert/strict";
import { consultModelChoices, effectiveConsultModel } from "./consult-model.js";

const listed = {
  openai: ["openai/gpt-5.6-sol", "openai/gpt-5.4-mini"],
  controlclaw: ["controlclaw/openai/gpt-5.4-mini", "controlclaw/anthropic/claude-haiku-4.5"],
  anthropic: ["anthropic/claude-haiku-5-5"],
};

test("only the fast models a provider of this agent lists are offered, owner's own first", () => {
  assert.deepEqual(consultModelChoices(["controlclaw"], listed).map((c) => c.ref), ["controlclaw/openai/gpt-5.4-mini", "controlclaw/anthropic/claude-haiku-4.5"]);
  // gpt-6-luna is not in this build's list: not offered, never the default.
  assert.deepEqual(consultModelChoices(["openai", "controlclaw"], listed).map((c) => c.ref), ["openai/gpt-5.4-mini", "controlclaw/openai/gpt-5.4-mini", "controlclaw/anthropic/claude-haiku-4.5"]);
  assert.deepEqual(consultModelChoices(["anthropic"], listed).map((c) => c.ref), ["anthropic/claude-haiku-5-5"]);
  // A provider listed but not set up on the agent offers nothing.
  assert.deepEqual(consultModelChoices([], listed), []);
  assert.deepEqual(consultModelChoices(["google"], { google: ["google/gemini-3-flash"] }), []);
});

test("unset or a model no longer offered resolves to the default; main stays main", () => {
  const choices = consultModelChoices(["controlclaw"], listed);
  assert.equal(effectiveConsultModel(undefined, choices), "controlclaw/openai/gpt-5.4-mini");
  assert.equal(effectiveConsultModel("main", choices), null);
  assert.equal(effectiveConsultModel("controlclaw/anthropic/claude-haiku-4.5", choices), "controlclaw/anthropic/claude-haiku-4.5");
  assert.equal(effectiveConsultModel("openai/gpt-6-luna", choices), "controlclaw/openai/gpt-5.4-mini");
  assert.equal(effectiveConsultModel(undefined, []), null);
});
