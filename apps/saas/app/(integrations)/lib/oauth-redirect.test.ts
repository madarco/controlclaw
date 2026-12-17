import { test } from "node:test";
import assert from "node:assert/strict";
import { oauthRedirectUri } from "./oauth-redirect";

const KEYS = ["NEXT_PUBLIC_APP_URL", "BETTER_AUTH_URL", "VERCEL_URL"] as const;

function withEnv(env: Partial<Record<(typeof KEYS)[number], string>>, fn: () => void) {
  const before = KEYS.map((k) => [k, process.env[k]] as const);
  try {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, env);
    fn();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("the OAuth callback is on the console's own address, a preview's VERCEL_URL included, and never a made-up host", () => {
  withEnv({ NEXT_PUBLIC_APP_URL: "https://console.example.com/", BETTER_AUTH_URL: "https://other.example.com" }, () =>
    assert.equal(oauthRedirectUri(), "https://console.example.com/oauth/callback"),
  );
  withEnv({ BETTER_AUTH_URL: "https://console.example.com" }, () => assert.equal(oauthRedirectUri(), "https://console.example.com/oauth/callback"));
  withEnv({ VERCEL_URL: "preview-abc.vercel.app" }, () => assert.equal(oauthRedirectUri(), "https://preview-abc.vercel.app/oauth/callback"));
  withEnv({}, () => assert.throws(() => oauthRedirectUri(), /not set/));
});
