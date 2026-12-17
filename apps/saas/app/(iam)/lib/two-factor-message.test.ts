import assert from "node:assert/strict";
import { test } from "node:test";
import { twoFactorErrorMessage } from "./two-factor-message";
import { passkeyLabel } from "./passkey-label";

/**
 * The copy shown when a code is refused, and the name shown for a passkey nobody named. Both are
 * the last thing between the library's vocabulary and the reader's.
 */

test("a wrong code says what to do next, and says it differently while enrolling", () => {
  const enrolling = twoFactorErrorMessage({ code: "INVALID_CODE", message: "Invalid code" }, "enroll");
  const signingIn = twoFactorErrorMessage({ code: "INVALID_CODE", message: "Invalid code" }, "challenge");

  // Neither repeats the library's own wording, which says only that it failed.
  assert.notEqual(enrolling, "Invalid code");
  assert.notEqual(signingIn, "Invalid code");
  // While enrolling, a clock that is out is the likely cause and worth naming; at sign-in the app
  // is already known to work, so that advice would be noise.
  assert.match(enrolling, /clock/i);
  assert.doesNotMatch(signingIn, /clock/i);
});

test("being locked out is not reported as a wrong code", () => {
  const locked = twoFactorErrorMessage({ code: "ACCOUNT_TEMPORARILY_LOCKED" }, "challenge");
  assert.match(locked, /locked/i);
  // "Try the next code" is exactly the wrong advice here: the next one will fail too.
  assert.doesNotMatch(locked, /next one/i);
});

test("a spent challenge tells the reader to start again, not to retype", () => {
  const stale = twoFactorErrorMessage({ code: "INVALID_TWO_FACTOR_COOKIE" }, "challenge");
  assert.match(stale, /sign in again/i);

  const tooMany = twoFactorErrorMessage({ code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE" }, "challenge");
  assert.match(tooMany, /start again/i);
});

test("a used backup code says the codes are one-shot", () => {
  const message = twoFactorErrorMessage({ code: "INVALID_BACKUP_CODE" }, "challenge");
  assert.match(message, /once/i);
});

test("an error with no code it knows falls back to something readable", () => {
  assert.equal(twoFactorErrorMessage({ message: "Something specific" }, "challenge"), "Something specific");
  // Never an empty string: null, undefined and a bare object all have to say something.
  for (const input of [null, undefined, {}, { code: "" }]) {
    assert.ok(twoFactorErrorMessage(input, "challenge").length > 0);
  }
});

test("a known authenticator is named, and an unknown one still has a label", () => {
  assert.equal(passkeyLabel("bada5566-a7aa-401f-bd96-45619a55120d"), "1Password");
  // The AAGUID is a model id and case is not significant in one.
  assert.equal(passkeyLabel("BADA5566-A7AA-401F-BD96-45619A55120D"), "1Password");
});

test("the all-zero AAGUID and a missing one both read as a plain passkey", () => {
  // Apple zeroes it under the default attestation flow, so this is the common case, not the edge.
  assert.equal(passkeyLabel("00000000-0000-0000-0000-000000000000"), "Passkey");
  assert.equal(passkeyLabel(null), "Passkey");
  assert.equal(passkeyLabel(undefined), "Passkey");
  assert.equal(passkeyLabel(""), "Passkey");
});
