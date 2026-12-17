import { aiFindingCreated, aiFindingQuestion } from "@/lib/inngest/client";
import { defineJob } from "@/lib/jobs";
import { enrichFinding, investigatePending, markInvestigationStarted } from "../log-review-investigate.server";
import { answerFindingQuestion } from "../log-review-session.server";

/**
 * One model loop at a time per organization, across both functions: Inngest counts concurrency per
 * function unless the scope is wider, so both use the same key at the environment's scope.
 */
const ONE_PER_ORG = { key: '"ai-review-" + event.data.organizationId', scope: "env", limit: 1 } as const;

/**
 * One AI Log Review finding (docs/plans/ai-log-review-agent.md): its hosts looked up, then, when it
 * is pending, the investigation. Two steps only, to keep Inngest's executions low; the agent's loop
 * runs inside the second and is bounded (4 steps, 120 s). One at a time per organization.
 *
 * `retries: 0`: a failed lookup is written as missing, a failed investigation as failed, and the
 * flush makes a stuck one ready for the email, so a retry adds nothing but model calls. A job that
 * never started is sent once more by the flush (`resendStuckInvestigations`).
 */
export const investigateFinding = defineJob(
  {
    id: "ai-review-investigate-finding",
    name: "Look up and investigate an AI Log Review finding",
    retries: 0,
    concurrency: ONE_PER_ORG,
  },
  aiFindingCreated,
  async ({ event, step, runId, attempt }) => {
    // Marked and logged inside the first step, so once per run and not on every replay.
    await step.run("look up the hosts", async () => {
      await markInvestigationStarted({ activityId: event.data.activityId, runId, eventId: event.id, attempt });
      return enrichFinding(event.data.activityId);
    });
    return step.run("investigate", () => investigatePending(event.data.activityId));
  },
);

/**
 * A person's follow-up question on a finding's investigation (docs/plans/finding-investigation-chat.md):
 * one step, the same agent and limits as the investigation. One at a time per organization, with the
 * investigations (`ONE_PER_ORG`), so a question waits for an investigation that is running. `retries: 0`: a failed answer is written as
 * failed and the person can ask again.
 */
export const answerFindingQuestionFn = defineJob(
  {
    id: "ai-review-answer-question",
    name: "Answer a question on an AI Log Review investigation",
    retries: 0,
    concurrency: ONE_PER_ORG,
  },
  aiFindingQuestion,
  async ({ event, step }) => step.run("answer", () => answerFindingQuestion(event.data.turnId)),
);
