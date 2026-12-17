import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentHasDoctor,
  agentLine,
  channelsStep,
  clockDriftMs,
  creditLine,
  dashboardNotices,
  diskDetail,
  doctorFixes,
  firewallLine,
  formatBytes,
  firewallCallsLine,
  killLine,
  memoryDetail,
  meterTone,
  nextReadMs,
  modelStep,
  networkLine,
  openclawLine,
  patchesStep,
  resourcesView,
  systemLine,
  updateLine,
  worst,
  type BoxSummary,
  type FirewallFacts,
  type PatchReport,
} from "./health-rules";

const now = new Date("2026-10-08T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const fw = (over: Partial<FirewallFacts> = {}): FirewallFacts => ({ exists: true, status: "running", lastSeenAt: ago(5_000), serviceStatus: "active", ...over });
const summary = (over: Partial<BoxSummary> = {}): BoxSummary => ({
  now: now.getTime(),
  openclaw: { state: "running", gateway: true },
  disk: { usedPct: 40, freeBytes: 10e9 },
  memory: { usedPct: 50, totalBytes: 4e9 },
  load1: 0.2,
  cpus: 2,
  clock: { ntpSynced: true },
  dns: { ok: true, ms: 3 },
  egress: { ok: true, ms: 2 },
  rebootRequired: false,
  ...over,
});

test("firewall: up, quiet, down, proxy stopped, missing", () => {
  assert.equal(firewallLine(fw(), now).tone, "ok");
  assert.equal(firewallLine(fw({ lastSeenAt: ago(45_000) }), now).tone, "warn");
  const down = firewallLine(fw({ lastSeenAt: ago(10 * 60_000) }), now);
  assert.equal(down.tone, "err");
  assert.match(down.detail!, /10 minutes ago/);
  assert.deepEqual(down.fixes.map((f) => f.kind), ["firewall-page", "support"]);
  const proxy = firewallLine(fw({ serviceStatus: "failed" }), now);
  assert.equal(proxy.tone, "err");
  // Up but broken: restart it, or read its logs. Down: its page, which can power it on.
  assert.deepEqual(proxy.fixes.map((f) => f.kind), ["restart-firewall", "firewall-logs"]);
  assert.deepEqual(firewallLine(fw({ lastSeenAt: ago(45_000) }), now).fixes.map((f) => f.kind), ["firewall-page"]);
  assert.equal(firewallLine({ exists: false, status: null, lastSeenAt: null, serviceStatus: null }, now).tone, "err");
});

test("agent: online, off, unreachable, unreachable from the console only, service down", () => {
  const running = { status: "running", errorMessage: null };
  assert.equal(agentLine(running, { kind: "ok", summary: summary(), rttMs: 40, at: now.getTime() }, null, true, now).tone, "ok");
  assert.equal(agentLine(running, { kind: "old" }, null, true, now).tone, "ok");
  assert.equal(agentLine({ status: "off", errorMessage: null }, { kind: "skipped" }, null, true, now).fixes[0]!.kind, "turn-on-agent");

  const lost = agentLine(running, { kind: "down", reason: "timeout" }, { ok: false, at: now.toISOString(), lastOkAt: ago(10 * 60_000).toISOString(), error: "timeout" }, true, now);
  assert.equal(lost.tone, "err");
  assert.equal(lost.title, "The agent is unreachable");
  assert.equal(lost.fixes[0]!.kind, "doctor");

  const consoleOnly = agentLine(running, { kind: "down", reason: "timeout" }, { ok: true, at: now.toISOString(), lastOkAt: now.toISOString(), error: null }, true, now);
  assert.equal(consoleOnly.tone, "warn");

  const noDoctorWithoutFirewall = agentLine(running, { kind: "down", reason: "refused" }, null, false, now);
  assert.deepEqual(noDoctorWithoutFirewall.fixes.map((f) => f.kind), ["firewall-page", "support"]);

  assert.match(agentLine(running, { kind: "down", reason: "service_down" }, null, true, now).title, /management service/);
  const stuck = { ok: false, at: now.toISOString(), lastOkAt: ago(10 * 60_000).toISOString(), error: "timeout" as const };
  assert.equal(agentLine({ status: "stopping", errorMessage: null }, { kind: "skipped" }, null, true, now).tone, "neutral");
  assert.equal(agentLine({ status: "stopping", errorMessage: null }, { kind: "skipped" }, stuck, true, now).tone, "err");
  assert.equal(agentLine({ status: "stopping", errorMessage: null }, { kind: "old" }, stuck, true, now).tone, "ok");
  assert.equal(agentLine({ status: "error", errorMessage: "Boom" }, { kind: "skipped" }, null, true, now).detail, "Boom");
});

test("OpenClaw states map to plain words and the right fix", () => {
  assert.equal(openclawLine("running").tone, "ok");
  assert.equal(openclawLine("starting").tone, "warn");
  assert.deepEqual(openclawLine("stopped").fixes.map((f) => f.kind), ["start-agent", "logs"]);
  assert.equal(openclawLine("crashing").fixes[0]!.kind, "logs");
  assert.equal(openclawLine(null).tone, "neutral");
});

test("openclaw: running but not answering, or stuck on one call", () => {
  const silent = openclawLine("running", { answers: false, stalled: { kind: "tool", name: "browser", minutes: 40 } });
  assert.equal(silent.tone, "err");
  assert.equal(silent.title, "OpenClaw isn’t answering");
  assert.deepEqual(silent.fixes.map((f) => f.kind), ["restart-agent", "logs"]);
  const stuck = openclawLine("running", { answers: true, stalled: { kind: "tool", name: "browser", minutes: 26 } });
  assert.equal(stuck.tone, "warn");
  assert.equal(stuck.title, "A browser call has been running for 26 minutes");
  assert.equal(openclawLine("running", { stalled: { kind: "tool", name: null, minutes: 16 } }).title, "A tool call has been running for 16 minutes");
  assert.equal(openclawLine("running", { stalled: { kind: "run", name: null, minutes: 31 } }).title, "One request has made no progress for 31 minutes");
  // Not yet probed, an older agent, and states where it is not running anyway.
  assert.equal(openclawLine("running", { answers: null, stalled: null }).tone, "ok");
  assert.equal(openclawLine("running", {}).tone, "ok");
  assert.equal(openclawLine("stopped", { answers: false }).title, "OpenClaw is stopped");
});

test("update: running, failed, available, current", () => {
  assert.equal(updateLine({ updating: true, phase: "running", lastChange: null, available: "available" }).tone, "neutral");
  assert.equal(updateLine({ updating: false, phase: "failed", lastChange: null, available: "current" }).tone, "err");
  assert.equal(updateLine({ updating: false, phase: null, lastChange: "failed", available: "current" }).tone, "err");
  assert.equal(updateLine({ updating: false, phase: null, lastChange: "applied", available: "available" }).fixes[0]!.kind, "update");
  assert.equal(updateLine({ updating: false, phase: null, lastChange: null, available: "current" }).tone, "ok");
});

test("kill switch and included AI lines appear only when they matter", () => {
  assert.equal(killLine({ orgEngaged: false, agentState: "off" }), null);
  assert.equal(killLine({ orgEngaged: false, agentState: null }), null);
  assert.equal(killLine({ orgEngaged: false, agentState: "on" })!.tone, "err");
  assert.equal(killLine({ orgEngaged: false, agentState: "failed" })!.tone, "warn");
  assert.equal(killLine({ orgEngaged: true, agentState: null })!.tone, "err");
  assert.equal(creditLine(false, { state: "empty", paused: true, orgExhausted: false }), null);
  assert.equal(creditLine(true, { state: "ok", paused: false, orgExhausted: false })!.tone, "ok");
  assert.equal(creditLine(true, { state: "empty", paused: true, orgExhausted: false })!.tone, "err");
  assert.equal(creditLine(true, { state: "ok", paused: false, orgExhausted: true })!.fixes[0]!.kind, "model");
});

test("system: disk, memory and clock thresholds", () => {
  assert.equal(systemLine(summary(), 0).tone, "ok");
  const full = systemLine(summary({ disk: { usedPct: 96.2, freeBytes: 1e8 } }), 0);
  assert.equal(full.tone, "err");
  assert.equal(full.title, "The disk is nearly full");
  assert.match(full.detail!, /^Disk 96% full/);
  assert.equal(systemLine(summary({ memory: { usedPct: 93, totalBytes: 4e9 } }), 0).title, "Memory is nearly full");
  assert.equal(systemLine(summary(), 45_000).tone, "err");
  assert.equal(systemLine(summary({ clock: { ntpSynced: false } }), 0).title, "The clock is off");
});

test("clock drift allows for the round trip", () => {
  const at = now.getTime();
  assert.equal(clockDriftMs({ now: at - 100 }, at, 200), 0);
  assert.equal(Math.round(clockDriftMs({ now: at - 10_100 }, at, 200)), 9_900);
});

test("network: egress and DNS through the firewall", () => {
  assert.equal(networkLine(summary()).tone, "ok");
  assert.equal(networkLine(summary({ egress: { ok: false, ms: 3000, reason: "timeout" } })).title, "The agent can’t reach the firewall’s proxy");
  assert.equal(networkLine(summary({ dns: { ok: false, ms: 3, reason: "not_found" } })).tone, "err");
  assert.equal(networkLine(summary({ dns: null, egress: null })).tone, "neutral");
  assert.deepEqual(networkLine(summary({ dns: { ok: false, ms: 3, reason: "not_found" } })).fixes.map((f) => f.kind), ["restart-firewall", "firewall-logs"]);
  assert.deepEqual(networkLine(summary({ dns: { ok: false, ms: 3, reason: "not_found" } }), false).fixes.map((f) => f.kind), ["firewall-page"]);
});

test("network: the proxy answers but new connections do not get out", () => {
  const jammed = networkLine(summary({ outbound: { ok: false, jammed: true } }));
  assert.equal(jammed.tone, "err");
  assert.equal(jammed.title, "The agent’s web access is stuck");
  assert.deepEqual(jammed.fixes.map((f) => f.kind), ["update", "doctor"]);
  const blocked = networkLine(summary({ outbound: { ok: false, jammed: false } }));
  assert.equal(blocked.title, "The agent’s connections aren’t getting through the firewall");
  assert.deepEqual(blocked.fixes.map((f) => f.kind), ["restart-firewall", "firewall-logs"]);
  assert.equal(networkLine(summary({ outbound: { ok: true, jammed: false } })).tone, "ok");
  assert.equal(networkLine(summary({ outbound: null })).tone, "ok");
  // The proxy being unreachable is still the first thing said.
  assert.equal(networkLine(summary({ egress: { ok: false, ms: 3000, reason: "timeout" }, outbound: { ok: false, jammed: false } })).title, "The agent can’t reach the firewall’s proxy");
});

test("model and channels steps", () => {
  assert.equal(modelStep({ ok: true, ms: 1200, provider: "openai" }).detail, "openai answered in 1.2 s.");
  assert.equal(modelStep({ ok: false, provider: "openai", reason: "auth" }).status, "fail");
  assert.equal(modelStep({ ok: false, provider: "openai", reason: "rate_limit" }).status, "warn");
  assert.equal(modelStep({ ok: false, provider: "controlclaw", reason: "format" }).status, "warn");
  assert.equal(modelStep({ ok: false, provider: null, reason: "unsupported" }).fixes[0]!.kind, "update");
  assert.equal(channelsStep([]).status, "ok");
  const bad = channelsStep([{ label: "Telegram", connected: false, lastError: "401 Unauthorized", setupFailed: false }, { label: "Email", connected: true, lastError: null, setupFailed: false }]);
  assert.equal(bad.status, "fail");
  assert.equal(bad.detail, "Telegram is not connected: 401 Unauthorized.");
  assert.equal(channelsStep([{ label: "Telegram", connected: false, lastError: "The agent is not running. Start it.", setupFailed: false }]).detail, "Telegram is not connected: The agent is not running. Start it.");
});

test("dashboard: one line when the firewall is down, one per unreachable agent, nothing when well", () => {
  const agents = [
    { id: "a", name: "Ada", status: "running" },
    { id: "b", name: "Bob", status: "running" },
  ];
  assert.deepEqual(dashboardNotices(fw(), agents, null, now), []);
  assert.deepEqual(dashboardNotices(fw(), [], null, now), []);
  assert.deepEqual(dashboardNotices(fw({ lastSeenAt: ago(5 * 60_000) }), agents, null, now).length, 1);
  assert.deepEqual(dashboardNotices(fw({ status: "off", lastSeenAt: ago(5 * 60_000) }), agents, null, now), []);
  const reach = {
    a: { ok: true, at: now.toISOString(), lastOkAt: now.toISOString(), error: null },
    b: { ok: false, at: now.toISOString(), lastOkAt: ago(10 * 60_000).toISOString(), error: "timeout" as const },
  };
  assert.deepEqual(dashboardNotices(fw(), agents, reach, now), [{ vmId: "b", subject: "Bob", text: "is unreachable. Its firewall hasn’t reached it for a few minutes." }]);
  // One missed read is not "unreachable".
  assert.deepEqual(dashboardNotices(fw(), agents, { ...reach, b: { ...reach.b, lastOkAt: ago(70_000).toISOString() } }, now), []);
});

test("worst tone wins", () => {
  assert.equal(worst(["ok", "warn", "neutral"]), "warn");
  assert.equal(worst(["ok", "err", "warn"]), "err");
  assert.equal(worst(["neutral"]), "neutral");
});

test("patches: a newer OpenClaw than the meeting fixes were reviewed for names the feature", () => {
  const report = (items: PatchReport["items"], openclaw = "2026.9.9"): PatchReport => ({ openclaw, items });
  const ok = patchesStep(report([{ id: "meetings_runtime", status: "ok", expected: "2026.9.7" }], "2026.9.7"), false);
  assert.equal(ok.status, "ok");
  assert.equal(ok.detail, "OpenClaw 2026.9.7: every patch and add-on matches.");

  const meet = patchesStep(report([{ id: "meetings_runtime", status: "mismatch", expected: "2026.9.7", actual: "2026.9.9" }]), true);
  assert.equal(meet.status, "fail");
  assert.match(meet.detail!, /^Meetings can’t join: OpenClaw 2026\.9\.9 isn’t supported yet \(ControlClaw’s fixes are reviewed for 2026\.9\.7\)\./);
  assert.deepEqual(meet.fixes.map((f) => f.kind), ["update", "support"]);
  assert.deepEqual(patchesStep(report([{ id: "meetings_runtime", status: "mismatch" }]), false).fixes.map((f) => f.kind), ["support"]);

  // The realtime phone runtime only matters when the agent has a phone number.
  assert.equal(patchesStep(report([{ id: "phone_plugin", status: "not_installed" }, { id: "phone_runtime", status: "mismatch" }]), false).status, "ok");
  assert.equal(patchesStep(report([{ id: "phone_plugin", status: "ok" }, { id: "phone_runtime", status: "mismatch" }]), false).status, "warn");
  assert.equal(patchesStep(report([{ id: "wake", status: "missing" }, { id: "browser_stealth", status: "mismatch" }]), false).status, "warn");
  assert.match(patchesStep(report([{ id: "phone_plugin", status: "unpatched", expected: "2026.9.7", actual: "2026.9.7" }]), false).detail!, /^Phone calls can’t connect/);
  // A newer OpenClaw patch the role does not know yet: a warning, the agent keeps working.
  const waiting = patchesStep(report([{ id: "openclaw_patch", status: "mismatch", actual: "2026.9.36" }], "2026.9.35"), false);
  assert.equal(waiting.status, "warn");
  assert.equal(waiting.detail, "A newer OpenClaw patch (2026.9.36) is waiting for review. The agent stays on OpenClaw 2026.9.35 until a ControlClaw release supports it.");
  assert.equal(patchesStep(report([{ id: "openclaw_patch", status: "ok" }]), false).status, "ok");
});

test("reach from before the agent's last status change is not held against it", () => {
  const old = { ok: false, at: now.toISOString(), lastOkAt: ago(5 * 60 * 60_000).toISOString(), error: "timeout" as const };
  // Turned on a minute ago: the firewall's reads are from before it was off.
  assert.equal(agentLine({ status: "starting", errorMessage: null, updatedAt: ago(60_000) }, { kind: "skipped" }, old, true, now).tone, "neutral");
  assert.equal(agentLine({ status: "starting", errorMessage: null, updatedAt: ago(10 * 60_000) }, { kind: "skipped" }, old, true, now).tone, "err");
  assert.equal(agentLine({ status: "resizing", errorMessage: null }, { kind: "skipped" }, old, true, now).tone, "neutral");
  const agents = [{ id: "a", name: "Ada", status: "running", updatedAt: ago(30_000) }];
  assert.deepEqual(dashboardNotices(fw(), agents, { a: old }, now), []);
  assert.deepEqual(dashboardNotices(fw(), [{ ...agents[0]!, updatedAt: ago(20 * 60_000) }], { a: old }, now).length, 1);
  assert.deepEqual(dashboardNotices(fw(), [{ ...agents[0]!, status: "resizing", updatedAt: ago(20 * 60_000) }], { a: old }, now), []);
});

test("the system title uses the same rounding as its tone", () => {
  assert.equal(systemLine(summary({ disk: { usedPct: 84.6, freeBytes: 1e9 } }), 0).title, "The disk is nearly full");
});

test("reach: a stale report says nothing; after a firewall restart the window starts at the first failure", () => {
  const running = { status: "running", errorMessage: null, updatedAt: ago(5 * 60 * 60_000) };
  const down = { kind: "down" as const, reason: "timeout" as const };
  // The firewall's last beat said "reachable", then the firewall itself went down.
  const stale = { ok: true, at: ago(10 * 60_000).toISOString(), lastOkAt: ago(10 * 60_000).toISOString(), error: null };
  const line = agentLine(running, down, stale, false, now);
  assert.equal(line.tone, "err");
  assert.equal(line.title, "The agent is unreachable");
  // Freshly restarted firewall: no success remembered, one failure a minute ago.
  const restarted = { ok: false, at: now.toISOString(), lastOkAt: null, downSince: ago(60_000).toISOString(), error: "timeout" as const };
  assert.deepEqual(dashboardNotices(fw(), [{ id: "a", name: "Ada", status: "running", updatedAt: running.updatedAt }], { a: restarted }, now), []);
  const longDown = { ...restarted, downSince: ago(5 * 60_000).toISOString() };
  assert.equal(dashboardNotices(fw(), [{ id: "a", name: "Ada", status: "running", updatedAt: running.updatedAt }], { a: longDown }, now).length, 1);
  // Nothing known at all after a restart: no claim either way.
  assert.equal(dashboardNotices(fw(), [{ id: "a", name: "Ada", status: "running", updatedAt: running.updatedAt }], { a: { ...restarted, downSince: null } }, now).length, 0);
});

test("model: a slow-starting runtime that runs out of time is a warning, not a failure", () => {
  // Prod 2026-10-08: Codex (ChatGPT sign-in) timed out on Check while the agent answered on Telegram.
  const slow = modelStep({ ok: false, provider: "openai", reason: "timeout", slowStart: true });
  assert.equal(slow.status, "warn");
  assert.match(slow.detail!, /slow to answer the test/);
  // Without that, a timeout is still a failure.
  assert.equal(modelStep({ ok: false, provider: "openai", reason: "timeout" }).status, "fail");
  // Real evidence still fails on a slow-starting runtime.
  assert.equal(modelStep({ ok: false, provider: "openai", reason: "auth", slowStart: true }).status, "fail");
  assert.equal(modelStep({ ok: false, provider: "openai", reason: "billing", slowStart: true }).status, "fail");
  assert.equal(modelStep({ ok: true, ms: 41_000, provider: "openai", slowStart: true }).status, "ok");
});

test("doctor: offered only where the agent's software has it", () => {
  assert.equal(agentHasDoctor({ features: ["open_v1", "doctor_v1"] }), true);
  assert.equal(agentHasDoctor({ features: ["open_v1"] }), false);
  assert.equal(agentHasDoctor(null), false);
  // The firewall's key report stands in for a vm-agent that is down: Doctor reaches the agent over SSH.
  assert.equal(agentHasDoctor(null, { vmId: "a1", reach: { doctorKeys: ["a1"] } }), true);
  assert.equal(agentHasDoctor({ features: ["open_v1"] }, { vmId: "a1", reach: { doctorKeys: ["a2"] } }), false);
  assert.equal(agentHasDoctor({ features: ["open_v1"] }, { vmId: "a1", reach: null }), false);
  const kinds = (f: { kind: string }[]) => f.map((x) => x.kind);
  // With Doctor: unchanged.
  assert.deepEqual(kinds(doctorFixes([{ kind: "update" }, { kind: "doctor" }], true)), ["update", "doctor"]);
  // Without: logs and Update stand in, once each, in place.
  assert.deepEqual(kinds(doctorFixes([{ kind: "update" }, { kind: "doctor" }], false)), ["update", "logs"]);
  assert.deepEqual(kinds(doctorFixes([{ kind: "doctor" }, { kind: "support" }], false)), ["logs", "update", "support"]);
  assert.deepEqual(kinds(doctorFixes([{ kind: "logs" }, { kind: "doctor" }, { kind: "update" }], false)), ["logs", "update"]);
  // The failed-update line words itself without Doctor.
  const failed = { updating: false, phase: null, lastChange: "failed", available: "current" as const };
  assert.match(updateLine(failed).detail!, /Doctor/);
  const noDoctor = updateLine(failed, false);
  assert.doesNotMatch(noDoctor.detail!, /Doctor/);
  assert.deepEqual(kinds(noDoctor.fixes), ["update", "logs"]);
});

test("doctor: a management service that is down offers support only when the agent has no Doctor", () => {
  const vm = { status: "running", errorMessage: null };
  const line = agentLine(vm, { kind: "down", reason: "service_down" }, null, true, now, false);
  assert.doesNotMatch(line.detail!, /Doctor/);
  assert.deepEqual(line.fixes.map((f) => f.kind), ["support"]);
  assert.deepEqual(agentLine(vm, { kind: "down", reason: "service_down" }, null, true, now).fixes.map((f) => f.kind), ["doctor", "support"]);
});

test("openclaw: unknown is neutral and says so, never stopped", () => {
  const line = openclawLine("unknown");
  assert.equal(line.tone, "neutral");
  assert.doesNotMatch(line.title, /stopped/i);
  assert.match(line.title, /unknown/);
});

const answered = (s: unknown) => resourcesView({ kind: "ok", summary: s as BoxSummary, rttMs: 40, at: now.getTime() }, now);

test("meters: the agent's numbers, and nothing when it was not asked or did not answer", () => {
  assert.deepEqual(resourcesView({ kind: "skipped" }, now), { state: "off" });
  assert.deepEqual(resourcesView({ kind: "down", reason: "timeout" }, now), { state: "unreachable" });
  assert.deepEqual(resourcesView({ kind: "old" }, now), { state: "old" });
  assert.deepEqual(
    answered(summary({ cpu: { usedPct: 37.46, windowMs: 10_004 }, disk: { usedPct: 41.2, freeBytes: 47.3e9, totalBytes: 80.4e9 }, memory: { usedPct: 38.6, totalBytes: 8.2e9 } })),
    {
      state: "ok",
      cpu: { usedPct: 37.5, cores: 2, wait: null },
      memory: { usedPct: 38.6, totalBytes: 8.2e9 },
      disk: { usedPct: 41.2, freeBytes: 47.3e9, totalBytes: 80.4e9, volume: null },
      checkedAt: now.toISOString(),
    },
  );
});

test("meters: an agent from before CPU use, and one that has not measured yet", () => {
  const before = answered(summary());
  assert.equal(before.state, "ok");
  if (before.state !== "ok") return;
  assert.deepEqual(before.cpu, { usedPct: null, cores: 2, wait: "update" });
  // No disk size from that agent either: the free space still shows.
  assert.deepEqual(before.disk, { usedPct: 40, freeBytes: 10e9, totalBytes: null, volume: null });
  const cold = answered(summary({ cpu: null }));
  assert.deepEqual(cold.state === "ok" && cold.cpu, { usedPct: null, cores: 2, wait: "measuring" });
  const noDisk = answered(summary({ disk: null }));
  assert.equal(noDisk.state === "ok" && noDisk.disk, null);
});

test("meters: numbers the agent could not have measured are dropped", () => {
  for (const bad of [150, -1, Number.NaN, Number.POSITIVE_INFINITY, "50", null, { valueOf: () => 5 }, "<img src=x onerror=alert(1)>"]) {
    const v = answered({ ...summary(), cpu: { usedPct: bad, windowMs: 10_000 }, memory: { usedPct: bad, totalBytes: 4e9 }, disk: { usedPct: bad, freeBytes: 1e9, totalBytes: 2e9 } });
    assert.equal(v.state, "ok");
    if (v.state !== "ok") return;
    assert.equal(v.cpu.usedPct, null, String(bad));
    assert.equal(v.cpu.wait, null, String(bad));
    assert.equal(v.memory, null, String(bad));
    assert.equal(v.disk, null, String(bad));
  }
  for (const bad of [-1, 9e20, Number.NaN, "8000000000", null]) {
    const v = answered({ ...summary(), memory: { usedPct: 50, totalBytes: bad }, disk: { usedPct: 50, freeBytes: bad, totalBytes: 80e9 } });
    assert.deepEqual(v.state === "ok" && v.memory, { usedPct: 50, totalBytes: null }, String(bad));
    assert.deepEqual(v.state === "ok" && v.disk, { usedPct: 50, freeBytes: null, totalBytes: null, volume: null }, String(bad));
  }
  // More free space than disk: neither size is shown.
  const more = answered({ ...summary(), disk: { usedPct: 50, freeBytes: 90e9, totalBytes: 80e9 } });
  assert.deepEqual(more.state === "ok" && more.disk, { usedPct: 50, freeBytes: null, totalBytes: null, volume: null });
  for (const cpus of [0, -2, 2.5, 5000, "2", null]) {
    const v = answered({ ...summary(), cpus });
    assert.equal(v.state === "ok" && v.cpu.cores, null, String(cpus));
  }
  // Fields that are not objects at all, and extra ones, change nothing else.
  const odd = answered({ ...summary(), cpu: "busy", memory: 7, disk: [1, 2], note: "<script>" });
  assert.deepEqual(odd, { state: "ok", cpu: { usedPct: null, cores: 2, wait: null }, memory: null, disk: null, checkedAt: now.toISOString() });

});

test("meters: colours follow the Doctor thresholds, and CPU has none", () => {
  assert.equal(meterTone("disk", 84.4), "ok");
  // 84.5 shows as 85%, and the Doctor tab warns there too.
  assert.equal(meterTone("disk", 84.5), "warn");
  assert.equal(meterTone("disk", 85), "warn");
  assert.equal(meterTone("disk", 94.4), "warn");
  assert.equal(meterTone("disk", 94.5), "err");
  assert.equal(meterTone("disk", 95), "err");
  assert.equal(meterTone("memory", 89.4), "ok");
  assert.equal(meterTone("memory", 89.5), "warn");
  assert.equal(meterTone("memory", 90), "warn");
  assert.equal(meterTone("memory", 100), "warn");
  assert.equal(meterTone("cpu", 100), "ok");
});

test("meters: sizes in plain words", () => {
  assert.equal(formatBytes(8.2e9), "8.2 GB");
  assert.equal(formatBytes(8.0e9), "8 GB");
  assert.equal(formatBytes(80.4e9), "80 GB");
  assert.equal(formatBytes(9.96e9), "10 GB");
  assert.equal(formatBytes(640e6), "640 MB");
  assert.equal(formatBytes(0), "0 MB");
  assert.equal(memoryDetail({ usedPct: 38.6, totalBytes: 8e9 }), "3.1 of 8 GB");
  assert.equal(memoryDetail({ usedPct: 10, totalBytes: 4e9 }), "400 MB of 4 GB");
  assert.equal(memoryDetail({ usedPct: 50, totalBytes: null }), null);
  assert.equal(diskDetail({ freeBytes: 12e9, totalBytes: 80e9 }), "12 GB free of 80 GB");
  assert.equal(diskDetail({ freeBytes: 12e9, totalBytes: null }), "12 GB free");
  assert.equal(diskDetail({ freeBytes: null, totalBytes: null }), null);
});

test("disk: the warning names the volume that is full and says what helps", () => {
  // The encrypted container, on an 80 GB server: a larger server is not the answer.
  const data = systemLine(summary({ disk: { usedPct: 92.6, freeBytes: 1.5e9, totalBytes: 20.9e9, volume: "data" } }), 0);
  assert.equal(data.tone, "warn");
  assert.equal(data.title, "The agent’s own storage is nearly full");
  assert.match(data.detail!, /^The agent’s own storage \(21 GB\) is 93% full, memory 50% used, clock in sync\./);
  assert.match(data.detail!, /Add storage, or delete files the agent no longer needs \(Files tab\)\. A larger server doesn’t add to it\./);
  // The agent's own storage can be made larger from the console; the server's disk cannot.
  assert.deepEqual(data.fixes, [{ kind: "doctor" }, { kind: "add-storage" }, { kind: "support" }]);

  const system = systemLine(summary({ disk: { usedPct: 96, freeBytes: 3e9, totalBytes: 80.3e9, volume: "system" } }), 0);
  assert.equal(system.tone, "err");
  assert.equal(system.title, "The server’s disk is nearly full");
  assert.match(system.detail!, /^The server’s disk \(80 GB\) is 96% full/);
  assert.match(system.detail!, /Resizing the agent adds memory and CPU, not disk space\./);
  assert.deepEqual(system.fixes, [{ kind: "doctor" }, { kind: "support" }]);

  // Not full: the volume is named, with no advice and no fix.
  const fine = systemLine(summary({ disk: { usedPct: 16.4, freeBytes: 64e9, totalBytes: 80.3e9, volume: "system" } }), 0);
  assert.equal(fine.detail, "The server’s disk (80 GB) is 16% full, memory 50% used, clock in sync.");
  assert.deepEqual(fine.fixes, []);
  // Memory is the problem, not the disk: no disk advice.
  const mem = systemLine(summary({ disk: { usedPct: 16.4, freeBytes: 64e9, totalBytes: 80.3e9, volume: "data" }, memory: { usedPct: 95, totalBytes: 4e9 } }), 0);
  assert.equal(mem.title, "Memory is nearly full");
  assert.doesNotMatch(mem.detail!, /Add storage/);

  // An agent from before the code, or a code the console does not know: the old wording.
  for (const volume of [undefined, "swap", 7, "<b>data</b>"]) {
    const old = systemLine(summary({ disk: { usedPct: 96.2, freeBytes: 1e8, volume } as BoxSummary["disk"] }), 0);
    assert.equal(old.title, "The disk is nearly full", String(volume));
    assert.equal(old.detail, "Disk 96% full, memory 50% used, clock in sync.", String(volume));
    assert.deepEqual(old.fixes, [{ kind: "doctor" }]);
  }
  // A size that is not a size is left out of the sentence.
  const odd = systemLine(summary({ disk: { usedPct: 90, freeBytes: 1e9, totalBytes: Number.NaN, volume: "data" } }), 0);
  assert.match(odd.detail!, /^The agent’s own storage is 90% full/);
});

test("meters: the disk says which volume it is, and only a code the console knows", () => {
  const data = answered(summary({ disk: { usedPct: 92.6, freeBytes: 1.5e9, totalBytes: 20.9e9, volume: "data" } }));
  assert.deepEqual(data.state === "ok" && data.disk, { usedPct: 92.6, freeBytes: 1.5e9, totalBytes: 20.9e9, volume: "data" });
  const system = answered(summary({ disk: { usedPct: 16.4, freeBytes: 64e9, totalBytes: 80.3e9, volume: "system" } }));
  assert.equal(system.state === "ok" && system.disk?.volume, "system");
  for (const volume of ["swap", "", 1, null, { toString: () => "data" }, "<script>"]) {
    const v = answered({ ...summary(), disk: { usedPct: 50, freeBytes: 1e9, totalBytes: 2e9, volume } });
    assert.equal(v.state === "ok" && v.disk?.volume, null, String(volume));
  }
  assert.equal(diskDetail({ freeBytes: 1.5e9, totalBytes: 20.9e9, volume: "data" }), "Agent’s own storage: 1.5 GB free of 21 GB");
  assert.equal(diskDetail({ freeBytes: 64e9, totalBytes: 80.3e9, volume: "system" }), "Server’s disk: 64 GB free of 80 GB");
  assert.equal(diskDetail({ freeBytes: null, totalBytes: null, volume: "data" }), "Agent’s own storage");
  assert.equal(diskDetail({ freeBytes: 12e9, totalBytes: null, volume: null }), "12 GB free");
});

test("meters: CPU not measured yet, and CPU the agent cannot read", () => {
  const cold = answered(summary({ cpu: null }));
  assert.deepEqual(cold.state === "ok" && cold.cpu, { usedPct: null, cores: 2, wait: "measuring" });
  const none = answered(summary({ cpu: { unavailable: true } }));
  assert.deepEqual(none.state === "ok" && none.cpu, { usedPct: null, cores: 2, wait: "unavailable" });
  // Only the literal true counts, and a number sent next to it is not shown.
  const both = answered({ ...summary(), cpu: { unavailable: true, usedPct: 40, windowMs: 10_000 } });
  assert.deepEqual(both.state === "ok" && both.cpu, { usedPct: null, cores: 2, wait: "unavailable" });
  for (const unavailable of ["true", 1, false, null]) {
    const v = answered({ ...summary(), cpu: { unavailable, usedPct: 40, windowMs: 10_000 } });
    assert.deepEqual(v.state === "ok" && v.cpu, { usedPct: 40, cores: 2, wait: null }, String(unavailable));
  }
});

test("meters: reads slow down while they get no numbers, and one good read resets them", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(nextReadMs), [20_000, 20_000, 40_000, 60_000, 120_000, 120_000, 120_000]);
  assert.equal(nextReadMs(-1), 20_000);
  assert.equal(nextReadMs(Number.NaN), 20_000);
});

test("a firewall rolled back past bound tokens, and an agent whose address changed, are said in words", () => {
  // Nothing in the way: no line.
  assert.equal(firewallCallsLine({ agentBound: true, firewallBinds: true, moved: null }), null);
  assert.equal(firewallCallsLine({ agentBound: false, firewallBinds: false, moved: null }), null);
  // A firewall that is not reporting says nothing about what it can do.
  assert.equal(firewallCallsLine({ agentBound: true, firewallBinds: null, moved: null }), null);
  const old = firewallCallsLine({ agentBound: true, firewallBinds: false, moved: null });
  assert.deepEqual([old?.tone, old?.title, old?.fixes], ["err", "The firewall is too old for this agent", [{ kind: "firewall-page" }]]);
  const moved = firewallCallsLine({ agentBound: true, firewallBinds: true, moved: { pinned: "atlas.acme.ccl.bot", now: "other.acme.ccl.bot" } });
  assert.equal(moved?.tone, "warn");
  assert.match(moved?.detail ?? "", /first knew this agent at atlas\.acme\.ccl\.bot\. ControlClaw now gives other\.acme\.ccl\.bot/);
  // The firewall that cannot call the agent at all comes first.
  assert.equal(firewallCallsLine({ agentBound: true, firewallBinds: false, moved: { pinned: "a.b.c", now: "d.e.f" } })?.tone, "err");
});
