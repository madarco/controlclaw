import { ORPCError } from "@orpc/server";
import { authedProcedure } from "@/lib/orpc";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { buyExitCreditSchema, connectControlClawExitSchema } from "./exit-allowance.schema";
import { loadExitAllowanceView, proposeControlClawExit, removeControlClawExit } from "./exit-allowance.server";
import { billing } from "@/lib/billing/server";

const get = authedProcedure.handler(async ({ context }) => loadExitAllowanceView(context.session.organizationId, context.session.memberRole));

const buyCredit = authedProcedure
  .input(buyExitCreditSchema)
  .handler(async ({ input, context }) =>
    billing.startExitCreditCheckout(context.session.organizationId, { userId: context.session.userId, memberRole: context.session.memberRole }, input.gigabytes),
  );

function requireManage(memberRole: MemberRole) {
  if (!hasPermission(memberRole, "manageEgressRules")) {
    throw new ORPCError("FORBIDDEN", { message: "Only an owner or admin can change the exit." });
  }
}

/**
 * Turn the ControlClaw exit on (or hand the firewall a fresh credential). The firewall answers
 * with a confirmation code on a connected channel, which the base feature's exit dialog collects;
 * with no approved sender it applies on the spot, like every other firewall change.
 */
const connect = authedProcedure.input(connectControlClawExitSchema).handler(async ({ context, input }) => {
  requireManage(context.session.memberRole);
  return proposeControlClawExit(context.session.organizationId, {
    sticky: input.sticky,
    ...(input.capBytes === undefined ? {} : { capBytes: input.capBytes }),
    requestedByUserId: context.session.userId,
  });
});

const disconnect = authedProcedure.handler(async ({ context }) => {
  requireManage(context.session.memberRole);
  await removeControlClawExit(context.session.organizationId);
  return { ok: true as const };
});

export const exitAllowanceRouter = { get, buyCredit, connect, disconnect };
