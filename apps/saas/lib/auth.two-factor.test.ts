import assert from "node:assert/strict";
import { test } from "node:test";
import { CHALLENGED_PATHS, SIGN_IN_PATH_LIST } from "./auth.two-factor";
import { safeRelativePath } from "./auth.two-factor.shared";

/**
 * The two rules the second-factor hook has to keep, written down because getting either wrong is
 * silent and expensive.
 */

/**
 * Endpoints that write the session cookie WITHOUT anybody signing in. Better Auth calls
 * `setSessionCookie` on all of these, and an earlier version of the hook matched by exclusion and
 * so fired on every one of them: saving your own name deleted your session and demanded a code.
 *
 * The list is the regression. If a future change reaches for "challenge anything that made a
 * session", this test is what says no.
 */
const REFRESHES_A_SESSION_BUT_IS_NOT_A_SIGN_IN = [
  // Refreshes the session when it is close to expiry — roughly a day after signing in.
  "/get-session",
  "/update-user",
  "/change-email",
  "/change-password",
  "/organization/set-active",
  "/organization/set-active-team",
  "/organization/accept-invitation",
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/generate-backup-codes",
];

test("no session-refreshing endpoint is treated as a sign-in", () => {
  for (const path of REFRESHES_A_SESSION_BUT_IS_NOT_A_SIGN_IN) {
    assert.ok(
      !SIGN_IN_PATH_LIST.includes(path),
      `${path} writes the session cookie without anybody signing in; challenging it logs people out mid-task`,
    );
  }
});

test("every path that can be challenged is one we listed as a sign-in", () => {
  for (const path of CHALLENGED_PATHS) {
    assert.ok(SIGN_IN_PATH_LIST.includes(path), path);
  }
});

test("the ways into this console are covered", () => {
  // Password is better-auth's own; the rest are the ones its plugin does not guard, which is the
  // whole reason this file exists.
  for (const path of ["/sign-in/email", "/magic-link/verify", "/verify-email"]) {
    assert.ok(SIGN_IN_PATH_LIST.includes(path), path);
  }
  // A magic link must be challenged — it is the sign-in most people here use.
  assert.ok(CHALLENGED_PATHS.includes("/magic-link/verify"));
  assert.ok(CHALLENGED_PATHS.includes("/verify-email"));
});

test("the paths that are a second factor in their own right are never challenged", () => {
  for (const path of [
    "/two-factor/verify-totp",
    "/two-factor/verify-backup-code",
    // A passkey is both factors at once.
    "/passkey/verify-authentication",
    // Asking an operator for the customer's code is not a thing that can work.
    "/admin/impersonate-user",
  ]) {
    assert.ok(!CHALLENGED_PATHS.includes(path), path);
  }
});

test("only a same-origin relative path survives the redirect guard", () => {
  assert.equal(safeRelativePath("/dashboard"), "/dashboard");
  assert.equal(safeRelativePath("/dashboard/agents?tab=x#y"), "/dashboard/agents?tab=x#y");

  for (const bad of ["//evil.com", "/\\evil.com", "https://evil.com", "evil.com", "", null, undefined]) {
    assert.equal(safeRelativePath(bad), null, JSON.stringify(bad));
  }
});

test("control characters are rejected, because browsers strip them out of a URL", () => {
  // This is the one a prefix check misses: a browser parsing "/\t//evil.com" drops the tab, and
  // what is left is protocol-relative — so the guard has to refuse it before that happens.
  for (const bad of ["/\t//evil.com", "/\n//evil.com", "/\r//evil.com", "/\u0000//evil.com", "/\u007F//evil.com"]) {
    assert.equal(safeRelativePath(bad), null, JSON.stringify(bad));
  }
});

test("the fallback is returned rather than null when one is given", () => {
  assert.equal(safeRelativePath(null, "/dashboard"), "/dashboard");
  assert.equal(safeRelativePath("https://evil.com", "/dashboard"), "/dashboard");
  assert.equal(safeRelativePath("/\t//evil.com", "/dashboard"), "/dashboard");
  assert.equal(safeRelativePath("/settings/security", "/dashboard"), "/settings/security");
});
