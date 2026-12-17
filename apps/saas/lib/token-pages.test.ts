import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutToken } from "./token-pages";

test("a token page loses its query and fragment; other addresses are kept", () => {
  assert.equal(withoutToken("https://c.example/login/confirm-address?next=%2Fapi%2Fauth%2Fmagic-link%2Fverify%3Ftoken%3Dabc"), "https://c.example/login/confirm-address");
  assert.equal(withoutToken("https://c.example/login/reset-password/?token=abc#x"), "https://c.example/login/reset-password/");
  assert.equal(withoutToken("https://c.example/login?email=a%40b.c"), "https://c.example/login?email=a%40b.c");
  assert.equal(withoutToken("https://c.example/login/reset-passwordx?token=abc"), "https://c.example/login/reset-passwordx?token=abc");
  assert.equal(withoutToken("not a url"), "not a url");
});
