import assert from "node:assert/strict";
import { test } from "node:test";
import type { VmStopReason } from "@/lib/db/schema/vm";
import { stopDay, stopLine, stoppedOnPurpose } from "./stop-reason";

const now = new Date("2026-11-15T12:00:00Z");
const at = "2026-11-14T09:30:00Z";
const r = (kind: VmStopReason["kind"], extra: Partial<VmStopReason> = {}): VmStopReason => ({ kind, layer: "server", at, ...extra });

test("a person's stop names them by first name with the day, and keeps the note for the sentence", () => {
  const line = stopLine(r("person", { by: { userId: "u", name: "Jordan Lee" }, note: "Holidays" }), { now })!;
  assert.equal(line.label, "Stopped by Jordan, 14 Nov");
  assert.match(line.detail, /stopped by Jordan Lee, 14 Nov\. Note: “Holidays”/);
  assert.equal(line.unexpected, false);
  assert.equal(line.action, "start");
});

test("an email for a name never shows its domain on the card", () => {
  assert.equal(stopLine(r("person", { by: { name: "jordan@acme.io" } }), { now })!.label, "Stopped by jordan, 14 Nov");
  assert.equal(stopLine(r("person"), { now })!.label, "Stopped by someone, 14 Nov");
});

test("the plan, a suspension, a ban, ControlClaw and a snapshot each say so", () => {
  assert.equal(stopLine(r("plan_ended"), { now })!.label, "Stopped: the plan ended");
  assert.equal(stopLine(r("plan_ended"), { now })!.action, "billing");
  assert.equal(stopLine(r("suspended"), { now })!.label, "Stopped: organization suspended");
  assert.equal(stopLine(r("banned"), { now })!.label, "Stopped: organization banned");
  assert.equal(stopLine(r("admin"), { now })!.label, "Stopped by ControlClaw, 14 Nov");
  assert.equal(stopLine(r("snapshot"), { now })!.label, "Stopped for a snapshot");
  assert.equal(stopLine(r("agent", { layer: "openclaw" }), { now })!.label, "Stopped itself, 14 Nov");
  assert.equal(stopLine(r("doctor", { layer: "openclaw" }), { now })!.label, "Running OpenClaw doctor");
});

test("the support address is said only when the console has one", () => {
  assert.equal(stopLine(r("admin"), { now, support: "help@example.com" })!.detail, "The agent was stopped by ControlClaw support, 14 Nov. Write to help@example.com to ask why.");
  assert.equal(stopLine(r("admin"), { now })!.detail, "The agent was stopped by ControlClaw support, 14 Nov.");
  assert.equal(stopLine(r("suspended"), { now, support: "help@example.com" })!.detail, "The agent was stopped because the organization is suspended. Write to help@example.com.");
  assert.equal(stopLine(r("suspended"), { now, support: null })!.detail, "The agent was stopped because the organization is suspended.");
});

test("a stop nobody made needs help: Doctor for an agent, Start for the firewall, and how it went off", () => {
  const agent = stopLine(r("unexpected", { how: "provider" }), { now })!;
  assert.equal(agent.label, "Stopped unexpectedly");
  assert.equal(agent.unexpected, true);
  assert.equal(agent.action, "doctor");
  assert.match(agent.detail, /powered off at Hetzner/);
  const fw = stopLine(r("unexpected", { how: "inside" }), { role: "mitm", now })!;
  assert.equal(fw.action, "start");
  assert.match(fw.detail, /^The firewall stopped unexpectedly/);
  assert.match(fw.detail, /shut down by itself/);
});

test("no reason says nothing; on purpose is every kind but unexpected", () => {
  assert.equal(stopLine(null), null);
  assert.equal(stoppedOnPurpose(null), false);
  assert.equal(stoppedOnPurpose(r("person")), true);
  assert.equal(stoppedOnPurpose(r("unexpected")), false);
});

test("the day carries the year only when it is not this year's", () => {
  assert.equal(stopDay("2026-03-02T10:00:00Z", now), "2 Mar");
  assert.equal(stopDay("2025-03-02T10:00:00Z", now), "2 Mar 2025");
  assert.equal(stopDay("not a date", now), "");
});
