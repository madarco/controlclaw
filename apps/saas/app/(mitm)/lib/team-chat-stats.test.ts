import test from "node:test";
import assert from "node:assert/strict";
import { answeredPct, carryForward, formatReplyMs, teamChatHeadline, teamChatStatsRecordSchema } from "./team-chat-stats.schema";

test("reply time reads in seconds, then minutes", () => {
  assert.equal(formatReplyMs(null), "—");
  assert.equal(formatReplyMs(4_210), "4.2 s");
  assert.equal(formatReplyMs(42_000), "42 s");
  assert.equal(formatReplyMs(150_000), "2.5 min");
});

test("answered share: none without mentions, never over 100", () => {
  assert.equal(answeredPct(0, 0), null);
  assert.equal(answeredPct(3, 2), 67);
  assert.equal(answeredPct(2, 5), 100);
});

test("headline", () => {
  assert.equal(teamChatHeadline(3, 2), "3 people and 2 agents talking");
  assert.equal(teamChatHeadline(1, 1), "1 person and 1 agent talking");
  assert.equal(teamChatHeadline(null, 2), "2 agents in the chat");
});

test("the record schema strips what it does not name, and refuses a bad time", () => {
  const r = teamChatStatsRecordSchema.parse({
    source: "teamchat_stats",
    interval_start: "2026-10-23T10:00:00.000Z",
    channels: [{ id: "c", name: "general", people_msgs: 1, agent_msgs: 0, files: 0, mentions: 0, answered: 0, reply_ms_median: null, reply_n: 0, body: "secret" }],
    pairs: [],
    text: "secret",
  });
  assert.equal("text" in r, false);
  assert.equal("body" in r.channels[0]!, false);
  assert.equal(teamChatStatsRecordSchema.safeParse({ source: "teamchat_stats", interval_start: "soon", channels: [], pairs: [] }).success, false);
});

test("hours with nothing to measure carry the hour before", () => {
  assert.deepEqual(carryForward([null, null, 50, null, 100, null]), [50, 50, 50, 50, 100, 100]);
  assert.deepEqual(carryForward([null, null]), [0, 0]);
});
