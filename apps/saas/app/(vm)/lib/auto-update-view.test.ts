import test from "node:test";
import assert from "node:assert/strict";
import { autoRunStatus, autoUpdateActive, failedLastRun, firewallGrantAt, needsConfirmAgain, type AutoUpdateRead } from "./auto-update-view";
import { autoSlotOf, updateSlotState, type AutoRead } from "@/app/(dashboard)/components/OverviewUpdateSlot";
import type { UpdateStatusView } from "../components/UpdateStatus";
import { forgottenLead } from "@/app/(mitm)/components/FirewallForgottenNotice";

/**
 * What the console says about automatic updates when the console and the firewall disagree
 * (docs/features/auto-updates.md#a-new-firewall): the console has them on, a new firewall holds no
 * permission, and every nightly run is refused with "Automatic updates are off."
 */

const read = (over: Partial<AutoUpdateRead> = {}): AutoUpdateRead => ({
  autoUpdate: true,
  supported: true,
  firewallConfirmedAt: "2026-10-05T10:00:00Z",
  lastRun: null,
  ...over,
});

const refused = { at: "2026-11-12T02:11:00Z", status: "failed" as const, error: "Automatic updates are off." };

test("on counts only when the firewall reports the permission", () => {
  assert.equal(autoUpdateActive(read()), true);
  assert.equal(needsConfirmAgain(read()), false);
  // A new firewall after the last agent was deleted: on in the console, nothing on the firewall.
  const fresh = read({ firewallConfirmedAt: null });
  assert.equal(needsConfirmAgain(fresh), true);
  assert.equal(autoUpdateActive(fresh), false);
  // Off in the console: nothing to confirm.
  assert.equal(needsConfirmAgain(read({ autoUpdate: false, firewallConfirmedAt: null })), false);
  // A firewall that does not report automatic updates (too old, or not reported yet) says nothing either way.
  assert.equal(needsConfirmAgain(read({ supported: false, firewallConfirmedAt: null })), false);
  assert.equal(autoUpdateActive(read({ supported: false, firewallConfirmedAt: null })), true);
});

test("a failed last run shows until the firewall is given the permission after it", () => {
  assert.deepEqual(failedLastRun(read({ firewallConfirmedAt: null, lastRun: refused })), refused);
  assert.deepEqual(failedLastRun(read({ lastRun: refused })), refused, "the permission predates the run: still failing");
  assert.equal(failedLastRun(read({ firewallConfirmedAt: "2026-11-13T09:00:00Z", lastRun: refused })), null, "confirmed again since");
  assert.equal(failedLastRun(read({ lastRun: { ...refused, status: "done", error: null } })), null);
  assert.equal(failedLastRun(read({ autoUpdate: false, lastRun: refused })), null, "turned off: history");
});

test("batch statuses map to the last-run line", () => {
  assert.equal(autoRunStatus("done"), "done");
  assert.equal(autoRunStatus("cancelled"), "cancelled", "a run someone cancelled is not a failure");
  for (const s of ["failed", "expired"]) assert.equal(autoRunStatus(s), "failed");
  for (const s of ["queued", "awaiting_code", "running"]) assert.equal(autoRunStatus(s), "running");
  assert.equal(failedLastRun(read({ lastRun: { ...refused, status: "cancelled", error: null } })), null);
});

test("a grant recorded after the firewall's last beat counts until the next beat says so", () => {
  const beat = { autoUpdateConfirmedAt: null, at: "2026-11-13T10:00:00Z" };
  assert.equal(firewallGrantAt({ ...beat, autoUpdateConfirmedAt: "2026-11-13T09:00:00Z" }, null), "2026-11-13T09:00:00Z", "what the firewall says wins");
  assert.equal(firewallGrantAt(beat, new Date("2026-11-13T10:00:30Z")), "2026-11-13T10:00:30.000Z", "applied between two beats");
  // The production case: the console's grant is from October, the new firewall's beat from today.
  assert.equal(firewallGrantAt(beat, new Date("2026-10-05T10:00:00Z")), null);
  assert.equal(firewallGrantAt(null, new Date()), null, "no firewall");
  assert.equal(firewallGrantAt(beat, null), null);
});

const auto = (over: Partial<AutoRead> = {}): AutoRead => ({
  orgId: "o",
  on: true,
  byDefault: false,
  awaitingCode: false,
  confirmAgain: false,
  failed: null,
  ...over,
});

const status = (over: Partial<UpdateStatusView> = {}): UpdateStatusView => ({
  loaded: true,
  failed: false,
  supported: true,
  count: 0,
  updatable: 0,
  hasBatch: false,
  running: false,
  offer: false,
  checkedAt: null,
  open: () => undefined,
  ...over,
});

test("the Overview line says when the firewall must confirm again, and does not claim on", () => {
  assert.equal(autoSlotOf(auto(), false), "quiet");
  assert.equal(autoSlotOf(auto({ confirmAgain: true }), false), "confirm");
  assert.equal(autoSlotOf(auto({ confirmAgain: true }), true), "confirm", "the off reminder's dismissal does not hide it");
  assert.equal(autoSlotOf(auto({ confirmAgain: true, awaitingCode: true }), false), "code", "the code it sent comes first");
  assert.deepEqual(autoSlotOf(auto({ failed: "Automatic updates are off." }), false), { failed: "Automatic updates are off." });
  assert.equal(autoSlotOf(auto({ on: false }), false), "off");
  assert.equal(autoSlotOf(auto({ on: false }), true), "quiet");
  assert.equal(autoSlotOf(auto({ on: false, byDefault: true }), false), "pending");

  assert.deepEqual(updateSlotState(status(), "confirm"), { kind: "auto-confirm" });
  assert.deepEqual(updateSlotState(status({ count: 3, updatable: 3 }), "confirm"), { kind: "auto-confirm" }, "before the update count");
  assert.deepEqual(updateSlotState(status({ running: true }), "confirm"), { kind: "running" });
  assert.deepEqual(updateSlotState(status(), { failed: "Automatic updates are off." }), { kind: "auto-failed", reason: "Automatic updates are off." });
});

test("the forgotten notice names the previous firewall and the day it went", () => {
  assert.equal(
    forgottenLead("2026-11-06T09:30:00Z"),
    "Your previous firewall was deleted on 6 Nov, with the keys and accounts stored on it.",
  );
});
