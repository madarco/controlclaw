import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveRow } from "./ActivityFeed";

test("an event the feed has no wording of its own for uses the Activity page's sentence, not the event's raw name", () => {
  const confirmed = deriveRow("template_apply.confirmed", { template: "software-factory", agents: 1 });
  assert.deepEqual(confirmed.message, { kind: "text", verb: "Confirmed applying the template Software factory to 1 agent", subject: null, bare: true });
  assert.equal(confirmed.source, "user");
  const asked = deriveRow("template.apply_asked", { name: "anna", template: "chief-of-staff", before: "support" });
  assert.deepEqual(asked.message, { kind: "text", verb: "Asked anna to apply the template Chief of staff. It has Support agent", subject: null, bare: true });
  // Nothing knows this one: the raw name is still better than nothing.
  assert.deepEqual(deriveRow("something.unheard_of", {}).message, { kind: "code", code: "something.unheard_of" });
  assert.deepEqual(deriveRow("something.unheard_of", { via: "mcp", viaClient: "Claude" }).message, { kind: "code", code: "something.unheard_of" });
});
