import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { TURNSTILE_TEST_KEYS, decideHumanCheck, parseSignupRequestHeader, turnstileKeys } from "./human-check";
import { HUMAN_CHECK_REQUIRED, humanCheckChallenge } from "./human-check.shared";

/**
 * The sign-up check's rules (docs/features/sign-up.md). What matters: a person always has a way
 * through, and a script alone never does — with Turnstile keys, and without them in production.
 */

const base = { turnstileConfigured: true, turnstile: "none", emailProof: false } as const;

test("BotID says human: through, with nothing shown", () => {
  assert.equal(decideHumanCheck({ ...base, verdict: "human" }), "allow");
  assert.equal(decideHumanCheck({ ...base, verdict: "human", turnstileConfigured: false }), "allow");
});

test("flagged with Turnstile keys: only a token Cloudflare accepted gets through", () => {
  assert.equal(decideHumanCheck({ ...base, verdict: "bot" }), "challenge");
  assert.equal(decideHumanCheck({ ...base, verdict: "bot", turnstile: "failed" }), "challenge");
  assert.equal(decideHumanCheck({ ...base, verdict: "bot", turnstile: "passed" }), "allow");
  // With keys the emailed link is not enough: a script can read a disposable inbox.
  assert.equal(decideHumanCheck({ ...base, verdict: "bot", emailProof: true }), "challenge");
});

test("flagged without Turnstile keys: the emailed link stands in, nothing else does", () => {
  const noKeys = { ...base, turnstileConfigured: false, verdict: "bot" } as const;
  assert.equal(decideHumanCheck(noKeys), "challenge");
  assert.equal(decideHumanCheck({ ...noKeys, emailProof: true }), "allow");
});

test("no BotID (self-hosted): Turnstile if it has keys, else as before", () => {
  assert.equal(decideHumanCheck({ ...base, verdict: "unavailable" }), "challenge");
  assert.equal(decideHumanCheck({ ...base, verdict: "unavailable", turnstile: "passed" }), "allow");
  assert.equal(decideHumanCheck({ ...base, verdict: "unavailable", turnstileConfigured: false }), "allow");
});

test("Turnstile keys: the owner's, test keys outside production, none in production without them", () => {
  const own = { TURNSTILE_SITE_KEY: "0x-site", TURNSTILE_SECRET_KEY: "0x-secret" };
  assert.deepEqual(turnstileKeys(own, true), { siteKey: "0x-site", secretKey: "0x-secret" });
  assert.deepEqual(turnstileKeys(own, false), { siteKey: "0x-site", secretKey: "0x-secret" });
  assert.deepEqual(turnstileKeys({}, false), TURNSTILE_TEST_KEYS);
  assert.equal(turnstileKeys({}, true), null);
  // One of the two is not a configuration: production gets none rather than a half pair.
  assert.equal(turnstileKeys({ TURNSTILE_SITE_KEY: "0x-site" }, true), null);
  assert.equal(turnstileKeys({ TURNSTILE_SITE_KEY: "off" }, false), null);
  assert.equal(turnstileKeys({ ...own, TURNSTILE_SITE_KEY: "off" }, true), null);
});

test("the sign-up request header: an id, or an id and the emailed secret", () => {
  const id = "dvPvhVgPoLsHJzI4VUcloXKn";
  const secret = "s3cr3t-s3cr3t-s3cr3t-s3cr3t-abcd";
  assert.deepEqual(parseSignupRequestHeader(id), { id, secret: null });
  assert.deepEqual(parseSignupRequestHeader(`${id}.${secret}`), { id, secret });
  assert.equal(parseSignupRequestHeader(""), null);
  assert.equal(parseSignupRequestHeader(null), null);
  assert.equal(parseSignupRequestHeader("short"), null);
  assert.equal(parseSignupRequestHeader(`${id}.${secret}.more`), null);
  assert.equal(parseSignupRequestHeader(`${id}.bad secret`), null);
  assert.equal(parseSignupRequestHeader("../../etc/passwd"), null);
});

test("the client reads the challenge out of better-auth's error", () => {
  assert.deepEqual(humanCheckChallenge({ code: HUMAN_CHECK_REQUIRED, message: "Confirm", turnstileSiteKey: "1x" }), {
    code: HUMAN_CHECK_REQUIRED,
    message: "Confirm",
    turnstileSiteKey: "1x",
  });
  assert.equal(humanCheckChallenge({ code: HUMAN_CHECK_REQUIRED, message: "m", turnstileSiteKey: null })?.turnstileSiteKey, null);
  assert.equal(humanCheckChallenge({ code: "USER_ALREADY_EXISTS", message: "m" }), null);
  assert.equal(humanCheckChallenge(null), null);
});

test("proxy.ts leaves BotID's own path alone, and it is still the path botid uses", () => {
  // withBotId serves BotID's script and proxy under a fixed path; a signed-out visitor's request
  // there must not be redirected to /login. If a botid upgrade moves it, this fails before release.
  const require = createRequire(import.meta.url);
  const configFile = join(require.resolve("botid/next/config").replace(/index\.(m?js)$/, ""), "index.mjs");
  const botidPath = /"\/([0-9a-f-]{36})\/[0-9a-f-]{36}"/.exec(readFileSync(configFile, "utf8"))?.[1];
  assert.ok(botidPath, "BotID's path was not found in botid/next/config");
  const proxySource = readFileSync(join(process.cwd(), "proxy.ts"), "utf8");
  assert.ok(proxySource.includes(`|${botidPath}/|`), `proxy.ts does not exclude /${botidPath}/`);
});
