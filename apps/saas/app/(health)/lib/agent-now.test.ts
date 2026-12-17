import test from "node:test";
import assert from "node:assert/strict";
import { agoText, askedLine, doingNowFor, doingNowFromBox, isStuck, mergeLastActions, requestVerdict, stepLabel, STUCK_AFTER_MS, toolVerdict, type LastActionItem } from "./agent-now";
import { uptimeOf } from "./health-rules";
import { timelineFor } from "./agent-stats";
import { span, uptimeText } from "../components/AgentUptime";

const NOW = new Date("2026-10-23T14:30:00Z");

test("the box's answer moves onto the console's clock and keeps only what it should", () => {
  // The box's clock is 60 s ahead.
  const box = NOW.getTime() + 60_000;
  const v = doingNowFromBox(
    {
      ok: true,
      now: box,
      run: {
        startedAt: box - 120_000,
        channel: "telegram",
        sender: "Marco",
        request: "Find flights",
        steps: [{ name: "browser", status: "started", startedAt: box - 30_000, args: "secret" }, { status: "x" }],
        waitingApproval: true,
        reply: "not wanted",
      },
    },
    NOW,
  );
  assert.deepEqual(v, {
    state: "working",
    checkedAt: NOW.toISOString(),
    startedAt: new Date(NOW.getTime() - 120_000).toISOString(),
    channel: "telegram",
    sender: "Marco",
    request: "Find flights",
    steps: [{ name: "browser", status: "started", startedAt: new Date(NOW.getTime() - 30_000).toISOString() }],
    waitingApproval: true,
  });
  assert.deepEqual(doingNowFromBox({ ok: true, now: box, run: null }, NOW), { state: "idle", checkedAt: NOW.toISOString() });
  assert.deepEqual(doingNowFromBox({ error: "x" }, NOW), { state: "old" });
  // A start in the future (a clock that jumped) is clamped to now.
  const ahead = doingNowFromBox({ now: box, run: { startedAt: box + 999_999 } }, NOW);
  assert.equal(ahead.state === "working" && ahead.startedAt, NOW.toISOString());
});

test("stuck: a step going for 15 minutes, unless an approval is open", () => {
  const working = (startedAt: number, waitingApproval = false) => ({
    state: "working" as const,
    checkedAt: NOW.toISOString(),
    startedAt: NOW.toISOString(),
    channel: null,
    sender: null,
    request: null,
    steps: [{ name: "exec", status: "started", startedAt: new Date(startedAt).toISOString() }],
    waitingApproval,
  });
  assert.equal(isStuck(working(NOW.getTime() - STUCK_AFTER_MS), NOW), true);
  assert.equal(isStuck(working(NOW.getTime() - STUCK_AFTER_MS + 1000), NOW), false);
  assert.equal(isStuck(working(NOW.getTime() - STUCK_AFTER_MS, true), NOW), false);
  assert.equal(isStuck({ state: "idle", checkedAt: "" }, NOW), false);
});

test("wording: steps, who asked, how long ago, verdicts", () => {
  assert.equal(stepLabel({ name: "browser", status: "started" }), "Using the browser");
  assert.equal(stepLabel({ name: "browser", status: "succeeded" }), "Used the browser");
  assert.equal(stepLabel({ name: "gog", status: "succeeded" }), "Used gog");
  assert.equal(askedLine("Marco", "telegram"), "Asked by Marco · Telegram");
  assert.equal(askedLine(null, "telegram"), "Asked on Telegram");
  assert.equal(askedLine(null, "web chat"), "Asked in web chat");
  assert.equal(askedLine(null, "meeting"), "Asked in a meeting");
  assert.equal(askedLine(null, null), null);
  assert.equal(agoText(2000), "just now");
  assert.equal(agoText(40_000), "40s");
  assert.equal(agoText(125 * 60_000), "2 h 5 min");
  assert.equal(toolVerdict("succeeded"), "allow");
  assert.equal(toolVerdict("timed_out"), "error");
  assert.equal(toolVerdict("started"), null);
  assert.equal(requestVerdict("asked"), "ask");
});

test("last actions: approvals on top, at most three, then the newest, seven in all", () => {
  const item = (kind: LastActionItem["kind"], min: number): LastActionItem => ({ kind, at: new Date(NOW.getTime() - min * 60_000).toISOString(), what: `${kind}${min}`, host: null, verdict: null });
  const approvals = [1, 2, 3, 4].map((m) => item("approval", m));
  const actions = [9, 1, 5, 3, 7, 2].map((m) => item(m % 2 ? "tool" : "request", m));
  const got = mergeLastActions(approvals, actions);
  assert.equal(got.length, 7);
  assert.deepEqual(got.slice(0, 3).map((i) => i.kind), ["approval", "approval", "approval"]);
  assert.deepEqual(got.slice(3).map((i) => i.what), ["tool1", "request2", "tool3", "tool5"]);
  assert.deepEqual(mergeLastActions([], []), []);
});

test("uptime: on the console's clock, OpenClaw named only after a restart", () => {
  const box = NOW.getTime() + 30_000;
  const u = uptimeOf({ now: box, uptimeS: 2 * 86_400 + 4 * 3600, openclawSince: box - 3 * 3600_000 }, NOW);
  assert.equal(u.bootedAt, new Date(NOW.getTime() - (2 * 86_400 + 4 * 3600) * 1000).toISOString());
  assert.equal(u.openclawSince, new Date(NOW.getTime() - 3 * 3600_000).toISOString());
  assert.deepEqual(uptimeOf({ now: box }, NOW), { bootedAt: null, openclawSince: null, openclawStopped: false });
  assert.equal(uptimeOf({ now: box, openclaw: { state: "stopped" } }, NOW).openclawStopped, true);
  const view = (bootedAt: string | null, openclawSince: string | null, openclawStopped = true) => ({ state: "ok" as const, cpu: { usedPct: null, cores: null, wait: null }, memory: null, disk: null, uptime: { bootedAt, openclawSince, openclawStopped }, checkedAt: "" });
  assert.equal(uptimeText(view(u.bootedAt, u.openclawSince), NOW), "2 days 4 h · OpenClaw 3 h");
  assert.equal(uptimeText(view(u.bootedAt, new Date(Date.parse(u.bootedAt!) + 40_000).toISOString()), NOW), "2 days 4 h");
  assert.equal(uptimeText(view(u.bootedAt, null), NOW), "2 days 4 h · OpenClaw stopped");
  // No start time while the agent does not say stopped (systemctl was slow): the server's uptime only.
  assert.equal(uptimeText(view(u.bootedAt, null, false), NOW), "2 days 4 h");
  assert.equal(uptimeText(view(null, null), NOW), "–");
  assert.equal(uptimeText({ state: "off" }, NOW), "–");
  assert.equal(span(45_000), "45s");
  assert.equal(span(65 * 60_000), "1 h 5 min");
});

test("the request's text is for owners and admins; a member keeps the busy state without it", () => {
  const working = doingNowFromBox({ now: NOW.getTime(), run: { startedAt: NOW.getTime() - 60_000, channel: "telegram", sender: "Marco", request: "Find flights", steps: [] } }, NOW);
  assert.equal(doingNowFor(working, "owner"), working);
  assert.equal(doingNowFor(working, "admin"), working);
  assert.deepEqual(doingNowFor(working, "member"), { ...working, request: null });
  const idle = { state: "idle" as const, checkedAt: NOW.toISOString() };
  assert.deepEqual(doingNowFor(idle, "member"), idle);
});

test("run titles on the timeline are for owners and admins", () => {
  const t = { from: "a", to: "b", busy: 0.1, tasksDone: 1, bars: [{ kind: "chat" as const, start: "a", end: "b", running: false, status: "succeeded", title: "Find flights" }] };
  assert.equal(timelineFor(t, "admin"), t);
  assert.equal(timelineFor(t, "member").bars[0]!.title, null);
  assert.equal(timelineFor(t, "member").bars[0]!.kind, "chat");
});
