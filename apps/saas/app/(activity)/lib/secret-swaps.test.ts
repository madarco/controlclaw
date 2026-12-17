import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveNetworkRow } from "./derive";
test("activity displays the custom secret name with the destination and verdict", () => {
  const row = deriveNetworkRow({ id: "swap", status: "allowed", summary: "GET api.example.com/resource", detail: { host: "api.example.com", swapped: ["GITHUB_TOKEN", "CC-SEC-placeholder", "__LEGACY"] }, occurredAt: new Date(0), vmName: "Agent" });
  assert.match(row.message, /GET api.example.com\/resource.*swapped GITHUB_TOKEN/);
  assert.ok(!row.message.includes("CC-SEC") && !row.message.includes("__LEGACY"));
  assert.equal(row.verdict, "allow");
});
