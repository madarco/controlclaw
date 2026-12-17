import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDoctorChoice, type DoctorView } from "./doctor.schema";

const creds: DoctorView["credentials"] = [
  { id: "inc", label: "Included AI tokens", provider: "controlclaw_included", clis: ["claude", "codex", "pi"], models: [{ id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5" }, { id: "openai/gpt-5.4-mini", name: "GPT-5.4 mini" }] },
  { id: "cg", label: "ChatGPT subscription", provider: "openai_codex", clis: ["codex", "pi"], models: [{ id: "gpt-6.1-sol", name: "GPT-6.1 Sol" }] },
];

test("left out, it picks the ChatGPT subscription with Codex, as the forms do", () => {
  assert.deepEqual(resolveDoctorChoice(creds, {}), { cli: "codex", credentialId: "cg", model: "gpt-6.1-sol" });
});

test("a coding agent alone gets its best key and that key's first model for it", () => {
  assert.deepEqual(resolveDoctorChoice(creds, { cli: "claude" }), { cli: "claude", credentialId: "inc", model: "anthropic/claude-sonnet-5" });
});

test("an unknown key is named as such, not as a missing provider", () => {
  const r = resolveDoctorChoice(creds, { credentialId: "nope" });
  assert.ok("error" in r && /No AI key with that id/.test(r.error));
});

test("a key that can't run the coding agent asked for is refused", () => {
  const r = resolveDoctorChoice(creds, { cli: "claude", credentialId: "cg" });
  assert.ok("error" in r && /ChatGPT subscription can’t run Claude Code\. Choose a compatible provider credential/.test(r.error));
});

test("no credential at all asks for a provider", () => {
  const r = resolveDoctorChoice([], {});
  assert.ok("error" in r && /needs an AI provider/.test(r.error));
});
