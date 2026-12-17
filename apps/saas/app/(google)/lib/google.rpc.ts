import { authedProcedure } from "@/lib/orpc";
import {
  confirmGoogleChangeInputSchema,
  connectGoogleInputSchema,
  googleChangeIdInputSchema,
  grantGoogleInputSchema,
  repushGoogleAgentInputSchema,
  setGoogleServicesInputSchema,
} from "./google.schema";
import {
  runCancelGoogleChange,
  runConfirmGoogleChange,
  runConnectGoogle,
  runForgetGoogle,
  runGetGoogle,
  runGetGoogleChange,
  runGrantGoogle,
  runRefreshGoogleAgents,
  runRepushGoogleAgent,
  runSetGoogleServices,
} from "./google.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const get = authedProcedure.handler(async ({ context }) => runGetGoogle(context.session.organizationId, context.session.memberRole ?? ""));

/** One change, polled by the hook that follows it from proposal to outcome. */
const getChange = authedProcedure
  .input(googleChangeIdInputSchema)
  .handler(async ({ input, context }) => runGetGoogleChange(context.session.organizationId, input.changeId));

/**
 * Ask the granted boxes what they actually hold. A read of the boxes, but owner/admin only: it drives
 * one loopback call per granted agent and a write each, and a member cannot open the page anyway.
 */
const refreshAgents = authedProcedure.handler(async ({ context }) => runRefreshGoogleAgents(context.session.organizationId, context.session.memberRole ?? ""));

const connect = authedProcedure
  .input(connectGoogleInputSchema)
  .handler(async ({ input, context }) => runConnectGoogle(context.session.organizationId, actorOf(context.session), input));

const grant = authedProcedure
  .input(grantGoogleInputSchema)
  .handler(async ({ input, context }) => runGrantGoogle(context.session.organizationId, actorOf(context.session), input));

/**
 * Push a granted agent's Google state again (T-64). No confirmation code: the grant it re-applies
 * was already confirmed, so this gives the agent nothing new. See `runRepushGoogleAgent`.
 */
const repushAgent = authedProcedure
  .input(repushGoogleAgentInputSchema)
  .handler(async ({ input, context }) => runRepushGoogleAgent(context.session.organizationId, actorOf(context.session), input));

const setServices = authedProcedure
  .input(setGoogleServicesInputSchema)
  .handler(async ({ input, context }) => runSetGoogleServices(context.session.organizationId, actorOf(context.session), input));

const forget = authedProcedure.handler(async ({ context }) => runForgetGoogle(context.session.organizationId, actorOf(context.session)));

const confirmChange = authedProcedure
  .input(confirmGoogleChangeInputSchema)
  .handler(async ({ input, context }) => runConfirmGoogleChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));

const cancelChange = authedProcedure
  .input(googleChangeIdInputSchema)
  .handler(async ({ input, context }) => runCancelGoogleChange(context.session.organizationId, actorOf(context.session), input.changeId));

export const googleRouter = { get, getChange, refreshAgents, connect, grant, repushAgent, setServices, forget, confirmChange, cancelChange };
