import { test } from "node:test";
import assert from "node:assert/strict";
import { approvedOnAgent } from "./approved-people";
import type { VmCodeRecipient } from "@/lib/db/schema/vm";

const row = (connectionId: string, senderId: string, extra: Partial<VmCodeRecipient> = {}): VmCodeRecipient => ({
  connectionId,
  type: "telegram",
  connectionLabel: "@bot",
  senderId,
  senderLabel: null,
  at: "2026-11-09T10:00:00.000Z",
  vmId: "vm-old",
  agentName: "Old",
  ...extra,
});

test("no report from the firewall is not the same as nobody approved", () => {
  assert.equal(approvedOnAgent(null, new Set(["c1"])), null);
  assert.deepEqual(approvedOnAgent({ approved: [], at: "x" }, new Set(["c1"])), []);
});

test("the people on this agent's connections, by connection and not by the agent the firewall named", () => {
  const out = approvedOnAgent(
    {
      approved: [row("c1", "1234567890", { senderLabel: "Marco D (@marco_example)" }), row("c2", "999"), row("c1", "U1", { type: "imessage" })],
      allowed: [row("c1", "555", { senderLabel: "Anna" })],
      at: "x",
    },
    new Set(["c1"]),
  );
  assert.deepEqual(out, [
    { connectionId: "c1", type: "telegram", senderId: "1234567890", label: "Marco D (@marco_example)", at: "2026-11-09T10:00:00.000Z", getsCodes: true },
    { connectionId: "c1", type: "telegram", senderId: "555", label: "Anna", at: "2026-11-09T10:00:00.000Z", getsCodes: false },
  ]);
});
