import { authedProcedure } from "@/lib/orpc";
import { addWebSearchKeySchema, confirmWebSearchChangeSchema, webSearchChangeIdSchema } from "./web-search.schema";
import { runAddWebSearchKey, runCancelWebSearchChange, runConfirmWebSearchChange, runGetWebSearch, runGetWebSearchChange, runRemoveWebSearchKey } from "./web-search.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const get = authedProcedure.handler(async ({ context }) => runGetWebSearch(context.session.organizationId, context.session.memberRole ?? ""));
const addKey = authedProcedure.input(addWebSearchKeySchema).handler(async ({ input, context }) => runAddWebSearchKey(context.session.organizationId, actorOf(context.session), input));
const removeKey = authedProcedure.handler(async ({ context }) => runRemoveWebSearchKey(context.session.organizationId, actorOf(context.session)));
const getChange = authedProcedure.input(webSearchChangeIdSchema).handler(async ({ input, context }) => runGetWebSearchChange(context.session.organizationId, input.changeId));
const confirm = authedProcedure
  .input(confirmWebSearchChangeSchema)
  .handler(async ({ input, context }) => runConfirmWebSearchChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));
const cancel = authedProcedure.input(webSearchChangeIdSchema).handler(async ({ input, context }) => runCancelWebSearchChange(context.session.organizationId, actorOf(context.session), input.changeId));

export const webSearchRouter = { get, addKey, removeKey, getChange, confirm, cancel };
