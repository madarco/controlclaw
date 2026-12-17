/**
 * The routine rows' retention and the nightly reconcile agree: the reconcile never recounts an hour
 * whose routine rows may already be pruned. No database.
 * Run: npx tsx -r ./scripts/server-only-shim.cjs "app/(activity)/lib/retention.test.ts"
 */
import assert from "node:assert/strict";
import { ACTIVITY_RETENTION_DAYS, ROUTINE_ACTIVITY_RETENTION_DAYS } from "./activity-ingest.schema";
import { PRUNE_EGRESS_STEPS } from "./retention.server";
import { RECONCILE_DAYS } from "@/app/(mitm)/lib/firewall-stats.server";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

assert.equal(ROUTINE_ACTIVITY_RETENTION_DAYS, 3);
assert.equal(ACTIVITY_RETENTION_DAYS, 30);
assert.ok(RECONCILE_DAYS >= 1);

// The oldest hour the reconcile recounts (`reconcileEgressHourlyDay(RECONCILE_DAYS - 1)`) starts
// after the routine cutoff, whenever in the hour either job runs: the prune at 03:00 and the
// reconcile at 03:15, or both at the same instant.
for (const minute of [0, 1, 15, 59]) {
  const prunedAt = new Date(Date.UTC(2026, 10, 12, 3, 0));
  const reconciledAt = new Date(Date.UTC(2026, 10, 12, 3, minute));
  const routineCutoff = prunedAt.getTime() - ROUTINE_ACTIVITY_RETENTION_DAYS * DAY;
  const to = Math.floor(reconciledAt.getTime() / HOUR) * HOUR - HOUR - (RECONCILE_DAYS - 1) * DAY;
  const from = to - DAY;
  assert.ok(from >= routineCutoff, `reconcile at :${minute} reaches back to ${new Date(from).toISOString()}, before the routine cutoff`);
}

// One step per reconciled day, after the prune, in one job.
assert.deepEqual(
  PRUNE_EGRESS_STEPS.map((s) => s.id),
  ["prune-egress-hourly", ...Array.from({ length: RECONCILE_DAYS }, (_, d) => `reconcile-egress-hourly-d${d}`)],
);

console.log(`retention: ok (routine ${ROUTINE_ACTIVITY_RETENTION_DAYS} days, reconcile ${RECONCILE_DAYS} days)`);
process.exit(0);
