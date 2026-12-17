import assert from "node:assert/strict";
import { test } from "node:test";
import { enabledSocialProviders, socialProvidersConfig, verifiedEmailOnly } from "./social-providers";
import { socialSignInErrorMessage } from "./social-providers.shared";

/**
 * Google and GitHub sign-in are switched on by env vars alone, so the rules worth pinning are: a
 * provider needs both of its vars, and a profile without a verified email never gets through.
 */

test("no env vars: no providers and an empty better-auth block", () => {
  assert.deepEqual(enabledSocialProviders({}), []);
  assert.deepEqual(socialProvidersConfig({}), {});
});

test("a provider needs both its client id and its secret", () => {
  const env = { GOOGLE_CLIENT_ID: "g-id", GITHUB_CLIENT_SECRET: "gh-secret" };
  assert.deepEqual(enabledSocialProviders(env), []);
  assert.deepEqual(Object.keys(socialProvidersConfig(env)), []);
});

test("blank values count as unset", () => {
  assert.deepEqual(enabledSocialProviders({ GOOGLE_CLIENT_ID: " ", GOOGLE_CLIENT_SECRET: "x" }), []);
});

test("each provider turns on by itself", () => {
  const google = { GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret" };
  const github = { GITHUB_CLIENT_ID: "gh-id", GITHUB_CLIENT_SECRET: "gh-secret" };
  assert.deepEqual(enabledSocialProviders(google), ["google"]);
  assert.deepEqual(enabledSocialProviders(github), ["github"]);
  assert.deepEqual(enabledSocialProviders({ ...google, ...github }), ["google", "github"]);

  const config = socialProvidersConfig({ ...google, ...github });
  assert.equal(config.google?.clientId, "g-id");
  assert.equal(config.google?.clientSecret, "g-secret");
  assert.equal(config.github?.clientId, "gh-id");
  assert.equal(typeof config.google?.getUserInfo, "function");
  assert.equal(typeof config.github?.getUserInfo, "function");
});

test("a profile is accepted only with a verified email", async () => {
  const profile = (email: string | null, emailVerified: boolean) => async () => ({ user: { id: "1", email, emailVerified }, data: {} });

  assert.ok(await verifiedEmailOnly(profile("a@example.com", true))(undefined));
  assert.equal(await verifiedEmailOnly(profile("a@example.com", false))(undefined), null);
  assert.equal(await verifiedEmailOnly(profile(null, true))(undefined), null);
  assert.equal(await verifiedEmailOnly(async () => null)(undefined), null);
});

test("callback errors read as plain sentences naming the provider", () => {
  assert.equal(socialSignInErrorMessage(null, "google"), null);
  assert.match(socialSignInErrorMessage("account_not_linked", "google")!, /Sign in with an email link once, then Google works too/);
  assert.match(socialSignInErrorMessage("unable_to_get_user_info", "github")!, /GitHub didn’t give us a verified email/);
  assert.match(socialSignInErrorMessage("access_denied", "github")!, /cancelled the GitHub sign-in/);
  // An unknown provider name in the URL is not echoed back.
  assert.match(socialSignInErrorMessage("whatever", "<script>")!, /Google or GitHub/);
  // A suspension names the support address only when the console has one (SUPPORT_EMAIL).
  assert.equal(socialSignInErrorMessage("ORG_SUSPENDED", "google", "help@example.com"), "Your organization is suspended, so you can't sign in. Write to help@example.com if you think this is a mistake.");
  assert.equal(socialSignInErrorMessage("BANNED_USER", "google"), "This account is banned, so you can't sign in.");
});
