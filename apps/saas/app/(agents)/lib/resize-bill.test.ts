import assert from "node:assert/strict";
import { test } from "node:test";
import { resizeBillCopy } from "./resize-bill";

test("a brain resize shows the real change to the bill", () => {
  const up = resizeBillCopy({ subject: "brain", delta: 7.15, trialing: false });
  assert.equal(up.headline, "Your bill goes up by $7.15 a month.");
  assert.match(up.detail, /billed by its size/);
  const down = resizeBillCopy({ subject: "brain", delta: -7.15, trialing: false });
  assert.equal(down.headline, "Your bill goes down by $7.15 a month.");
  // Never the old claim that the plan covers it.
  for (const c of [up, down, resizeBillCopy({ subject: "brain", delta: 0, trialing: false })])
    assert.doesNotMatch(`${c.headline} ${c.detail}`, /part of your plan|included/i);
});

test("an agent resize keeps its wording", () => {
  assert.deepEqual(resizeBillCopy({ subject: "agent", delta: 0, trialing: false }), {
    headline: "Your bill doesn’t change.",
    detail: "Small and Standard are both included in your plan.",
  });
  assert.equal(resizeBillCopy({ subject: "agent", delta: 15, trialing: false }).detail, "Stripe adjusts it for the days left this month.");
  assert.match(resizeBillCopy({ subject: "agent", delta: 15, trialing: true }).detail, /free trial/);
});
