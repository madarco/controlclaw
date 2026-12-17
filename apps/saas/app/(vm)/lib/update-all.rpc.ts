import { authedProcedure } from "@/lib/orpc";
import { confirmUpdateAllSchema, startUpdateAllSchema, updateBatchIdSchema } from "./update-all.schema";
import {
  runCancelUpdateAll,
  runConfirmUpdateAll,
  runGetUpdateBatch,
  runGetUpdatePlan,
  runStartUpdateAll,
} from "./update-all.server";

/** Updating a whole organization in one go (`docs/features/agent-updates.md`, T-100). */

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

/**
 * The plan, and any batch already in flight.
 *
 * Gated like every write below, and not only because it is the modal's read: a plan names every box
 * in the organisation with its version, and a batch in flight carries `sentVia` — the channel and
 * the person a confirmation code was sent to.
 */
const plan = authedProcedure.handler(async ({ context }) => {
  return runGetUpdatePlan(context.session.organizationId, actorOf(context.session));
});

const start = authedProcedure.input(startUpdateAllSchema).handler(async ({ input, context }) => {
  return runStartUpdateAll(context.session.organizationId, actorOf(context.session), input);
});

const getChange = authedProcedure.input(updateBatchIdSchema).handler(async ({ input, context }) => {
  return runGetUpdateBatch(context.session.organizationId, actorOf(context.session), input.batchId);
});

const confirm = authedProcedure.input(confirmUpdateAllSchema).handler(async ({ input, context }) => {
  return runConfirmUpdateAll(context.session.organizationId, actorOf(context.session), input.batchId, input.code);
});

const cancel = authedProcedure.input(updateBatchIdSchema).handler(async ({ input, context }) => {
  return runCancelUpdateAll(context.session.organizationId, actorOf(context.session), input.batchId);
});

export const updateAllRouter = { plan, start, getChange, confirm, cancel };
