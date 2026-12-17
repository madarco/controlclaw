import assert from "node:assert/strict";
import { test } from "node:test";
import { agentsReachWithKeys } from "./agents-reach";

const now = new Date("2026-10-08T12:00:00Z");
const beat = [{ vm_id: "a1", ok: false, at: now.getTime(), last_ok_at: null, down_since: now.getTime(), error: "service_down" as const, ms: 5 }];

test("doctor keys ride on agents_reach and either half can arrive alone", () => {
  const both = agentsReachWithKeys(null, { agents_reach: beat, doctor_keys: ["a1"] }, now);
  assert.deepEqual(both.doctorKeys, ["a1"]);
  assert.equal(both.agents.a1?.error, "service_down");
  // A firewall older than `doctor_keys` keeps the last list it never sent.
  assert.deepEqual(agentsReachWithKeys(both, { agents_reach: beat }, now).doctorKeys, ["a1"]);
  // Keys before the first reach round: the last reach stays.
  const keysOnly = agentsReachWithKeys(both, { doctor_keys: [] }, new Date(now.getTime() + 60_000));
  assert.deepEqual(keysOnly.doctorKeys, []);
  assert.equal(keysOnly.at, both.at);
  assert.equal(keysOnly.agents.a1?.error, "service_down");
  assert.equal(agentsReachWithKeys(null, { agents_reach: beat }, now).doctorKeys, undefined);
});

test("agents whose address changed: kept with the reach, and gone when a reach round no longer lists any", () => {
  const moved = [{ vm_id: "a1", pinned: "atlas.acme.ccl.bot", now: "other.acme.ccl.bot" }];
  const first = agentsReachWithKeys(null, { agents_reach: beat, agents_moved: moved }, now);
  assert.deepEqual(first.moved, { a1: { pinned: "atlas.acme.ccl.bot", now: "other.acme.ccl.bot" } });
  // A beat with no reach round and no list says nothing about it.
  assert.deepEqual(agentsReachWithKeys(first, { doctor_keys: ["a1"] }, now).moved, first.moved);
  // A reach round with no list: nobody is at another address any more.
  assert.equal(agentsReachWithKeys(first, { agents_reach: beat }, now).moved, undefined);
});
