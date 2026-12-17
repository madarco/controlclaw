/**
 * Unit tests for the AI Gateway key namespace (no DB, no network).
 * Run: npx tsx "app/(llm)/lib/gateway-key-namespace.test.ts"
 */
import assert from "node:assert/strict";
import { INSTANCE_ID_LENGTH, isKeyInNamespace, keyNameIn, keyNamespaceFor, newInstanceId, sharedDeploymentNamespace } from "./gateway-key-namespace";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

/** The formula before per-database namespaces, which production and previews must keep. */
const before = (env: { AI_GATEWAY_KEY_NAMESPACE?: string; VERCEL_ENV?: string }) =>
  (env.AI_GATEWAY_KEY_NAMESPACE || env.VERCEL_ENV || "local").replace(/[^a-z0-9-]/gi, "").slice(0, 20) || "local";

console.log("AI Gateway key namespace");

t("production and previews keep exactly the namespace they had, whatever the database", () => {
  for (const env of [
    { VERCEL_ENV: "production" },
    { VERCEL_ENV: "preview" },
    { VERCEL_ENV: "production", AI_GATEWAY_KEY_NAMESPACE: "prod" },
    { VERCEL_ENV: "production", AI_GATEWAY_KEY_NAMESPACE: "Prod-EU_1!" },
    { VERCEL_ENV: "preview", AI_GATEWAY_KEY_NAMESPACE: "a-very-long-namespace-that-is-cut" },
  ]) {
    assert.equal(sharedDeploymentNamespace(env), before(env));
    assert.equal(keyNamespaceFor(env, "aaaaaaaa"), before(env));
    assert.equal(keyNamespaceFor(env, "bbbbbbbb"), before(env), "the database id is not used");
  }
  assert.equal(keyNamespaceFor({ VERCEL_ENV: "production" }, "aaaaaaaa"), "production");
  assert.equal(keyNamespaceFor({ VERCEL_ENV: "preview" }, "aaaaaaaa"), "preview");
});

t("anything else is not a shared deployment", () => {
  assert.equal(sharedDeploymentNamespace({}), null);
  assert.equal(sharedDeploymentNamespace({ VERCEL_ENV: "development" }), null);
  assert.equal(sharedDeploymentNamespace({ AI_GATEWAY_KEY_NAMESPACE: "production" }), null, "the override alone does not make a laptop production");
});

t("two dev databases with the same .env get different namespaces", () => {
  const env = { AI_GATEWAY_KEY_NAMESPACE: "devtest" };
  const a = keyNamespaceFor(env, "ab12cd34");
  const b = keyNamespaceFor(env, "zz98yy76");
  assert.equal(a, "devtestab12cd34");
  assert.equal(b, "devtestzz98yy76");
  assert.notEqual(a, b);
  assert.equal(keyNamespaceFor(env, "ab12cd34"), a, "stable for the same database");
  assert.ok(!isKeyInNamespace(keyNameIn(a, "org1"), b));
  assert.ok(!isKeyInNamespace(keyNameIn(b, "org1"), a));
});

t("a dev namespace falls back to VERCEL_ENV, then local", () => {
  assert.equal(keyNamespaceFor({ VERCEL_ENV: "development" }, "ab12cd34"), "developmentab12cd34");
  assert.equal(keyNamespaceFor({}, "ab12cd34"), "localab12cd34");
  assert.equal(keyNamespaceFor({ AI_GATEWAY_KEY_NAMESPACE: "!!!" }, "ab12cd34"), "localab12cd34");
});

t("a dev namespace is at most 20 characters, lowercase, with no hyphen, and keeps the whole id", () => {
  const ns = keyNamespaceFor({ AI_GATEWAY_KEY_NAMESPACE: "My-Very_Long Dev.Namespace" }, "AB12CD34");
  assert.equal(ns, "myverylongdeab12cd34");
  assert.ok(ns.length <= 20);
  assert.match(ns, /^[a-z0-9]+$/);
  assert.ok(ns.endsWith("ab12cd34"));
  // Two prefixes that only differ after the cut still get different namespaces from their ids.
  const x = keyNamespaceFor({ AI_GATEWAY_KEY_NAMESPACE: "aaaaaaaaaaaaaaaa1" }, "11111111");
  const y = keyNamespaceFor({ AI_GATEWAY_KEY_NAMESPACE: "aaaaaaaaaaaaaaaa2" }, "22222222");
  assert.notEqual(x, y);
});

t("a malformed database id is refused rather than shortening the namespace", () => {
  assert.throws(() => keyNamespaceFor({ AI_GATEWAY_KEY_NAMESPACE: "devtest" }, "ab-1"), /malformed/);
});

t("new database ids are 8 lowercase letters or digits, and differ", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const id = newInstanceId();
    assert.equal(id.length, INSTANCE_ID_LENGTH);
    assert.match(id, /^[a-z0-9]{8}$/);
    seen.add(id);
  }
  assert.equal(seen.size, 200);
  // Bytes at or above 252 are skipped, not folded in.
  assert.equal(
    newInstanceId(() => new Uint8Array(16).fill(255).map((v, i) => (i % 2 ? 0 : v))),
    "aaaaaaaa",
  );
});

t("the orphan sweep matches the namespace segment exactly", () => {
  assert.ok(isKeyInNamespace("cc-devtestab12cd34-org1", "devtestab12cd34"));
  assert.ok(isKeyInNamespace("cc-devtestab12cd34-test-org-1", "devtestab12cd34"), "an org id with hyphens is still ours");
  assert.ok(isKeyInNamespace("cc-production-abc", "production"));
  assert.ok(!isKeyInNamespace("cc-devtest2-org1", "devtest"), "a longer namespace is not ours");
  assert.ok(!isKeyInNamespace("cc-devtestab12cd34-org1", "devtest"), "the old shared namespace does not claim the new keys");
  assert.ok(!isKeyInNamespace("cc-devtest-org1", "devtestab12cd34"), "nor the new one the old keys");
  assert.ok(!isKeyInNamespace("cc-production-abc", "prod"));
  assert.ok(!isKeyInNamespace("cc-preview-abc", "production"));
  assert.ok(!isKeyInNamespace("cc-devtest-", "devtest"), "no org id, not a key we made");
  assert.ok(!isKeyInNamespace("cc-devtest", "devtest"));
  assert.ok(!isKeyInNamespace("ControlClawTest", "devtest"), "a key made by hand");
  assert.ok(!isKeyInNamespace("xcc-devtest-org1", "devtest"));
  assert.ok(!isKeyInNamespace(null, "devtest"));
  assert.ok(!isKeyInNamespace("cc--org1", ""));
});

t("a hyphenated production override still owns its keys, and only them", () => {
  assert.ok(isKeyInNamespace("cc-prod-eu-org1", "prod-eu"));
  assert.ok(!isKeyInNamespace("cc-prod-eux-org1", "prod-eu"));
  assert.ok(!isKeyInNamespace("cc-prod-org1", "prod-eu"));
});

t("key names are prefix, namespace, org id", () => {
  assert.equal(keyNameIn("production", "org_1"), "cc-production-org_1");
  assert.ok(isKeyInNamespace(keyNameIn("devtestab12cd34", "x"), "devtestab12cd34"));
});

console.log(fails ? `\n💥 ${fails} failed` : "\n✨ all passed");
process.exit(fails ? 1 : 0);
