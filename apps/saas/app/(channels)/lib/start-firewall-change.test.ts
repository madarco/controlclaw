import assert from "node:assert/strict";
import { test } from "node:test";
import { createORPCClient } from "@orpc/client";
import type { FirewallChangeLike } from "../components/useFirewallChange";
import { START_CHANGE_ERROR, START_CHANGE_TIMEOUT_MS, startFirewallChange } from "./start-firewall-change";

const row: FirewallChangeLike = {
  id: "change-1", summary: "Set the main model", status: "awaiting_code", tofu: false,
  sentVia: "telegram", attemptsLeft: 5, expiresAt: null, error: null,
  createdAt: new Date().toISOString(), stuck: false,
};
const runUnknown = (value: unknown) => () => value as Promise<FirewallChangeLike>;

test("accepts a promised change id or row", async () => {
  assert.deepEqual(await startFirewallChange(async () => ({ changeId: row.id })), { changeId: row.id });
  assert.equal(await startFirewallChange(async () => row), row);
});

test("rejects synchronous values and malformed resolved results", async () => {
  const invalid = [undefined, null, false, "change-1", {}, { changeId: "" }, { changeId: " " }, { changeId: 1 }, { id: "" }, { id: "change-1" },
    { id: row.id, status: "queued", summary: row.summary }, { ...row, status: "not-a-status" }, { ...row, id: " " }, () => row];
  for (const value of [...invalid, row, { changeId: row.id }]) {
    await assert.rejects(startFirewallChange(runUnknown(value)), { message: START_CHANGE_ERROR });
  }
  for (const value of invalid) {
    await assert.rejects(startFirewallChange(runUnknown(Promise.resolve(value))), { message: START_CHANGE_ERROR });
  }
});

test("rejects the real bind collision without invoking its returned function", async () => {
  const calls: unknown[] = [];
  const client = createORPCClient<{ llm: () => Promise<FirewallChangeLike> }>({ call: async (...args) => { calls.push(args); return row; } });
  await assert.rejects(startFirewallChange(runUnknown(client.llm.bind({ vmId: "test-vm" }))), { message: START_CHANGE_ERROR });
  assert.deepEqual(calls, []);
});

test("propagates throws and rejections, including non-Error failures", async () => {
  for (const error of [new Error("Request refused"), null, undefined, "offline"]) {
    for (const run of [() => { throw error; }, () => Promise.reject(error)]) {
      let caught = false;
      try { await startFirewallChange(run); } catch (actual) { caught = true; assert.equal(actual, error); }
      assert.ok(caught);
    }
  }
});

test("a request that never answers times out and a later result cannot start tracking", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolve!: (value: FirewallChangeLike) => void;
  const result = startFirewallChange(() => new Promise<FirewallChangeLike>((r) => { resolve = r; }));
  const rejected = assert.rejects(result, /timed out/);
  t.mock.timers.tick(START_CHANGE_TIMEOUT_MS);
  await rejected;
  resolve(row);
  await assert.rejects(result, /timed out/);
});
