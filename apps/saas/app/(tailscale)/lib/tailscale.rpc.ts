import { authedProcedure } from "@/lib/orpc";
import { changeIdSchema, confirmTailscaleChangeSchema, joinTailscaleSchema, vmIdSchema } from "./tailscale.schema";
import {
  runCancelTailscaleChange,
  runConfirmTailscaleChange,
  runGetAgentTailscale,
  runGetTailscaleChange,
  runJoinTailscale,
  runLeaveTailscale,
} from "./tailscale.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const get = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => runGetAgentTailscale(context.session.organizationId, input.vmId, context.session.memberRole ?? ""));
const join = authedProcedure.input(joinTailscaleSchema).handler(async ({ input, context }) => runJoinTailscale(context.session.organizationId, actorOf(context.session), input));
const leave = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => runLeaveTailscale(context.session.organizationId, actorOf(context.session), input.vmId));
const getChange = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runGetTailscaleChange(context.session.organizationId, input.changeId));
const confirm = authedProcedure.input(confirmTailscaleChangeSchema).handler(async ({ input, context }) => runConfirmTailscaleChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));
const cancel = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runCancelTailscaleChange(context.session.organizationId, actorOf(context.session), input.changeId));

export const tailscaleRouter = { get, join, leave, getChange, confirm, cancel };
