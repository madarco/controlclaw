/**
 * Where `/` goes: the website's home page in the cloud, the console or the sign-in page on a console
 * with no website.
 *
 * Run: pnpm --filter @controlclaw/saas exec tsx lib/console-root.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { consoleRootRedirect } from "./console-root";

test("the cloud with its website keeps / as the home page", () => {
  assert.equal(consoleRootRedirect(false, true, false), null);
  assert.equal(consoleRootRedirect(true, true, false), null);
});

test("a self-hosted console sends / to the console or to sign-in", () => {
  assert.equal(consoleRootRedirect(true, true, true), "/dashboard");
  assert.equal(consoleRootRedirect(false, true, true), "/login");
});

test("a build with no website sends / to the console or to sign-in", () => {
  assert.equal(consoleRootRedirect(true, false, false), "/dashboard");
  assert.equal(consoleRootRedirect(false, false, false), "/login");
  assert.equal(consoleRootRedirect(false, false, true), "/login");
});
