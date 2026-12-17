import { authedProcedure } from "@/lib/orpc";
import { confirmUpdateSchema, startUpdateSchema, updateChangeIdSchema } from "./agent-update.schema";
import { runCancelUpdate, runConfirmUpdate, runGetAgentUpdate, runGetUpdateChange, runStartUpdate } from "./agent-update.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

const get = authedProcedure.input(startUpdateSchema).handler(async ({ input, context }) => {
  return runGetAgentUpdate(context.session.organizationId, input.vmId);
});

const start = authedProcedure.input(startUpdateSchema).handler(async ({ input, context }) => {
  return runStartUpdate(context.session.organizationId, actorOf(context.session), input.vmId);
});

const getChange = authedProcedure.input(updateChangeIdSchema).handler(async ({ input, context }) => {
  return runGetUpdateChange(context.session.organizationId, input.changeId);
});

const confirm = authedProcedure.input(confirmUpdateSchema).handler(async ({ input, context }) => {
  return runConfirmUpdate(context.session.organizationId, actorOf(context.session), input.changeId, input.code);
});

const cancel = authedProcedure.input(updateChangeIdSchema).handler(async ({ input, context }) => {
  return runCancelUpdate(context.session.organizationId, actorOf(context.session), input.changeId);
});

export const agentUpdateRouter = { get, start, getChange, confirm, cancel };
