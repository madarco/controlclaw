import test from "node:test";
import assert from "node:assert/strict";
import { meetingDetail, meetingsPage, sessionPath, summarizeMeeting, type ArchivedMeeting } from "./archive.js";

const m = (n: number, o: Partial<ArchivedMeeting> = {}): ArchivedMeeting => ({
  id: `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`,
  startedAt: "2026-10-08T10:00:00.000Z",
  endedAt: "2026-10-08T11:01:30.000Z",
  state: "complete",
  transcript: [{ at: "2026-10-08T10:01:00.000Z", speaker: "Ada", text: "Hi" }],
  ...o,
});

test("a summary has duration, mode and whether notes are ready", () => {
  assert.deepEqual(
    { ...summarizeMeeting(m(1, { notes: "Summary" })) },
    { id: m(1).id, startedAt: m(1).startedAt, endedAt: m(1).endedAt, durationSeconds: 3690, mode: "transcript", meetingCode: null, state: "complete", notes: "ready", captions: 1, failed: false, requestsWaiting: 0 },
  );
  assert.equal(summarizeMeeting(m(2)).notes, "pending");
  assert.equal(summarizeMeeting(m(3, { state: "active", endedAt: undefined })).durationSeconds, null);
  assert.equal(summarizeMeeting(m(4, { error: "x" })).notes, "none");
  assert.equal(summarizeMeeting(m(5, { state: "failed", transcript: [] })).failed, true);
  const asked = (state: "waiting" | "approved" | "dismissed", id: string) => ({ id, from: "Ada", text: "Email the notes.", state });
  assert.equal(summarizeMeeting(m(6, { followUp: { state: "done", startedAt: m(6).startedAt, requests: [asked("waiting", "a"), asked("approved", "b"), asked("waiting", "c")] } })).requestsWaiting, 2);
});

test("pages clamp and keep the archive's order", () => {
  const all = Array.from({ length: 45 }, (_, i) => m(i + 1));
  assert.deepEqual([meetingsPage(all, 1).meetings.length, meetingsPage(all, 3).meetings.length], [20, 5]);
  assert.equal(meetingsPage(all, 9).page, 3);
  assert.equal(meetingsPage(all, NaN).page, 1);
  assert.equal(meetingsPage([], 2).page, 1);
  assert.equal(meetingsPage(all, 2).meetings[0].id, all[20].id);
});

test("the detail leaves out native session ids", () => {
  const d = meetingDetail({ ...m(1), sessionIds: ["native"] } as ArchivedMeeting);
  assert.equal("sessionIds" in d, false);
  assert.equal(d.mode, "transcript");
});
test("the detail carries what the agent did after the meeting", () => {
  const followUp = { state: "done" as const, startedAt: "2026-10-10T10:00:00.000Z", requests: [{ id: "r", from: "Ada", text: "Ada asked for tickets", state: "waiting" as const }] };
  assert.deepEqual(meetingDetail({ ...m(1), followUp } as ArchivedMeeting).followUp, followUp);
  assert.equal(meetingDetail(m(1) as ArchivedMeeting).followUp, undefined);
});

test("a session key becomes its path in the OpenClaw dashboard, as OpenClaw builds literal links", () => {
  assert.equal(sessionPath("agent:main:subagent:google-meet:meet_d81611be-3c2d-41d2-8aa3-f59bcbb0087f"), "/chat/main/subagent/google-meet/meet_d81611be-3c2d-41d2-8aa3-f59bcbb0087f");
  // One segment: ~key, so it is never taken for a short id.
  assert.equal(sessionPath("agent:main:meeting-565ba65b-task-1"), "/chat/main/~key/meeting-565ba65b-task-1");
  assert.equal(sessionPath("agent:main:main"), "/chat/main");
  assert.equal(sessionPath("agent:main:telegram:12345"), "/chat/main/telegram/12345");
  assert.equal(sessionPath("agent:main:a:..:~b:x y/z"), "/chat/main/a/~dotdot/~~b/x%20y%2Fz");
  for (const bad of ["main", "agent:main:", "agent:main:a::b", "agent::x", "javascript:alert(1)"]) assert.equal(sessionPath(bad), null, bad);
});

test("a Bidi meeting lists the OpenClaw session of each voice session; a transcript meeting none", () => {
  const base: ArchivedMeeting = { id: "m", startedAt: "2026-10-15T10:00:00.000Z", state: "complete", transcript: [], sessionIds: ["meet_d81611be-3c2d-41d2-8aa3-f59bcbb0087f", "not-a-session"] };
  assert.deepEqual(meetingDetail({ ...base, mode: "bidi" }).lookupSessions, [{ key: "agent:main:subagent:google-meet:meet_d81611be-3c2d-41d2-8aa3-f59bcbb0087f", path: "/chat/main/subagent/google-meet/meet_d81611be-3c2d-41d2-8aa3-f59bcbb0087f" }]);
  assert.equal(meetingDetail({ ...base, mode: "transcript" }).lookupSessions, undefined);
  assert.equal("sessionIds" in meetingDetail({ ...base, mode: "bidi" }), false, "the raw ids stay out of the page");
});
