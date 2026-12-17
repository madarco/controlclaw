import test from "node:test";
import assert from "node:assert/strict";
import { egressRecordSchema, parseActivityRecord } from "./activity-ingest.schema";

const base = { flow_id: "f", ts: 1_700_000_000, host: "chatgpt.com", effect: "allow" };

test("long placeholders in swapped are cut, not refused", () => {
  // A ChatGPT sign-in's placeholder is JWT-shaped and ~150 characters long.
  const jwt = `eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.${"x".repeat(140)}.cc`;
  const r = egressRecordSchema.parse({ ...base, swapped: [jwt, "API_KEY"] });
  assert.equal(r.swapped?.[0].length, 64);
  assert.equal(r.swapped?.[1], "API_KEY");
  const many = egressRecordSchema.parse({ ...base, swapped: Array.from({ length: 30 }, (_, i) => `p${i}`) });
  assert.equal(many.swapped?.length, 20);
  assert.equal(egressRecordSchema.parse({ ...base, swapped: [{ not: "a string" }] }).swapped, null);
});

test("a long rule or error is cut to fit", () => {
  const r = egressRecordSchema.parse({ ...base, rule: "r".repeat(253), error: "e".repeat(500), method: "M".repeat(20) });
  assert.equal(r.rule?.length, 200);
  assert.equal(r.error?.length, 200);
  assert.equal(r.method?.length, 16);
});

test("a bad record names the field that failed, without its value", () => {
  const bad = parseActivityRecord({ ...base, effect: "nuke" }, 3);
  assert.deepEqual(bad, { ok: false, issue: { path: "records[3].effect", code: "invalid_value" } });
  assert.deepEqual(parseActivityRecord({ ...base, source: "made_up" }, 0), { ok: false, issue: { path: "records[0].source", code: "invalid_value" } });
  assert.deepEqual(parseActivityRecord("text", 1), { ok: false, issue: { path: "records[1]", code: "invalid_type" } });
  assert.equal(parseActivityRecord({ ...base, flow_id: "" }, 0).ok, false);
  const ok = parseActivityRecord({ source: "ssh_login", login_id: "l", ts: 1 }, 0);
  assert.equal(ok.ok, true);
});
