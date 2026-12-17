import { authedProcedure } from "@/lib/orpc";
import { changeIdSchema, confirmDeviceChangeSchema, deviceRemoveSchema, deviceRequestSchema, vmIdSchema } from "./mac.schema";
import {
  runApproveDevice,
  runCancelDeviceChange,
  runConfirmDeviceChange,
  runGetAgentMacApp,
  runGetDeviceChange,
  runRejectDevice,
  runRemoveDevice,
} from "./mac.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const get = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => runGetAgentMacApp(context.session.organizationId, input.vmId, context.session.memberRole ?? ""));
const approve = authedProcedure.input(deviceRequestSchema).handler(async ({ input, context }) => runApproveDevice(context.session.organizationId, actorOf(context.session), input.vmId, input.requestId));
const reject = authedProcedure.input(deviceRequestSchema).handler(async ({ input, context }) => runRejectDevice(context.session.organizationId, actorOf(context.session), input.vmId, input.requestId));
const remove = authedProcedure.input(deviceRemoveSchema).handler(async ({ input, context }) => runRemoveDevice(context.session.organizationId, actorOf(context.session), input.vmId, input.deviceId));
const getChange = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runGetDeviceChange(context.session.organizationId, input.changeId));
const confirm = authedProcedure.input(confirmDeviceChangeSchema).handler(async ({ input, context }) => runConfirmDeviceChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));
const cancel = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runCancelDeviceChange(context.session.organizationId, actorOf(context.session), input.changeId));

export const macRouter = { get, approve, reject, remove, getChange, confirm, cancel };
