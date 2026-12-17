import { test } from "node:test";
import assert from "node:assert/strict";
import { doctorActive, doctorHandoffQuestion, howMeta, investigationRunning, notesLine, surePercent } from "./finding-view";
import type { FindingSession, SessionItem } from "@/app/(mitm)/lib/log-review-session";

const session = (over: Partial<FindingSession>): FindingSession => ({
  status: "dismissed",
  turns: [],
  reusedFrom: null,
  askBlocked: null,
  questionsLeft: 10,
  doctor: null,
  doctorBlocked: null,
  doctorQuestion: true,
  ...over,
});

test("the sure bar is a clamped whole percentage", () => {
  assert.equal(surePercent(0.914), 91);
  assert.equal(surePercent(1.4), 100);
  assert.equal(surePercent(null), null);
});

test("How it got there counts tool calls and searches", () => {
  const items: SessionItem[] = [
    { type: "text", text: "x" },
    { type: "tool", id: "1", name: "lookup_host", label: "Looked up a host", input: "{}", output: null },
    { type: "tool", id: "2", name: "agent_setup", label: "Read the agent's setup", input: "{}", output: null },
    { type: "search", id: "3", query: "q", sources: [] },
  ];
  assert.equal(howMeta(items, false), "2 tool calls · 1 web search");
  assert.equal(howMeta(items, true), "3 steps so far");
  assert.equal(howMeta([], true), "Starting");
  assert.equal(howMeta([], false), "No tool calls");
});

test("running and Doctor states", () => {
  assert.equal(investigationRunning(session({ status: "running" })), true);
  assert.equal(investigationRunning(session({})), false);
  assert.equal(doctorActive(session({ doctor: { sessionId: "d", state: "running", vmId: "v", at: "2026-11-25T06:44:00Z" } })), true);
  assert.equal(doctorActive(session({ doctor: { sessionId: "d", state: "ended", vmId: "v", at: "2026-11-25T06:44:00Z" } })), false);
});

test("the handover question and the notes line", () => {
  assert.equal(doctorHandoffQuestion("mjhtest", ["play.google.com"]), "Which process on mjhtest sends the requests to play.google.com, and why?");
  assert.equal(notesLine({ chars: 4210, fingerprint: "a1b2c3d4" }), "4.2k characters, a1b2c3d4");
  assert.equal(notesLine(null), null);
});
