import test from "node:test";
import assert from "node:assert/strict";
import { agentLiveStatus, doingLine, foldEgressRollup, lastActionText, pickLastAction, unreachableFrom, type AgentLastAction, type EgressHourRow } from "./agent-live";

const NOW = new Date("2026-10-23T14:30:00Z");
const row = (vmId: string | null, hour: string, status: string, count: number): EgressHourRow => ({ vmId, hour: new Date(hour), status, count });

test("the rollup folds into today, yesterday to the same time, and 24 hours", () => {
  const { org } = foldEgressRollup(
    [
      row("a1", "2026-10-23T00:00:00Z", "allowed", 3),
      row("a1", "2026-10-23T14:00:00Z", "blocked", 2),
      row("a2", "2026-10-23T09:00:00Z", "asked", 1),
      // Yesterday: 08:00 and the 14:00 hour count (it started before 14:30), 15:00 does not.
      row("a1", "2026-10-22T08:00:00Z", "allowed", 4),
      row("a2", "2026-10-22T14:00:00Z", "blocked", 1),
      row("a1", "2026-10-22T15:00:00Z", "allowed", 7),
      // The day before yesterday: in neither.
      row("a1", "2026-10-21T22:00:00Z", "allowed", 9),
    ],
    NOW,
  );
  assert.deepEqual(org.today, { allowed: 3, blocked: 2, asked: 1, total: 6 });
  assert.deepEqual(org.yesterday, { allowed: 4, blocked: 1, asked: 0, total: 5 });
  assert.equal(org.hourly.length, 24);
  assert.equal(org.hourly[0]!.hour, "2026-10-22T15:00:00.000Z");
  assert.equal(org.hourly[0]!.total, 7);
  assert.equal(org.hourly[23]!.blocked, 2);
});

test("each agent gets today's counts and a 24-hour line; rows with no agent count for the organization only", () => {
  const { org, byVm } = foldEgressRollup(
    [
      row("a1", "2026-10-23T13:00:00Z", "allowed", 5),
      row("a1", "2026-10-23T14:00:00Z", "blocked", 2),
      row("a1", "2026-10-22T16:00:00Z", "allowed", 1),
      row(null, "2026-10-23T14:00:00Z", "allowed", 4),
    ],
    NOW,
  );
  const a1 = byVm.get("a1")!;
  assert.equal(a1.requestsToday, 7);
  assert.equal(a1.blockedToday, 2);
  assert.equal(a1.requests.length, 24);
  assert.deepEqual([a1.requests[1], a1.requests[22], a1.requests[23]], [1, 5, 2]);
  assert.equal(a1.blocked[23], 2);
  assert.equal(byVm.size, 1);
  assert.equal(org.today.total, 11);
});

test("a tool call borrows the host of a request within a minute of it", () => {
  const tool: AgentLastAction = { source: "tool_action", status: "succeeded", what: "browser", host: null, at: "2026-10-23T14:00:00.000Z" };
  const near: AgentLastAction = { source: "egress", status: "allowed", what: "GET", host: "www.skyscanner.net", at: "2026-10-23T14:00:40.000Z" };
  const far: AgentLastAction = { ...near, at: "2026-10-23T14:05:00.000Z" };
  const old: AgentLastAction = { ...near, at: "2026-10-23T13:00:00.000Z" };
  assert.deepEqual(pickLastAction(tool, near), { ...tool, host: "www.skyscanner.net", at: near.at });
  assert.equal(lastActionText(pickLastAction(tool, near)!), "browser · www.skyscanner.net");
  assert.deepEqual(pickLastAction(tool, far), far);
  assert.deepEqual(pickLastAction(tool, old), tool);
  assert.equal(pickLastAction(null, null), null);
  assert.deepEqual(pickLastAction(null, far), far);
  assert.equal(lastActionText(tool), "browser");
});

test("the status words what the console knows, the kill switch first", () => {
  assert.deepEqual(agentLiveStatus({ status: "running" }), { label: "Running", tone: "ok", needsHelp: false });
  assert.equal(agentLiveStatus({ status: "off" }).label, "Stopped");
  // Why it is stopped (docs/features/stop-reasons.md).
  const now = new Date("2026-11-15T12:00:00Z");
  const by = { kind: "person" as const, at: "2026-11-14T09:00:00Z", by: { name: "Jordan Lee" } };
  const off = agentLiveStatus({ status: "off", stopReason: { ...by, layer: "server" }, now });
  assert.deepEqual([off.label, off.tone, off.needsHelp, off.stop?.action], ["Stopped by Jordan, 14 Nov", "neutral", false, "start"]);
  const lost = agentLiveStatus({ status: "off", stopReason: { kind: "unexpected", layer: "server", at: by.at, how: "inside" }, now });
  assert.deepEqual([lost.label, lost.tone, lost.needsHelp], ["Stopped unexpectedly", "err", true]);
  // A server-level reason on a running box is stale: started outside the console.
  assert.equal(agentLiveStatus({ status: "running", stopReason: { ...by, layer: "server" }, now }).label, "Running");
  assert.equal(agentLiveStatus({ status: "running", openClaw: "inactive", stopReason: { ...by, layer: "openclaw" }, now }).label, "Stopped by Jordan, 14 Nov");
  assert.equal(agentLiveStatus({ status: "running", openClaw: "inactive", now }).label, "OpenClaw stopped");
  const doctor = agentLiveStatus({ status: "running", openClaw: "inactive", stopReason: { kind: "doctor", layer: "openclaw", at: new Date(now.getTime() - 60_000).toISOString() }, now });
  assert.deepEqual([doctor.label, doctor.busy], ["Running OpenClaw doctor", true]);
  assert.equal(agentLiveStatus({ status: "running", killSwitch: "stopped" }).label, "Stopped by kill switch");
  assert.equal(agentLiveStatus({ status: "running", killSwitch: "failed" }).needsHelp, true);
  assert.equal(agentLiveStatus({ status: "error" }).label, "Needs help");
  assert.equal(agentLiveStatus({ status: "initializing", setupFailed: true }).needsHelp, true);
  assert.equal(agentLiveStatus({ status: "creating" }).label, "Setting up");
  assert.equal(agentLiveStatus({ status: "running", unreachable: true }).needsHelp, true);
  // Unreachable is about a running agent; a stopped one is just stopped.
  assert.equal(agentLiveStatus({ status: "off", unreachable: true }).label, "Stopped");
  assert.equal(agentLiveStatus({ status: "running", openClaw: "crashing" }).needsHelp, true);
  assert.equal(agentLiveStatus({ status: "running", openClaw: "inactive" }).label, "OpenClaw stopped");
  assert.equal(agentLiveStatus({ status: "running", openClaw: "unknown" }).label, "Running");
});

test("only a notice that names an agent marks it unreachable", () => {
  const set = unreachableFrom([
    { vmId: "a1", subject: null },
    { vmId: "a2", subject: "Support triage" },
    { vmId: null, subject: "x" },
  ]);
  assert.deepEqual([...set], ["a2"]);
});

test("busy or idle, once the page read what each agent is doing", () => {
  const since = "2026-10-23T14:00:00Z";
  assert.equal(agentLiveStatus({ status: "running" }).label, "Running");
  assert.equal(agentLiveStatus({ status: "running", doing: null }).label, "Idle");
  assert.equal(agentLiveStatus({ status: "running", doing: { kind: "working", title: "x", since } }).label, "Working");
  assert.equal(agentLiveStatus({ status: "running", doing: { kind: "meeting", title: null, since } }).label, "In a meeting");
  assert.equal(agentLiveStatus({ status: "running", doing: { kind: "call", title: null, since } }).label, "On a call");
  // Something wrong outranks being busy.
  assert.equal(agentLiveStatus({ status: "running", unreachable: true, doing: { kind: "working", title: "x", since } }).label, "Needs help");
  assert.equal(agentLiveStatus({ status: "stopped", doing: { kind: "working", title: "x", since } }).label, "Stopped");
  assert.equal(doingLine({ kind: "working", title: "Find flights", since }, NOW), "Find flights");
  assert.equal(doingLine({ kind: "working", title: null, since }, NOW), "Working on a request · 30 min so far");
  assert.equal(doingLine({ kind: "meeting", title: null, since: "2026-10-23T12:10:00Z" }, NOW), "2 h 20 min so far");
  assert.equal(doingLine({ kind: "call", title: null, since: NOW.toISOString() }, NOW), "just started");
});
