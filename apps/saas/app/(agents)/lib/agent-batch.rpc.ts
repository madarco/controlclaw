import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission } from "@/lib/permissions";
import { batchIdSchema, batchPreviewInputSchema, batchStartInputSchema } from "./agent-batch";
import { cancelAgentBatch, getAgentBatch, listAgentBatches, previewAgentBatch, retryAgentBatch, startAgentBatch } from "./agent-batch.server";

/** Creating several agents at once from one template (`docs/features/agent-templates.md`). */

const actorOf = (session: { userId: string; organizationId: string; memberRole: Parameters<typeof hasPermission>[0] }) => ({
  userId: session.userId,
  organizationId: session.organizationId,
  memberRole: session.memberRole,
});

/** The list with each row's problems. Owners and admins only: it says which subdomains are taken. */
const preview = authedProcedure.input(batchPreviewInputSchema).handler(async ({ input, context }) => {
  if (!hasPermission(context.session.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can create agents" });
  return previewAgentBatch(context.session.organizationId, input.rows);
});

const start = authedProcedure.input(batchStartInputSchema).handler(async ({ input, context }) => startAgentBatch(actorOf(context.session), input));

/** Owners and admins only, like making one: a row that never became an agent still carries a name and a note. */
const get = authedProcedure.input(batchIdSchema).handler(async ({ input, context }) => getAgentBatch(context.session.organizationId, context.session.memberRole, input.batchId));

const list = authedProcedure.handler(async ({ context }) => {
  if (!hasPermission(context.session.memberRole, "manageAgents")) throw new ORPCError("FORBIDDEN", { message: "Only owners and admins can see batches" });
  return listAgentBatches(context.session.organizationId);
});

const retry = authedProcedure.input(batchIdSchema).handler(async ({ input, context }) => retryAgentBatch(actorOf(context.session), input.batchId));

const cancel = authedProcedure.input(batchIdSchema).handler(async ({ input, context }) => cancelAgentBatch(actorOf(context.session), input.batchId));

export const agentBatchRouter = { preview, start, get, list, retry, cancel };
