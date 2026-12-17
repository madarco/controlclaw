import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SUPPORT_EMAIL } from "@/lib/edition/support";
import { supportAddress } from "./support-address";

test("the support address is the first of SUPPORT_EMAIL, else the edition's default", () => {
  const before = process.env.SUPPORT_EMAIL;
  try {
    delete process.env.SUPPORT_EMAIL;
    assert.equal(supportAddress(), DEFAULT_SUPPORT_EMAIL);
    process.env.SUPPORT_EMAIL = " , ";
    assert.equal(supportAddress(), DEFAULT_SUPPORT_EMAIL);
    process.env.SUPPORT_EMAIL = " help@example.com , ops@example.com";
    assert.equal(supportAddress(), "help@example.com");
  } finally {
    if (before === undefined) delete process.env.SUPPORT_EMAIL;
    else process.env.SUPPORT_EMAIL = before;
  }
});
