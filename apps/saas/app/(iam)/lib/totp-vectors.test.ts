import assert from "node:assert/strict";
import { test } from "node:test";
import { base32Decode, totp } from "@/lib/totp-authenticator";

/**
 * The TOTP generator the Playwright specs use, checked against the published RFC 6238 vectors.
 *
 * It is the one piece of the two-factor work with nothing behind it: if it quietly produced wrong
 * codes the specs would still fail, but they would fail looking exactly like a broken feature. The
 * vectors settle which of the two it is.
 *
 * The file lives here, next to the feature it guards, rather than beside the helper in `e2e/`,
 * because the unit runner skips that directory (`scripts/run-tests.mjs`) — so a copy there would
 * never run in CI, which is the only place it matters.
 */

// RFC 6238 Appendix B: the SHA-1 vectors use the ASCII secret "12345678901234567890".
const RFC_SECRET_BASE32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("base32 decodes to the bytes the RFC names", () => {
  assert.equal(base32Decode(RFC_SECRET_BASE32).toString("utf8"), "12345678901234567890");
});

test("base32 tolerates padding, spaces and lower case", () => {
  assert.equal(base32Decode("mzxw6===").toString("utf8"), "foo");
  assert.equal(base32Decode("MZXW 6===").toString("utf8"), "foo");
});

test("a character outside the alphabet is refused rather than guessed at", () => {
  // `1`, `8`, `0` and `O` are all absent from RFC 4648 base32, which is why a key pasted with a
  // stray word in it must throw instead of silently decoding to something else.
  assert.throws(() => base32Decode("MZXW6!!!"), /base32/i);
  assert.throws(() => base32Decode("COPY0"), /base32/i);
});

test("the RFC 6238 SHA-1 vectors come out exactly", () => {
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [seconds, expected] of vectors) {
    assert.equal(
      totp(RFC_SECRET_BASE32, { at: new Date(seconds * 1000), digits: 8 }),
      expected,
      `T=${seconds}`,
    );
  }
});

test("six digits is the last six of the eight", () => {
  const at = new Date(1111111109 * 1000);
  assert.equal(totp(RFC_SECRET_BASE32, { at, digits: 8 }), "07081804");
  assert.equal(totp(RFC_SECRET_BASE32, { at }), "081804");
});

test("a code holds for its whole 30-second window and then changes", () => {
  const base = 1111111109;
  // 1111111109 and 1111111111 are in different windows per the vectors above; two moments inside
  // one window must agree.
  const windowStart = Math.floor(base / 30) * 30;
  assert.equal(
    totp(RFC_SECRET_BASE32, { at: new Date(windowStart * 1000) }),
    totp(RFC_SECRET_BASE32, { at: new Date((windowStart + 29) * 1000) }),
  );
  assert.notEqual(
    totp(RFC_SECRET_BASE32, { at: new Date(windowStart * 1000) }),
    totp(RFC_SECRET_BASE32, { at: new Date((windowStart + 30) * 1000) }),
  );
});

test("offsetSteps moves whole windows, which is how a spec makes a wrong code", () => {
  const at = new Date(1111111109 * 1000);
  assert.equal(
    totp(RFC_SECRET_BASE32, { at, offsetSteps: 1 }),
    totp(RFC_SECRET_BASE32, { at: new Date((1111111109 + 30) * 1000) }),
  );
  assert.notEqual(totp(RFC_SECRET_BASE32, { at }), totp(RFC_SECRET_BASE32, { at, offsetSteps: -20 }));
});
