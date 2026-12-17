/**
 * Reading a device list off an agent box, and the settings the Mac app is told to type
 * (mac.schema.ts). No database and no box.
 * Run: npx tsx --test "app/(mac)/lib/mac.test.ts"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MAC_GATEWAY_PORT, deviceKind, macCliCommand, macConnectSettings, prettyPlatform } from "./mac.schema";

test("the settings are only offered once the box has a name on the tailnet", () => {
  assert.equal(macConnectSettings(null), null, "there is nothing honest to print before the box has joined");
  const s = macConnectSettings("marcobot.tail1234.ts.net")!;
  // The app's SSH mode signs in as the box's own user; the gateway stays on loopback and is
  // forwarded, which is what keeps this off the internet.
  assert.equal(s.mode, "ssh");
  assert.equal(s.sshTarget, "controlclaw@marcobot.tail1234.ts.net");
  assert.equal(s.port, MAC_GATEWAY_PORT);
  assert.equal(s.port, 18789, "OpenClaw's gateway port; the app defaults to it on both ends");
});

test("the CLI equivalent forwards the loopback port and nothing else", () => {
  assert.equal(
    macCliCommand("marcobot.tail1234.ts.net"),
    "ssh -N -L 18789:127.0.0.1:18789 controlclaw@marcobot.tail1234.ts.net",
  );
  // -N: no remote command. The tunnel is the whole point, and a shell would be a second thing to
  // explain and a second thing to get wrong.
  assert.match(macCliCommand("x.ts.net"), /^ssh -N -L /);
});

test("a device's kind decides what it is called and whether it can be cut off", () => {
  // The Mac app: an operator, which is the case this feature exists for.
  assert.equal(deviceKind({ clientMode: "operator", clientId: "openclaw-mac", role: "operator", browserOrigin: null }), "operator");
  // A node lends the agent a machine rather than driving it.
  assert.equal(deviceKind({ clientMode: "node", clientId: "node-host", role: "node", browserOrigin: null }), "node");
  // A browser that came through the console's own Open button. Checked FIRST, because one of these
  // also calls itself an operator and offering "cut off" for it would only sign a tab out.
  assert.equal(deviceKind({ clientMode: "operator", clientId: "control-ui", role: "operator", browserOrigin: "https://marcobot.vm.controlclaw.com" }), "browser");
  // Anything we do not recognise is labelled rather than guessed at.
  assert.equal(deviceKind({ clientMode: null, clientId: null, role: null, browserOrigin: null }), "other");
  assert.equal(deviceKind({ clientMode: "weird", clientId: "something", role: "x", browserOrigin: null }), "other");
});

test("platform names are what a person calls them, not OpenClaw's ids", () => {
  assert.equal(prettyPlatform("darwin", "MacBookPro18,2"), "macOS (MacBookPro18,2)");
  assert.equal(prettyPlatform("darwin", "Mac"), "macOS");
  assert.equal(prettyPlatform("darwin", null), "macOS");
  assert.equal(prettyPlatform("linux", "Linux"), "Linux");
  assert.equal(prettyPlatform("linux", "vServer"), "Linux (vServer)");
  assert.equal(prettyPlatform("win32", null), "Windows");
  assert.equal(prettyPlatform("ios", "iPhone17,1"), "iOS (iPhone17,1)");
  // Nothing to say is null, not the string "null" in the middle of a row.
  assert.equal(prettyPlatform(null, null), null);
  // An unknown platform falls back to whatever the device did say about itself.
  assert.equal(prettyPlatform("plan9", "Glenda"), "Glenda");
  assert.equal(prettyPlatform("plan9", null), "plan9");
});
