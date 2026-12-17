import test from "node:test";
import assert from "node:assert/strict";
import type { MeetingSummary } from "@controlclaw/meetings/archive";
import { actionItems, findLines, notesSections, percentages, speakerShares, weekStats, wakeHint } from "./meetings-view";

const NOW = Date.parse("2026-11-24T15:00:00Z");
const row = (daysAgo: number, o: Partial<MeetingSummary> = {}): MeetingSummary => ({
  id: String(daysAgo), startedAt: new Date(NOW - daysAgo * 86_400_000).toISOString(), endedAt: null, durationSeconds: 600,
  mode: "transcript", meetingCode: null, state: "complete", notes: "ready", captions: 3, failed: false, requestsWaiting: 1, ...o,
});

test("the week counts the last seven days only", () => {
  const s = weekStats([row(0), row(2, { notes: "none", requestsWaiting: 2 }), row(9)], 3, 20, NOW);
  assert.deepEqual(s, { meetings: 2, more: false, seconds: 1200, notes: 1, requests: 3 });
  assert.equal(weekStats([row(0, { requestsWaiting: undefined })], 1, 20, NOW).requests, null);
  assert.equal(weekStats([row(0), row(1)], 50, 2, NOW).more, true);
});

test("who talked: shares by characters, percentages add to 100", () => {
  const s = speakerShares([{ speaker: "A", text: "aaaa" }, { speaker: "B", text: "bb" }, { speaker: "A", text: "aa" }, { speaker: "C", text: "c" }]);
  assert.deepEqual(s.map((x) => x.name), ["A", "B", "C"]);
  assert.equal(percentages(s.map((x) => x.share)).reduce((a, b) => a + b, 0), 100);
  assert.deepEqual(percentages([1 / 3, 1 / 3, 1 / 3]), [34, 33, 33]);
  assert.deepEqual(speakerShares([]), []);
});

test("find matches the speaker or the words", () => {
  const lines = [{ speaker: "Ada", text: "Hello" }, { speaker: "Grace", text: "ada said hi" }, { speaker: "Bo", text: "x" }];
  assert.equal(findLines(lines, " ADA ").length, 2);
  assert.equal(findLines(lines, "").length, 3);
});

test("notes split at plain and Markdown headings", () => {
  const s = notesSections("Summary\nWe agreed.\n\n## Decisions\n- Ship it.\n**Action items:**\n- Ada: record the screenshots, Friday.");
  assert.deepEqual(s.map((x) => x.heading), ["Summary", "Decisions", "Action items"]);
  assert.equal(s[1].body, "- Ship it.");
  assert.deepEqual(notesSections("Just text."), [{ heading: null, body: "Just text." }]);
});

test("action items as people, or null when written otherwise", () => {
  assert.deepEqual(actionItems("- Ada: record the screenshots, Friday.\n- [ ] **Grace**: update the docs"), [
    { who: "Ada", what: "record the screenshots, Friday." },
    { who: "Grace", what: "update the docs" },
  ]);
  assert.equal(actionItems("- record the screenshots"), null);
  assert.equal(actionItems(""), null);
});

test("the wake hint names every word", () => {
  assert.match(wakeHint({ enabled: true, words: ["ControlClaw", "Claw"], local: true, unheard: [] }), /“ControlClaw” or “Claw”.*listens/);
  assert.match(wakeHint({ enabled: false, words: ["Iris"], local: null, unheard: [] }), /addresses it as “Iris”/);
});
