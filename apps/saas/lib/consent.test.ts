import assert from "node:assert/strict";
import { test } from "node:test";
import { consentBannerEnabled } from "./consent";

test("the banner is on only for 1 or true", () => {
  assert.equal(consentBannerEnabled("1"), true);
  assert.equal(consentBannerEnabled("true"), true);
  for (const value of [undefined, "", "0", "false", "yes", "TRUE", " 1"]) {
    assert.equal(consentBannerEnabled(value), false, String(value));
  }
});
