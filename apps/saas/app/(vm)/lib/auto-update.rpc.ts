import { authedProcedure } from "@/lib/orpc";
import {
  updateWindowSchema,
  autoUpdateChangeSchema,
  autoUpdateConfirmSchema,
} from "./auto-update.schema";
import {
  getAutoUpdate,
  getAutoUpdateChange,
  setAutoUpdateWindow,
  enableAutoUpdate,
  confirmAutoUpdate,
  cancelAutoUpdate,
  disableAutoUpdate,
} from "./auto-update.server";
const actor = (s: { userId: string; memberRole?: string | null }) => ({
  userId: s.userId,
  memberRole: s.memberRole ?? "",
});
export const autoUpdateRouter = {
  get: authedProcedure.handler(({ context: { session: s } }) =>
    getAutoUpdate(s.organizationId, actor(s)),
  ),
  getChange: authedProcedure
    .input(autoUpdateChangeSchema)
    .handler(({ context: { session: s }, input }) =>
      getAutoUpdateChange(s.organizationId, actor(s), input.changeId),
    ),
  setWindow: authedProcedure
    .input(updateWindowSchema)
    .handler(({ context: { session: s }, input }) =>
      setAutoUpdateWindow(s.organizationId, actor(s), input),
    ),
  enable: authedProcedure.handler(({ context: { session: s } }) =>
    enableAutoUpdate(s.organizationId, actor(s)),
  ),
  confirm: authedProcedure
    .input(autoUpdateConfirmSchema)
    .handler(({ context: { session: s }, input }) =>
      confirmAutoUpdate(s.organizationId, actor(s), input.changeId, input.code),
    ),
  cancel: authedProcedure
    .input(autoUpdateChangeSchema)
    .handler(({ context: { session: s }, input }) =>
      cancelAutoUpdate(s.organizationId, actor(s), input.changeId),
    ),
  disable: authedProcedure.handler(({ context: { session: s } }) =>
    disableAutoUpdate(s.organizationId, actor(s)),
  ),
};
