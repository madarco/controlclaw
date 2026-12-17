import assert from "node:assert/strict";
import { test } from "node:test";
import { changeSummary, containerRuleEvent } from "./container-changes.server";

const applied = { action: "rules.confirm", result: { ok: true, status: "applied", message: "", data: { rules: [] } } };

test("a rules change a container firewall confirmed with no code gets its Activity row", () => {
  assert.deepEqual(containerRuleEvent({ provider: "docker" }, applied, "container:424242", true), { label: "Content rules" });
  assert.deepEqual(containerRuleEvent({ provider: "docker" }, { ...applied, action: "logins.confirm" }, "container:424242", true), { label: "Website logins" });
});

test("the cloud records none: another provider, not self-hosted, a code from a person, or not applied", () => {
  assert.equal(containerRuleEvent({ provider: "hetzner" }, applied, "container:424242", true), null);
  assert.equal(containerRuleEvent({ provider: "docker" }, applied, "container:424242", false), null);
  assert.equal(containerRuleEvent({ provider: "docker" }, applied, "telegram:Marco", true), null);
  assert.equal(containerRuleEvent({ provider: "docker" }, applied, null, true), null);
  assert.equal(containerRuleEvent({ provider: "docker" }, { action: "rules.confirm", result: { ok: false, status: "invalid_code", message: "", data: {} } }, "container:424242", true), null);
  assert.equal(containerRuleEvent({ provider: "docker" }, { ...applied, action: "channels.confirm" }, "container:424242", true), null, "channels record their own");
});

test("a change with no summary of its own is named from what was asked, never its contents", () => {
  assert.equal(changeSummary({ change: { op: "put", rule: { name: "Bank and card numbers", patterns: ["secret words"] } } }), "“Bank and card numbers” saved");
  assert.equal(changeSummary({ change: { op: "delete", id: "x" } }), "Removed");
  assert.equal(changeSummary({ action: "update", id: "lg1", name: "GitHub" }), "“GitHub” saved");
  assert.equal(changeSummary({ change: { op: "add_sender", entry: { value: "a@example.com" } } }), "Add sender a@example.com");
  assert.equal(changeSummary(null), null);
});
