import assert from "node:assert/strict";
import { test } from "node:test";
import { captureAgentRow, type CaptureView } from "./template-capture.schema";

const view = (over: Partial<CaptureView> = {}): CaptureView => ({ can: true, blocked: null, state: "none", at: null, problems: [], ...over });

test("the picker's row for an agent: what it says, and whether the agent can be picked", () => {
  // Ready to be read: nothing to say.
  assert.deepEqual(captureAgentRow(view()), { note: null, pick: true });
  // Off, or too old: said, and not picked.
  assert.deepEqual(captureAgentRow(view({ can: false, blocked: "not-running" })), { note: "Not running: start it to read its setup", pick: false });
  assert.deepEqual(captureAgentRow(view({ can: false, blocked: "old-software" })), { note: "Its software is too old: update the agent first", pick: false });
  // A draft that waits, or a read that is under way: said, and opened by picking it. Also for an agent that has gone off since.
  assert.deepEqual(captureAgentRow(view({ state: "ready" })), { note: "A draft of this agent is waiting", pick: true });
  assert.deepEqual(captureAgentRow(view({ state: "ready", can: false, blocked: "not-running" })), { note: "A draft of this agent is waiting", pick: true });
  assert.deepEqual(captureAgentRow(view({ state: "asked", can: false })), { note: "Reading its setup now", pick: true });
  // The last try gave nothing: said, and it can be tried again; not when the agent is off.
  assert.deepEqual(captureAgentRow(view({ state: "failed" })), { note: "The last attempt produced no draft", pick: true });
  assert.deepEqual(captureAgentRow(view({ state: "failed", can: false, blocked: "not-running" })).pick, false);
});
