import assert from "node:assert/strict";
import { test } from "node:test";
import { isWidening, requestEgressCreateSchema, type EgressRuleShape } from "../settings-change";

const rule = (effect: string, extra: Partial<EgressRuleShape> = {}): EgressRuleShape => ({
  matchDomain: "api.example.com",
  matchMethod: null,
  matchPath: null,
  matchPort: null,
  effect,
  enabled: true,
  ...extra,
});

test("new rules: allow and ask widen, block does not", () => {
  assert.equal(isWidening(null, rule("allow")), true);
  assert.equal(isWidening(null, rule("require_permission")), true);
  assert.equal(isWidening(null, rule("block")), false);
});

test("removing or disabling a block or an ask widens; removing an allow does not", () => {
  assert.equal(isWidening(rule("block"), null), true);
  assert.equal(isWidening(rule("block"), rule("block", { enabled: false })), true);
  assert.equal(isWidening(rule("require_permission"), null), true);
  assert.equal(isWidening(rule("allow"), null), false);
  assert.equal(isWidening(rule("allow"), rule("allow", { enabled: false })), false);
});

test("re-enabling a disabled block restricts; re-enabling a disabled allow widens", () => {
  assert.equal(isWidening(rule("block", { enabled: false }), rule("block")), false);
  assert.equal(isWidening(rule("allow", { enabled: false }), rule("allow")), true);
});

test("a more permissive effect widens, a stricter one does not, and a moved rule always widens", () => {
  assert.equal(isWidening(rule("block"), rule("allow")), true);
  assert.equal(isWidening(rule("allow"), rule("require_permission")), false);
  assert.equal(isWidening(rule("block"), rule("block", { matchDomain: "other.example.com" })), true);
  assert.equal(isWidening(rule("allow"), rule("allow", { matchPath: "/v2/*" })), true);
});

test("an agent cannot ask for a port, a tunnel or a residential exit", () => {
  const parsed = requestEgressCreateSchema.parse({ host: "a.example", effect: "allow", reason: "x", port: 8443, exit: "residential" });
  assert.equal("port" in parsed, false);
  assert.equal("exit" in parsed, false);
  assert.equal(requestEgressCreateSchema.safeParse({ host: "a.example", effect: "tunnel", reason: "x" }).success, false);
});
