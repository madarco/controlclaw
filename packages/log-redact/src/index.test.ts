import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRedactor } from "./index.js";

test("masks exact values, longest first", () => {
  const r = makeRedactor(["abcdefgh12345678", "abcdefgh"]);
  assert.equal(r("x abcdefgh12345678 y abcdefgh"), "x [redacted] y [redacted]");
});

test("skips short values", () => {
  assert.equal(makeRedactor(["short"])("a short word"), "a short word");
});

test("masks each line of a multi-line value", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIPx1yz\n-----END PRIVATE KEY-----";
  assert.equal(makeRedactor([pem])("line MC4CAQAwBQYDK2VwBCIEIPx1yz"), "line [redacted]");
});

test("masks credential parameters, bearer values and phone numbers", () => {
  const r = makeRedactor([]);
  assert.equal(r("GET /cb?code_verifier=abc123&state=1"), "GET /cb?code_verifier=[redacted]&state=1");
  assert.equal(r("Authorization: Bearer sk-abcdef123456"), "Authorization: Bearer [redacted]");
  assert.equal(r("call from +14155550123"), "call from +…0123");
});
