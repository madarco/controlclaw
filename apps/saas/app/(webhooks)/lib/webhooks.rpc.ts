import { authedProcedure } from "@/lib/orpc";
import {
  confirmWebhookSchema,
  listWebhooksOutputSchema,
  registerWebhookSchema,
  retargetWebhookSchema,
  reverifyWebhookSchema,
  setWebhookEnabledSchema,
  webhookIdSchema,
  webhookChangeIdSchema,
  webhookChangeViewSchema,
  type ListWebhooksOutput,
} from "./webhooks.schema";
import {
  runCancelWebhookChange,
  runConfirmWebhookChange,
  runListWebhooks,
  runRegisterWebhook,
  runRetargetWebhook,
  runReverifyWebhook,
  runRevokeWebhook,
  runSetWebhookEnabled,
  runGetWebhookChange,
} from "./webhooks.server";

/** Inbound webhooks (docs/plans/webhooks.md). Reads are open to any member; changes are gated. */
const listWebhooks = authedProcedure.output(listWebhooksOutputSchema).handler(async ({ context }): Promise<ListWebhooksOutput> => {
  return runListWebhooks(context.session.organizationId);
});

const registerWebhook = authedProcedure.input(registerWebhookSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runRegisterWebhook(context.session.organizationId, actor, input);
});

const retargetWebhook = authedProcedure.input(retargetWebhookSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runRetargetWebhook(context.session.organizationId, actor, input);
});

const reverifyWebhook = authedProcedure.input(reverifyWebhookSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runReverifyWebhook(context.session.organizationId, actor, input);
});

const revokeWebhook = authedProcedure.input(webhookIdSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runRevokeWebhook(context.session.organizationId, actor, input.id);
});

const setWebhookEnabled = authedProcedure.input(setWebhookEnabledSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runSetWebhookEnabled(context.session.organizationId, actor, input.id, input.enabled);
});

const confirmWebhookChange = authedProcedure.input(confirmWebhookSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runConfirmWebhookChange(context.session.organizationId, actor, input.changeId, input.code);
});

// Change-scoped, like every other procedure that acts on one. It took `{ id }` before, which the
// first caller passing a registration id would have read as correct and silently cancelled nothing.
const cancelWebhookChange = authedProcedure.input(webhookChangeIdSchema).handler(async ({ input, context }) => {
  const actor = { userId: context.session.userId, role: context.session.memberRole };
  return runCancelWebhookChange(context.session.organizationId, actor, input.changeId);
});

const getWebhookChange = authedProcedure.input(webhookChangeIdSchema).output(webhookChangeViewSchema).handler(async ({ input, context }) => {
  return runGetWebhookChange(context.session.organizationId, input.changeId);
});

export const webhooksRouter = {
  getWebhookChange,
  listWebhooks,
  registerWebhook,
  retargetWebhook,
  reverifyWebhook,
  revokeWebhook,
  setWebhookEnabled,
  confirmWebhookChange,
  cancelWebhookChange,
};
