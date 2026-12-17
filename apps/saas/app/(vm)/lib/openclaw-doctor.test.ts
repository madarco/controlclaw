import assert from "node:assert/strict";
import { test } from "node:test";
import { OPENCLAW_DOCTOR_FEATURE, OPENCLAW_DOCTOR_MAX_MS, doctorUnavailable, liveStopReason, ownRestartFailed } from "./openclaw-doctor";

test("it runs on a running agent whose software has the route", () => {
  assert.equal(doctorUnavailable({ status: "running", software: { features: [OPENCLAW_DOCTOR_FEATURE] } }), null);
  assert.match(doctorUnavailable({ status: "off", software: { features: [OPENCLAW_DOCTOR_FEATURE] } })!, /Start it first/);
  assert.match(doctorUnavailable({ status: "running", software: { features: ["doctor_v1"] } })!, /too old/);
  assert.match(doctorUnavailable({ status: "running", software: null })!, /too old/);
});

test("a doctor run's reason ends by itself; others hold", () => {
  const now = new Date("2026-11-15T12:00:00Z");
  const doctor = { kind: "doctor" as const, layer: "openclaw" as const, at: new Date(now.getTime() - 60_000).toISOString() };
  assert.deepEqual(liveStopReason(doctor, now), doctor);
  assert.equal(liveStopReason({ ...doctor, at: new Date(now.getTime() - OPENCLAW_DOCTOR_MAX_MS - 1).toISOString() }, now), null);
  const person = { kind: "person" as const, layer: "server" as const, at: "2025-01-01T00:00:00Z" };
  assert.deepEqual(liveStopReason(person, now), person);
  assert.equal(liveStopReason(null, now), null);
});

test("doctor's own failed restart of a system unit is flagged when OpenClaw started again", () => {
  const out = "Doctor could not complete maintenance.\nDoctor gateway-restoration failed. The managed Gateway could not be restored after Doctor maintenance: Error: openclaw.service is a system-scope unit (/etc/systemd/system/openclaw.service)\n\n[exit code 1]";
  const run = { phase: "failed" as const, ok: false, started: true, output: out };
  assert.equal(ownRestartFailed(run), true);
  assert.equal(ownRestartFailed({ ...run, started: false }), false, "OpenClaw did not come back: a plain failure");
  assert.equal(ownRestartFailed({ ...run, output: "✗ Invalid config\n[exit code 1]" }), false);
});
