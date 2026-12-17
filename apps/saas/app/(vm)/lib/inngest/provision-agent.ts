import { agentProvisionRequested } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { provisionOnboardingAgent } from "../onboarding-provision";

/**
 * Provision the OpenClaw agent VM after an onboarding org's payment is confirmed and, for the free
 * trial, its card check passed. Triggered by the Stripe webhook (`agent/provision.requested`, sent by
 * `requestOnboardingProvision`); with payments on, this is the only path that creates the agent during
 * onboarding. A run that finds the organization held back skips (`provisionOnboardingAgent`). (`ONBOARDING_SKIP_PAYMENT` bypasses it: see `onboarding-provision.ts`.)
 *
 * Idempotent across Inngest retries: each `step.run` is memoized, so a successful `provision-vm`
 * step is never re-executed; and if the org is already `completed` we skip.
 */
export const provisionAgentOnPayment = defineJob(
  // One run per organization: the webhook asks after every event that may make it ready, so several
  // requests can arrive within seconds. A request that comes while a run is going is skipped (that run
  // makes the agent); one that comes after finds it made. Not a concurrency limit: that only counts
  // steps running, so two runs could interleave and each create an agent.
  { id: "provision-agent-on-payment", name: "Provision agent after onboarding payment", retries: 2, singleton: { key: "event.data.organizationId", mode: "skip" } },
  agentProvisionRequested,
  async ({ event, step }) =>
    // step.run returns the JSON-serialized value; the steps only pass ids and plain objects through.
    provisionOnboardingAgent(event.data.organizationId, (name, fn) => step.run(name, fn) as ReturnType<typeof fn>),
);
