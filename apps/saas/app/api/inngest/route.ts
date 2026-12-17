import { serve } from "inngest/next";
import { inngest, inngestFunctions } from "@/lib/inngest";
import { jobsRunner } from "@/lib/jobs";

/**
 * A ceiling, not a target: the longest step is an AI Log Review investigation, bounded at 120 s
 * (docs/plans/ai-log-review-agent.md). Long waits elsewhere are `step.sleep`s between short steps.
 */
export const maxDuration = 300;

/**
 * Inngest API route handler
 *
 * This serves as the webhook endpoint for Inngest to:
 * - Introspect available functions (GET)
 * - Execute functions (POST)
 * - Register functions (PUT)
 *
 * In development, point the Inngest dev server to: https://controlclaw.localhost/api/inngest (see `scripts/dev-inngest.ts`)
 * In production, the signing key is used to verify requests from Inngest.
 */
const handlers = serve({
  client: inngest,
  functions: inngestFunctions,
});

/**
 * With `JOBS_RUNNER=local` the console runs the jobs itself (docs/features/background-jobs.md), so
 * this route is off: an Inngest server pointed at it would run every job a second time.
 */
function unlessLocal<H extends (...args: any[]) => Promise<Response>>(handler: H): H {
  return (async (...args: Parameters<H>) => (jobsRunner() === "local" ? new Response("Not found", { status: 404 }) : handler(...args))) as H;
}

export const GET = unlessLocal(handlers.GET);
export const POST = unlessLocal(handlers.POST);
export const PUT = unlessLocal(handlers.PUT);
