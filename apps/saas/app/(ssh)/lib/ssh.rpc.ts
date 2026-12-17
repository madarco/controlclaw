import { authedProcedure } from "@/lib/orpc";
import { confirmSupportAccessSchema, sshGrantIdSchema, sshVmSchema, startSupportAccessSchema } from "./ssh.schema";
import {
  runCloseSupportAccess,
  runConfirmSupportAccess,
  runGetSshAccess,
  runGetSshGrant,
  runStartSupportAccess,
} from "./ssh-access.server";

/** Rescue shell access (`docs/features/shell-access.md`). */

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

const get = authedProcedure.input(sshVmSchema).handler(async ({ input, context }) => {
  return runGetSshAccess(context.session.organizationId, actorOf(context.session), input.vmId);
});

const start = authedProcedure.input(startSupportAccessSchema).handler(async ({ input, context }) => {
  return runStartSupportAccess(context.session.organizationId, actorOf(context.session), input);
});

const getChange = authedProcedure.input(sshGrantIdSchema).handler(async ({ input, context }) => {
  return runGetSshGrant(context.session.organizationId, actorOf(context.session), input.grantId);
});

const confirm = authedProcedure.input(confirmSupportAccessSchema).handler(async ({ input, context }) => {
  return runConfirmSupportAccess(context.session.organizationId, actorOf(context.session), input.grantId, input.code);
});

const close = authedProcedure.input(sshGrantIdSchema).handler(async ({ input, context }) => {
  return runCloseSupportAccess(context.session.organizationId, actorOf(context.session), input.grantId);
});

export const sshRouter = { get, start, getChange, confirm, close };
