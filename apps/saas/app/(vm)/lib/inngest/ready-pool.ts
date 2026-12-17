import { readyPoolClaimRequested, readyPoolReconcileRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { advancePoolClaim, reconcileReadyPool } from "../ready-pool.server";
import { CLAIM_WATCH_DELAYS_S } from "../ready-pool";

/**
 * A reconcile on request (an operator, or a base image that was just promoted). The scheduled one,
 * every two minutes, is the `ready-pool-reconcile` Vercel Cron job (docs/ops/cron.md); both take the
 * same database lease, so they never run over each other.
 */
export const readyPoolReconcile = defineJob(
  { id: "ready-pool-reconcile", name: "Reconcile ready pairs", retries: 2, concurrency: 1 },
  readyPoolReconcileRequested,
  async ({ step }) => step.run("reconcile", () => reconcileReadyPool()),
);

/**
 * Follows one claim to the end. Each check and each wait is an Inngest step, so the cadence is the
 * cost: every five seconds while the claim can still meet its 60-second target, then every thirty
 * (`CLAIM_WATCH_DELAYS_S`), over the same eleven minutes as before.
 */
export const readyPoolWatchClaim = defineJob(
  { id: "ready-pool-watch-claim", name: "Finish ready pair claim", retries: 2 },
  readyPoolClaimRequested,
  async ({ event, step }) => {
    for (let i = 0; ; i++) {
      const finished = await step.run(`advance-${i}`, () => advancePoolClaim(event.data.pairId));
      if (finished) return { finished: true };
      if (i >= CLAIM_WATCH_DELAYS_S.length) break;
      await step.sleep(`wait-${i}`, `${CLAIM_WATCH_DELAYS_S[i]}s`);
    }
    // A provider outage can outlast this run. The scheduled reconciler resumes persisted state.
    return { recovering: true };
  },
);
