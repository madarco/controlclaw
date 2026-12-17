/**
 * The support chat's identity hash and the pages it stays off.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs --test "app/(support)/lib/chatwoot.test.ts"
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { chatwootIdentifierHash, getChatwootConfig, getChatwootUser } from "./chatwoot.server";
import { chatHiddenOn } from "./chatwoot";

test("the identifier hash is HMAC-SHA256 of the user id, hex, as Chatwoot computes it", () => {
  // Chatwoot's docs compute it as OpenSSL::HMAC.hexdigest('sha256', key, identifier). This value is
  // `printf user_123 | openssl dgst -sha256 -hmac fake-hmac-token`.
  const expected = "df8a7d62fe1cd4f4273346c44f3928f8a43566d2d5389f78570113b9b783dca9";
  assert.equal(chatwootIdentifierHash("user_123", "fake-hmac-token"), expected);
  assert.equal(createHmac("sha256", "fake-hmac-token").update("user_123").digest("hex"), expected);
  assert.notEqual(chatwootIdentifierHash("user_124", "fake-hmac-token"), expected);
  assert.notEqual(chatwootIdentifierHash("user_123", "other-token"), expected);
});

test("no website token or no base URL: the chat is off and nothing is read", async () => {
  const saved = { token: process.env.NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN, base: process.env.NEXT_PUBLIC_CHATWOOT_BASE_URL };
  try {
    delete process.env.NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN;
    process.env.NEXT_PUBLIC_CHATWOOT_BASE_URL = "https://app.chatwoot.com";
    assert.equal(getChatwootConfig(), null);
    // Off means no session read and no query: this would throw outside a request otherwise.
    assert.equal(await getChatwootUser(), null);
    process.env.NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN = "tok";
    delete process.env.NEXT_PUBLIC_CHATWOOT_BASE_URL;
    assert.equal(getChatwootConfig(), null);
    process.env.NEXT_PUBLIC_CHATWOOT_BASE_URL = "https://app.chatwoot.com/";
    assert.deepEqual(getChatwootConfig(), { baseUrl: "https://app.chatwoot.com", websiteToken: "tok" });
  } finally {
    restore("NEXT_PUBLIC_CHATWOOT_WEBSITE_TOKEN", saved.token);
    restore("NEXT_PUBLIC_CHATWOOT_BASE_URL", saved.base);
  }
});

test("the bubble stays off the OAuth, website-login and demo pages", () => {
  for (const path of ["/oauth/consent", "/oauth/login", "/oauth/callback", "/oauth", "/logins/r/fw1/abc", "/logins/r/fw1/abc/screen", "/demo/buttons", "/login/confirm-address", "/login/reset-password"]) {
    assert.equal(chatHiddenOn(path), true, path);
  }
  for (const path of ["/", "/pricing", "/login", "/dashboard", "/dashboard/agents/x", "/settings/billing", "/admin", "/blog/a", "/oauthx", "/logins"]) {
    assert.equal(chatHiddenOn(path), false, path);
  }
  assert.equal(chatHiddenOn(null), false);
});

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
