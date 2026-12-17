/**
 * Unit tests for reading a box's OpenClaw state (no DB calls).
 * Run: npx tsx "app/(agents)/lib/openclaw-state.test.ts"
 */
import assert from "node:assert/strict";
import { openClawCanOpen, openClawIsSettling, openClawIsUp, openClawOpenBlockedReason, openClawStateOf } from "./openclaw-state";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

t("the box's state wins over the unit's active bit", () => {
  // The unit is active from the moment the process is spawned; the gateway answers 12-25 s later.
  assert.equal(openClawStateOf({ active: true, state: "starting" }), "starting");
  assert.equal(openClawStateOf({ active: true, state: "running" }), "active");
  assert.equal(openClawStateOf({ active: false, state: "restarting" }), "restarting");
  assert.equal(openClawStateOf({ active: true, state: "crashing" }), "crashing");
  assert.equal(openClawStateOf({ active: false, state: "crashing" }), "crashing");
  assert.equal(openClawStateOf({ active: false, state: "failed" }), "crashing");
  assert.equal(openClawStateOf({ active: false, state: "stopped" }), "inactive");
});

t("an older vm-agent with no state is read from the unit", () => {
  assert.equal(openClawStateOf({ active: true }), "active");
  assert.equal(openClawStateOf({ active: false, status: "inactive" }), "inactive");
  assert.equal(openClawStateOf({ active: false, status: "failed" }), "inactive");
  assert.equal(openClawStateOf({ active: true, state: "something-new" }), "active");
});

t("unknown is unknown, not stopped", () => {
  // Prod 2026-10-08 (Lydia): the agent answered on Telegram while the page said "OpenClaw stopped".
  assert.equal(openClawStateOf({ active: false, state: "unknown", status: "unknown" }), "unknown");
  // An older vm-agent whose `systemctl is-active` could not be read answers status "unknown".
  assert.equal(openClawStateOf({ active: false, status: "unknown" }), "unknown");
  assert.equal(openClawStateOf({ active: false, status: "" }), "unknown");
  assert.equal(openClawStateOf({ active: false }), "unknown");
  // Its gateway answered the agent's handshake: running, whatever the unit said.
  assert.equal(openClawStateOf({ active: false, status: "inactive", gateway: true }), "active");
});

t("Open only when it can work", () => {
  assert.equal(openClawCanOpen("active"), true);
  assert.equal(openClawCanOpen("unknown"), true);
  for (const s of ["starting", "restarting", "crashing", "inactive"] as const) {
    assert.equal(openClawCanOpen(s), false, s);
    assert.ok(openClawOpenBlockedReason(s), `${s} says why`);
  }
  assert.equal(openClawOpenBlockedReason("active"), undefined);
});

t("Stop applies while it is up or on its way up", () => {
  assert.equal(openClawIsUp("starting"), true);
  assert.equal(openClawIsUp("crashing"), true);
  assert.equal(openClawIsUp("inactive"), false);
  assert.equal(openClawIsUp("unknown"), false);
});

t("settling states are read again soon; settled ones are not", () => {
  assert.equal(openClawIsSettling("starting"), true);
  assert.equal(openClawIsSettling("restarting"), true);
  assert.equal(openClawIsSettling("crashing"), true);
  assert.equal(openClawIsSettling("active"), false);
  assert.equal(openClawIsSettling("inactive"), false);
  assert.equal(openClawIsSettling("unknown"), false);
});

console.log(fails === 0 ? "\nAll openclaw-state tests passed" : `\n${fails} test(s) failed`);
process.exit(fails === 0 ? 0 : 1);
