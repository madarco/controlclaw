import { authedProcedure } from "@/lib/orpc";
import {
  cancelExitInputSchema,
  confirmExitInputSchema,
  getExitChangeInputSchema,
  connectExitInputSchema,
  updateExitSettingsInputSchema,
  type ExitChangeView,
  type ExitView,
} from "./exit.schema";
import {
  getOpenExitChange,
  loadExitView,
  runCancelExit,
  runCheckExitNow,
  runConfirmExit,
  runConnectExit,
  runRemoveExit,
  runUpdateExitSettings,
} from "./exit.server";

/** The residential exit (apps/saas/docs/features/residential-exit.md). No secret is ever read back. */

const getExit = authedProcedure.handler(
  async ({ context }): Promise<ExitView> => loadExitView(context.session.organizationId, context.session.memberRole),
);

const getExitChange = authedProcedure
  .input(getExitChangeInputSchema)
  .handler(async ({ context, input }): Promise<ExitChangeView | null> =>
    getOpenExitChange(context.session.organizationId, new Date(), input.changeId),
  );

const connectExit = authedProcedure
  .input(connectExitInputSchema)
  .handler(async ({ context, input }) =>
    runConnectExit(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }, input),
  );

const updateExitSettings = authedProcedure
  .input(updateExitSettingsInputSchema)
  .handler(async ({ context, input }) =>
    runUpdateExitSettings(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }, input),
  );

const removeExit = authedProcedure.handler(async ({ context }) =>
  runRemoveExit(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }),
);

const confirmExit = authedProcedure
  .input(confirmExitInputSchema)
  .handler(async ({ context, input }) =>
    runConfirmExit(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }, input.changeId, input.code),
  );

const cancelExit = authedProcedure
  .input(cancelExitInputSchema)
  .handler(async ({ context, input }) =>
    runCancelExit(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }, input.changeId),
  );

const checkExitNow = authedProcedure.handler(async ({ context }) =>
  runCheckExitNow(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }),
);

export const exitRouter = {
  getExit,
  getExitChange,
  connectExit,
  updateExitSettings,
  removeExit,
  confirmExit,
  cancelExit,
  checkExitNow,
};
