import { test } from "node:test";
import assert from "node:assert/strict";
import { agentsToRead, emptyAgentRead, mergeAgentRead, mergeDatabaseView, type ConnectionsAgentRead } from "./connections-live";
import type { ConnectionView, ConnectionsView, PendingPairingView } from "./channels.schema";

const A = { vmId: "vm-a", name: "a", displayName: null, status: "running" };
const B = { vmId: "vm-b", name: "b", displayName: null, status: "running" };
const OFF = { vmId: "vm-off", name: "off", displayName: null, status: "off" };

const conn = (id: string, vm: typeof A | null): ConnectionView => ({
  id,
  type: "telegram",
  label: null,
  secretHint: null,
  state: "active",
  mode: "plain",
  assignedVm: vm,
  boxStatus: null,
  lastError: null,
  updatedAt: "2026-09-27T00:00:00Z",
});

const pairing = (connectionId: string | null, senderId = "1"): PendingPairingView => ({
  type: "telegram",
  code: "C0DE",
  senderId,
  label: null,
  createdAt: null,
  connectionId,
});

function view(): ConnectionsView {
  return {
    canManage: true,
    firewall: { state: "active", reachable: true },
    connections: [conn("c-a", A), conn("c-b", B), conn("c-off", OFF), conn("c-spare", null)],
    agents: [
      { ...A, connections: [{ id: "c-a", type: "telegram", label: null }] },
      { ...B, connections: [{ id: "c-b", type: "telegram", label: null }] },
      { ...OFF, connections: [{ id: "c-off", type: "telegram", label: null }] },
      { vmId: "vm-idle", name: "idle", displayName: null, status: "running", connections: [] },
    ],
    pairings: [],
    pairingsError: null,
    whatsappLogins: {},
    boxReads: {
      "vm-a": { boxRead: "deferred", pairingsError: null },
      "vm-b": { boxRead: "deferred", pairingsError: null },
      "vm-off": { boxRead: "unreachable", pairingsError: null },
    },
    pending: null,
    recent: [],
  };
}

const okRead = (vmId: string, connectionId: string, extra: Partial<ConnectionsAgentRead["live"]> = {}): ConnectionsAgentRead => ({
  vmId,
  live: { boxRead: "ok", status: {}, pairings: [pairing(connectionId)], pairingsError: null, whatsappLogin: null, ...extra },
  boxStatuses: { [connectionId]: { configured: true, running: true, connected: true, lastError: null, at: "2026-09-27T00:00:01Z" } },
});

test("only running agents that carry a connection are read, plus a WhatsApp target", () => {
  assert.deepEqual(agentsToRead(view()), ["vm-a", "vm-b"]);
  assert.deepEqual(agentsToRead(view(), "vm-idle"), ["vm-a", "vm-b", "vm-idle"]);
  assert.deepEqual(agentsToRead(view(), "vm-off"), ["vm-a", "vm-b"]);
});

test("one agent's answer settles its own cards and leaves the others waiting", () => {
  const v = mergeAgentRead(view(), okRead("vm-a", "c-a"));
  assert.equal(v.boxReads["vm-a"].boxRead, "ok");
  assert.equal(v.boxReads["vm-b"].boxRead, "deferred");
  assert.deepEqual(v.pairings.map((p) => p.connectionId), ["c-a"]);
  assert.equal(v.connections.find((c) => c.id === "c-a")!.boxStatus?.connected, true);
  assert.equal(v.connections.find((c) => c.id === "c-b")!.boxStatus, null);
});

test("a box that did not answer drops its own pairings, not another agent's", () => {
  let v = mergeAgentRead(view(), okRead("vm-a", "c-a"));
  v = mergeAgentRead(v, okRead("vm-b", "c-b"));
  v = mergeAgentRead(v, emptyAgentRead("vm-b", "unreachable"));
  assert.equal(v.boxReads["vm-b"].boxRead, "unreachable");
  assert.deepEqual(v.pairings.map((p) => p.connectionId), ["c-a"]);
  // The card keeps the last status the box gave rather than going blank.
  assert.equal(v.connections.find((c) => c.id === "c-b")!.boxStatus?.connected, true);
});

test("reading the same box again replaces its pairings instead of piling them up", () => {
  let v = mergeAgentRead(view(), okRead("vm-a", "c-a", { pairings: [pairing("c-a"), pairing(null, "orphan")] }));
  v = mergeAgentRead(v, okRead("vm-a", "c-a"));
  assert.equal(v.pairings.length, 1);
});

test("an answer that lands after its connection moved off the agent does not bring it back", () => {
  // c-a was on vm-a when the read went out; by the time it lands the page shows it moved to vm-b.
  const moved = view();
  moved.connections[0] = conn("c-a", B);
  moved.agents[0] = { ...moved.agents[0], connections: [] };
  moved.agents[1] = { ...moved.agents[1], connections: [...moved.agents[1].connections, { id: "c-a", type: "telegram", label: null }] };
  const v = mergeAgentRead(moved, okRead("vm-a", "c-a", { pairingsError: { busy: false, message: "failed" } }));
  assert.deepEqual(v.pairings, []);
  assert.equal(v.connections[0].boxStatus, null);
  assert.equal(v.pairingsError, null);
  assert.equal(v.boxReads["vm-a"]?.boxRead, "deferred");
});

test("a failed pairing listing outranks a busy one, whichever box said it", () => {
  let v = mergeAgentRead(view(), okRead("vm-a", "c-a", { pairingsError: { busy: true, message: "busy" } }));
  v = mergeAgentRead(v, okRead("vm-b", "c-b", { pairingsError: { busy: false, message: "failed" } }));
  assert.equal(v.pairingsError?.message, "failed");
  v = mergeAgentRead(v, okRead("vm-b", "c-b"));
  assert.equal(v.pairingsError?.message, "busy");
});

test("a database poll keeps what the boxes said, and drops it for an agent that stopped", () => {
  let v = mergeAgentRead(view(), okRead("vm-a", "c-a", { whatsappLogin: { state: "qr", qrDataUrl: "data:", message: null } }));
  v = mergeAgentRead(v, okRead("vm-b", "c-b"));
  const kept = mergeDatabaseView(v, view());
  assert.equal(kept.boxReads["vm-a"].boxRead, "ok");
  assert.equal(kept.pairings.length, 2);
  assert.equal(kept.whatsappLogins["vm-a"]?.state, "qr");

  const stopped = view();
  stopped.agents[0] = { ...stopped.agents[0], status: "off" };
  stopped.connections[0] = conn("c-a", { ...A, status: "off" });
  stopped.boxReads["vm-a"] = { boxRead: "unreachable", pairingsError: null };
  const after = mergeDatabaseView(v, stopped);
  assert.equal(after.boxReads["vm-a"].boxRead, "unreachable");
  assert.deepEqual(after.pairings.map((p) => p.connectionId), ["c-b"]);
  assert.equal(after.whatsappLogins["vm-a"], undefined);
});
