import assert from "node:assert/strict";
import { test } from "node:test";
import { llmCheckLine } from "./llm-check";

const chatgpt = { provider: "ChatGPT", signIn: true };
const openai = { provider: "OpenAI", signIn: false };

test("a firewall older than the check sends no answer, and is told to update", () => {
  assert.equal(llmCheckLine({}, openai).result, "outdated");
  assert.equal(llmCheckLine({ known: false, result: "unknown" }, chatgpt).result, "unknown");
  assert.match(llmCheckLine({ known: false, result: "unknown" }, chatgpt).text, /Sign in again/);
});

test("a refusal says who refused, what they said and what to do", () => {
  const l = llmCheckLine({ known: true, result: "refused", httpStatus: 400, message: "Token refresh refused: invalid_grant. Connect the account again." }, chatgpt);
  assert.equal(l.tone, "block");
  assert.match(l.text, /^ChatGPT refused the sign-in\. ChatGPT said: Token refresh refused/);
  assert.match(l.text, /Sign in again\.$/);
  assert.match(llmCheckLine({ known: true, result: "refused" }, openai).text, /^OpenAI refused the key\. Replace the key\.$/);
});

test("a key that works, one at its limit, and a provider that is down", () => {
  assert.equal(llmCheckLine({ known: true, result: "ok", httpStatus: 200 }, openai).tone, "allow");
  assert.equal(llmCheckLine({ known: true, result: "limited", httpStatus: 429 }, openai).tone, "ask");
  assert.match(llmCheckLine({ known: true, result: "error", httpStatus: 503 }, openai).text, /\(HTTP 503\)\. Try again/);
  assert.equal(llmCheckLine({ known: true, result: "unreachable" }, openai).tone, "ask");
  assert.equal(llmCheckLine("timeout", openai).result, "timeout");
  assert.equal(llmCheckLine("no_firewall", openai).result, "no_firewall");
});

test("a check the provider would not let through is not a refusal, and asks for nothing", () => {
  const l = llmCheckLine({ known: true, result: "unverified", httpStatus: 403, message: "You have insufficient permissions for this operation" }, openai);
  assert.equal(l.tone, "muted");
  assert.equal(
    l.text,
    "OpenAI didn’t let your firewall check this key, but didn’t say it’s invalid. OpenAI said: You have insufficient permissions for this operation. It may still work. You don’t need to change anything.",
  );
  assert.doesNotMatch(llmCheckLine({ known: true, result: "unverified", httpStatus: 403 }, chatgpt).text, /Sign in again|Replace/);
});

test("a provider's message without a full stop gets one", () => {
  assert.equal(llmCheckLine({ known: true, result: "refused", message: "invalid x-api-key" }, openai).text, "OpenAI refused the key. OpenAI said: invalid x-api-key. Replace the key.");
  assert.equal(llmCheckLine({ known: true, result: "error", httpStatus: 503, message: "overloaded." }, openai).text, "OpenAI answered with an error (HTTP 503): overloaded. Try again in a few minutes.");
});

test("a long message from the provider is cut", () => {
  const l = llmCheckLine({ known: true, result: "refused", message: "x".repeat(400) }, openai);
  assert.ok(l.text.length < 260, String(l.text.length));
});
