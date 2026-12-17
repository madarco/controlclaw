/**
 * Each build knows only its own plan slugs (docs/plans/oss-fleet-seam.md): the cloud never reads
 * `unlimited` as a plan, and the open build reads nothing else. Runs in both trees: the cloud's unit
 * tests, and the open tree's in `scripts/check-public-build.mjs`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { billingFlags } from "@/lib/billing/flags";
import { billingFlags as noBilling } from "@/lib/billing/none.flags";
import { resolvePlanSlug } from "./agent-quota";

test("the no-billing build knows the unlimited plan only", () => {
  assert.deepEqual(noBilling.planSlugs, ["unlimited"]);
});

test(`this tree (${billingFlags.enabled ? "cloud" : "open"}) reads only its own slugs`, () => {
  if (billingFlags.enabled) {
    assert.equal(resolvePlanSlug("unlimited"), null, "the cloud must not know the open build's plan");
    assert.equal(resolvePlanSlug("starter"), "starter");
    assert.equal(resolvePlanSlug("Team"), "team");
    assert.equal(resolvePlanSlug("enterprise"), "enterprise");
  } else {
    assert.equal(resolvePlanSlug("unlimited"), "unlimited");
    assert.equal(resolvePlanSlug("starter"), null, "the open build has no cloud plans");
  }
  assert.equal(resolvePlanSlug(null), null);
  assert.equal(resolvePlanSlug("nonsense"), null);
});
