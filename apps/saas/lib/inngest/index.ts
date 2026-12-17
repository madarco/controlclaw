import { readyPoolReconcile, readyPoolWatchClaim } from "@/app/(vm)/lib/inngest/ready-pool";
import { provisionAgentOnPayment } from "@/app/(vm)/lib/inngest/provision-agent";
import { watchVmSnapshot, snapshotThenDeleteVm } from "@/app/(vm)/lib/inngest/snapshot";
import { createAgentBatch } from "@/app/(agents)/lib/inngest/agent-batch";
import { resizeVmBox } from "@/app/(vm)/lib/inngest/resize";
import { rebuildBaseImage } from "@/app/(vm)/lib/inngest/rebuild-base-image";
import { updateOrgBoxes } from "@/app/(vm)/lib/inngest/update-all";
import { deleteBrainAfterBackup } from "@/app/(brain)/lib/inngest/delete-brain";
import { billingInngestFunctions } from "@/lib/edition/billing.inngest";
import { answerFindingQuestionFn, investigateFinding } from "@/app/(mitm)/lib/inngest/investigate-finding";
import { adminInngestFunctions } from "@/lib/edition/admin.inngest";

export { inngest } from "./client";

/**
 * All Inngest functions to register with the serve handler.
 *
 * Only event-driven, multi-step work belongs here: Inngest bills every step, and a sweep on a
 * schedule is cheaper as a Vercel Cron job (`app/(cron)/lib/jobs.ts`, docs/ops/cron.md). No
 * function here has a `cron` trigger; `jobs.test.ts` keeps it that way.
 */
export const inngestFunctions: any[] = [
  provisionAgentOnPayment,
  readyPoolReconcile,
  readyPoolWatchClaim,
  watchVmSnapshot,
  snapshotThenDeleteVm,
  resizeVmBox,
  rebuildBaseImage,
  updateOrgBoxes,
  deleteBrainAfterBackup,
  createAgentBatch,
  ...billingInngestFunctions,
  investigateFinding,
  answerFindingQuestionFn,
  ...adminInngestFunctions,
];
