/**
 * The /oauth/callback follow-up (oauth-callback.ts).
 * Run: npx tsx --test "app/(integrations)/lib/oauth-callback.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { OAUTH_CALLBACK_TIMEOUT_MS, oauthCallbackDestination, oauthCallbackPhase } from "./oauth-callback";

test("a change the firewall is still working on keeps the page waiting, then times out", () => {
  for (const status of ["queued", "awaiting_authorization"]) {
    assert.equal(oauthCallbackPhase(status, 0), "waiting");
    assert.equal(oauthCallbackPhase(status, OAUTH_CALLBACK_TIMEOUT_MS - 1), "waiting");
    assert.equal(oauthCallbackPhase(status, OAUTH_CALLBACK_TIMEOUT_MS), "timeout");
  }
});

test("a settled change ends the wait whenever it settles", () => {
  assert.equal(oauthCallbackPhase("applied", 0), "done");
  assert.equal(oauthCallbackPhase("applied", OAUTH_CALLBACK_TIMEOUT_MS * 2), "done");
  assert.equal(oauthCallbackPhase("awaiting_code", 5_000), "code");
  for (const status of ["failed", "expired", "cancelled"]) assert.equal(oauthCallbackPhase(status, 1_000), "failed");
});

test("each flow goes back to the page that started it", () => {
  assert.equal(oauthCallbackDestination("google"), "/dashboard/integrations/google");
  assert.equal(oauthCallbackDestination("connector"), "/dashboard/integrations");
});
