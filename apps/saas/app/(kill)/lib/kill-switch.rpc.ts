import { authedProcedure } from "@/lib/orpc";
import { changeIdSchema, confirmKillSchema, engageKillSchema, releaseKillSchema } from "./kill-switch.schema";
import { runCancelKill, runConfirmKill, runEngageKill, runGetKillChange, runGetKillSwitch, runReleaseKill } from "./kill-switch.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const get = authedProcedure.handler(async ({ context }) => runGetKillSwitch(context.session.organizationId, context.session.memberRole ?? ""));
const engage = authedProcedure.input(engageKillSchema).handler(async ({ input, context }) => runEngageKill(context.session.organizationId, actorOf(context.session), { vmId: input.vmId }));
const release = authedProcedure.input(releaseKillSchema).handler(async ({ input, context }) => runReleaseKill(context.session.organizationId, actorOf(context.session), { vmId: input.vmId }));
const getChange = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runGetKillChange(context.session.organizationId, actorOf(context.session), input.changeId));
const confirm = authedProcedure.input(confirmKillSchema).handler(async ({ input, context }) => runConfirmKill(context.session.organizationId, actorOf(context.session), input.changeId, input.code));
const cancel = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runCancelKill(context.session.organizationId, actorOf(context.session), input.changeId));

export const killSwitchRouter = { get, engage, release, getChange, confirm, cancel };
