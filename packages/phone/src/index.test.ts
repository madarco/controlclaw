import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PHONE_SETUP_ERRORS,
  phoneSetupErrorCode,
  phoneSetupErrorMessage,
} from "./index.js";
test("only fixed setup metadata crosses the phone boundary", () => {
  for (const code of PHONE_SETUP_ERRORS) {
    assert.equal(phoneSetupErrorCode(code), code);
    assert(phoneSetupErrorMessage(code));
  }
  for (const input of [
    undefined,
    null,
    {},
    "plugin_busy token=private",
    "AC" + "a".repeat(32),
  ]) {
    assert.equal(phoneSetupErrorCode(input), undefined);
    assert.equal(
      phoneSetupErrorMessage(input),
      phoneSetupErrorMessage("phone_setup_failed"),
    );
  }
  assert(!phoneSetupErrorMessage(undefined).includes("2026.11.3"));
});
