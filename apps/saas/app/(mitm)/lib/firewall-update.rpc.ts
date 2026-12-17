import { authedProcedure } from "@/lib/orpc";
import { confirmFirewallUpdateSchema, firewallUpdateChangeIdSchema } from "./firewall-update.schema";
import {
  runCancelFirewallUpdate,
  runConfirmFirewallUpdate,
  runGetFirewallUpdate,
  runGetFirewallUpdateChange,
  runStartFirewallUpdate,
} from "./firewall-update.server";

/** One firewall per org, so none of these take a box id. */
const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

const get = authedProcedure.handler(async ({ context }) => {
  return runGetFirewallUpdate(context.session.organizationId, actorOf(context.session));
});

const start = authedProcedure.handler(async ({ context }) => {
  return runStartFirewallUpdate(context.session.organizationId, actorOf(context.session));
});

const getChange = authedProcedure.input(firewallUpdateChangeIdSchema).handler(async ({ input, context }) => {
  return runGetFirewallUpdateChange(context.session.organizationId, actorOf(context.session), input.changeId);
});

const confirm = authedProcedure.input(confirmFirewallUpdateSchema).handler(async ({ input, context }) => {
  return runConfirmFirewallUpdate(context.session.organizationId, actorOf(context.session), input.changeId, input.code);
});

const cancel = authedProcedure.input(firewallUpdateChangeIdSchema).handler(async ({ input, context }) => {
  return runCancelFirewallUpdate(context.session.organizationId, actorOf(context.session), input.changeId);
});

export const firewallUpdateRouter = { get, start, getChange, confirm, cancel };
