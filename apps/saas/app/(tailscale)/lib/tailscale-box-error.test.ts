/**
 * Reading a Tailscale error from an agent box (tailscale-box-error.ts).
 * Run: npx tsx --test "app/(tailscale)/lib/tailscale-box-error.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TAILSCALE_UNSUPPORTED_MESSAGE, tailscaleBoxError } from "./tailscale-box-error";

test("an old box's raw sudo failure becomes the update message (prod, 2026-09-27)", () => {
  assert.equal(tailscaleBoxError("agent 500: Tailscale could not join the network: sudo: a password is required"), TAILSCALE_UNSUPPORTED_MESSAGE);
  assert.equal(
    tailscaleBoxError("agent 500: Tailscale could not leave the network: sudo: /usr/local/bin/cc-tailscale: command not found"),
    TAILSCALE_UNSUPPORTED_MESSAGE,
  );
  // The live status read of an old box: no prefix, just sudo's own line.
  assert.equal(
    tailscaleBoxError("sudo: a terminal is required to read the password; either use the -S option to read from standard input or configure an askpass helper"),
    TAILSCALE_UNSUPPORTED_MESSAGE,
  );
});

test("a current box's 409 is shown as it is, without the status prefix", () => {
  assert.equal(tailscaleBoxError(`agent 409: ${TAILSCALE_UNSUPPORTED_MESSAGE}`), TAILSCALE_UNSUPPORTED_MESSAGE);
});

test("Tailscale's own refusals are left in its words", () => {
  assert.equal(
    tailscaleBoxError("agent 500: Tailscale could not join the network: invalid key: unauthorized"),
    "Tailscale could not join the network: invalid key: unauthorized",
  );
  assert.equal(tailscaleBoxError("This box is not signed in to a tailnet."), "This box is not signed in to a tailnet.");
  assert.equal(tailscaleBoxError(null), null);
});
