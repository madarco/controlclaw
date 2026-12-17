import test from "node:test";
import assert from "node:assert/strict";
import { ABANDONED_AFTER_MS, HEARTBEAT_EVERY_MS, SESSION_MAX_MS, busyShare, classifyRun, periodicHeartbeats, coveredBySession, runInterval, sessionInterval } from "./sessions";

const at = (iso: string) => new Date(iso);

test("a Telegram DM runs in the main session and is a chat; with the browser it is browsing", () => {
  assert.equal(classifyRun("agent:main:main", []), "chat");
  assert.equal(classifyRun("agent:main:main", ["read", "write"]), "chat");
  assert.equal(classifyRun("agent:main:main", ["browser"]), "web");
  assert.equal(classifyRun("agent:main:main", ["web_search"]), "web");
  assert.equal(classifyRun("agent:main:main", ["read", "web_fetch"]), "web");
  assert.equal(classifyRun("agent:main:telegram:group:-100123", ["browser"]), "web");
  assert.equal(classifyRun(null, []), "chat");
});

test("meeting, call and email come from the key, before browsing", () => {
  assert.equal(classifyRun("agent:main:meeting-abc123", ["browser"]), "meeting");
  assert.equal(classifyRun("agent:main:meeting-4e716805-task-1", []), "meeting");
  assert.equal(classifyRun("agent:main:voice:call:50ccf01c-3380-4945-9301-e6fac018c4bb", []), "call");
  assert.equal(classifyRun("agentmail:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", ["browser"]), "email");
});

test("OpenClaw's scheduled sessions are Scheduled, its other internal ones are left out", () => {
  // The after-meeting run is a hook turn, which OpenClaw runs as a one-off cron job.
  for (const key of ["agent:main:cron:12a4a048-92bd-4dc5-96e9-9671a66c7828:run:e56df663-ce35-46cb-9055-986ebfa57bc8", "agent:main:cron:daily", "agent:main:heartbeat"])
    assert.equal(classifyRun(key, ["browser"]), "scheduled", key);
  for (const key of ["agent:main:subagent:x1", "agent:main:probe", "agent:main:acp:1", "agent:main:hook:gmail-1"]) assert.equal(classifyRun(key, ["browser"]), null, key);
});

test("a heartbeat in the main session is Scheduled by its trigger or its prompt, a direct message is not", () => {
  assert.equal(classifyRun("agent:main:main", [], "heartbeat"), "scheduled");
  assert.equal(classifyRun("agent:main:main", ["browser"], "heartbeat"), "scheduled");
  assert.equal(classifyRun("agent:main:main", [], "cron"), "scheduled");
  assert.equal(classifyRun("agent:main:main", [], null, "Read HEARTBEAT.md if it exists (workspace context)…"), "scheduled");
  assert.equal(classifyRun("agent:main:main", [], null, "Follow the heartbeat monitor scratch context when provided."), "scheduled");
  assert.equal(classifyRun("agent:main:main", [], "user"), "chat");
  assert.equal(classifyRun("agent:main:main", [], null), "chat");
  assert.equal(classifyRun("agent:main:main", [], null, "Find flights"), "chat");
});

test("an older agent's heartbeats are told by their clock: a chain of three untriggered main runs one interval apart", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 9, 23, 10, 0) + min * 60_000);
  const run = (min: number, over: Partial<{ sessionKey: string; trigger: string | null; title: string | null }> = {}) => ({ sessionKey: "agent:main:main", trigger: null, title: null, startedAt: at(min), ...over });
  // Heartbeats at 0, 30, 61, 90; a direct message at 32 (near a beat, but the beat at 30 is closer);
  // two runs 30 minutes apart and no third (200, 230); runs that are not candidates.
  const runs = [run(0), run(30), run(32), run(61), run(90), run(95, { trigger: "user" }), run(125, { trigger: "user" }), run(200), run(230), run(260, { sessionKey: "agent:main:telegram:group:-1" }), run(300, { title: "Hello" })];
  const got = periodicHeartbeats(runs);
  assert.deepEqual(runs.map((r) => got.has(r)), [true, true, false, true, true, false, false, false, false, false, false]);
  assert.equal(HEARTBEAT_EVERY_MS, 30 * 60_000);
  assert.equal(periodicHeartbeats([run(10), run(40)]).size, 0);
});

test("a finished run spans its start to its end", () => {
  const r = runInterval({ status: "succeeded", startedAt: at("2026-10-23T10:00:00Z"), occurredAt: at("2026-10-23T10:05:00Z") }, null, at("2026-10-23T12:00:00Z"));
  assert.deepEqual(r, { start: at("2026-10-23T10:00:00Z"), end: at("2026-10-23T10:05:00Z"), running: false });
});

test("a run still going reaches now; one with no sign of life for an hour ended at its last tool call", () => {
  const now = at("2026-10-23T12:00:00Z");
  const live = runInterval({ status: "started", startedAt: at("2026-10-23T11:30:00Z"), occurredAt: at("2026-10-23T11:30:00Z") }, at("2026-10-23T11:58:00Z"), now);
  assert.deepEqual(live, { start: at("2026-10-23T11:30:00Z"), end: now, running: true });
  const lost = runInterval({ status: "started", startedAt: at("2026-10-23T09:00:00Z"), occurredAt: at("2026-10-23T09:00:00Z") }, at("2026-10-23T09:20:00Z"), now);
  assert.deepEqual(lost, { start: at("2026-10-23T09:00:00Z"), end: at("2026-10-23T09:20:00Z"), running: false });
  // No tool call at all: it ended where it started, a sliver rather than a bar to now.
  const silent = runInterval({ status: "started", startedAt: at("2026-10-23T09:00:00Z"), occurredAt: at("2026-10-23T09:00:00Z") }, null, now);
  assert.equal(silent.end.getTime(), at("2026-10-23T09:00:00Z").getTime());
  // Just inside the cutoff it is still going.
  const quiet = new Date(now.getTime() - ABANDONED_AFTER_MS + 1000);
  assert.equal(runInterval({ status: "started", startedAt: quiet, occurredAt: quiet }, null, now).running, true);
});

test("a finished event older than its start (clock skew) does not make a negative bar", () => {
  const r = runInterval({ status: "failed", startedAt: at("2026-10-23T10:00:05Z"), occurredAt: at("2026-10-23T10:00:00Z") }, null, at("2026-10-23T12:00:00Z"));
  assert.equal(r.end.getTime(), r.start.getTime());
});

test("busy is the union of the runs, clipped to the window", () => {
  const from = at("2026-10-23T00:00:00Z");
  const to = at("2026-10-23T10:00:00Z");
  const iv = (a: string, b: string) => ({ start: at(`2026-10-23T${a}:00Z`), end: at(`2026-10-23T${b}:00Z`) });
  assert.equal(busyShare([], from, to), 0);
  assert.equal(busyShare([iv("01:00", "02:00")], from, to), 0.1);
  // Two overlapping runs count once; a third inside them adds nothing.
  assert.equal(busyShare([iv("01:00", "03:00"), iv("02:00", "04:00"), iv("02:30", "02:40")], from, to), 0.3);
  // Before the window: only the part inside it.
  assert.equal(busyShare([{ start: at("2026-10-22T23:00:00Z"), end: at("2026-10-23T01:00:00Z") }], from, to), 0.1);
  // Touching runs, in any order.
  assert.equal(busyShare([iv("05:00", "06:00"), iv("04:00", "05:00")], from, to), 0.2);
});

test("a meeting or call runs to its end, or to now while it goes, at most four hours", () => {
  const now = at("2026-10-23T12:00:00Z");
  assert.deepEqual(sessionInterval({ startedAt: at("2026-10-23T10:00:00Z"), endedAt: at("2026-10-23T10:45:00Z") }, now), { start: at("2026-10-23T10:00:00Z"), end: at("2026-10-23T10:45:00Z"), running: false });
  assert.deepEqual(sessionInterval({ startedAt: at("2026-10-23T11:40:00Z"), endedAt: null }, now), { start: at("2026-10-23T11:40:00Z"), end: now, running: true });
  const lost = sessionInterval({ startedAt: at("2026-10-23T06:00:00Z"), endedAt: null }, now);
  assert.equal(lost.end.getTime(), at("2026-10-23T06:00:00Z").getTime() + SESSION_MAX_MS);
  assert.equal(lost.running, false);
});

test("a call's run inside the call is not drawn twice; a chat during a meeting is", () => {
  const spans = [{ kind: "call" as const, start: at("2026-10-23T10:00:00Z"), end: at("2026-10-23T10:05:00Z") }];
  assert.equal(coveredBySession("call", at("2026-10-23T10:01:00Z"), spans), true);
  assert.equal(coveredBySession("call", at("2026-10-23T10:06:00Z"), spans), false);
  assert.equal(coveredBySession("chat", at("2026-10-23T10:01:00Z"), spans), false);
});
