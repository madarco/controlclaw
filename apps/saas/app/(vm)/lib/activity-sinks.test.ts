import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { ACTIVITY_SINKS, assertSinkSources, defineSink, splitBySink } from "./activity-sinks";

const metric = defineSink({
  source: "metric",
  schema: z.object({ source: z.literal("metric"), ts: z.number(), cpu: z.number() }),
  roles: ["openclaw"],
  write: async (records) => records.length,
});

test("records of a sink's source go to that sink, parsed; the rest stays raw for the activity path", () => {
  const egress = { flow_id: "f", ts: 1, host: "example.com", effect: "allow" };
  const run = { source: "agent_run", run_id: "r" };
  const sample = { source: "metric", ts: 1, cpu: 12, extra: "dropped" };
  const r = splitBySink([egress, sample, run], [metric]);
  assert.equal(r.batches.length, 1);
  assert.equal(r.batches[0]!.sink, metric);
  assert.deepEqual(r.batches[0]!.records, [{ source: "metric", ts: 1, cpu: 12 }]);
  assert.deepEqual(r.rest, [
    { raw: egress, index: 0 },
    { raw: run, index: 2 },
  ]);
  assert.equal(r.skipped, 0);
});

test("a sink record its schema refuses is skipped and named by field, without its value", () => {
  const r = splitBySink([{ source: "metric", ts: 1, cpu: "high" }, { source: "metric", ts: 2, cpu: 3 }], [metric]);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.firstIssue, { path: "records[0].cpu", code: "invalid_type" });
  assert.equal(r.batches[0]!.records.length, 1);
  assert.equal(r.rest.length, 0);
});

test("a source no sink claims takes the activity path, as does a record that is not an object", () => {
  const r = splitBySink([{ source: "metric" }, null, "x"], []);
  assert.equal(r.batches.length, 0);
  assert.equal(r.rest.length, 3);
});

test("a sink may not claim an activity source, so it can never take records past the role check", () => {
  const claim = (source: string) =>
    defineSink({ source, schema: z.object({ source: z.string() }), roles: ["openclaw", "mitm", "gbrain"], write: async (r) => r.length });
  for (const source of ["egress", "agent_run", "tool_action", "ssh_login", "brain_call", "content_rule"]) {
    assert.throws(() => splitBySink([{ source }], [claim(source)]), /claims an activity source/);
  }
  assert.throws(() => assertSinkSources([metric, metric]), /two activity sinks/);
  assert.doesNotThrow(() => assertSinkSources(ACTIVITY_SINKS));
});
