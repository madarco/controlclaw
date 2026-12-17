import { authedProcedure } from "@/lib/orpc";
import {
  addConnectionSchema,
  approvePairingSchema,
  assignSchema,
  changeIdSchema,
  codeRecipientSchema,
  confirmChannelChangeSchema,
  connectionIdSchema,
  listConnectionsSchema,
  replaceSecretSchema,
  unassignSchema,
  vmIdSchema,
  whatsappLoginSchema,
} from "./channels.schema";
import {
  runAddConnection,
  runApprovePairing,
  runAssignConnection,
  runCancelChannelChange,
  runChangeCodeRecipient,
  runGetCodeRecipients,
  runConfirmChannelChange,
  runGetChannelChange,
  runListAgentChannels,
  runListConnections,
  runReadConnectionsAgent,
  runRemoveConnection,
  runReplaceSecret,
  runUnassignConnection,
  runWhatsappLogin,
} from "./channels.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({
  userId: session.userId,
  memberRole: session.memberRole ?? "",
});

const listConnections = authedProcedure.input(listConnectionsSchema).handler(async ({ input, context }) => {
  return runListConnections(context.session.organizationId, context.session.memberRole ?? "", new Date(), { readBox: input?.readBox });
});

/** One agent's box, for the organization's Channels page; see `connections-live.ts`. */
const readAgentBox = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => {
  return runReadConnectionsAgent(context.session.organizationId, input.vmId);
});

const listAgent = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => {
  return runListAgentChannels(context.session.organizationId, input.vmId, context.session.memberRole ?? "");
});

const add = authedProcedure.input(addConnectionSchema).handler(async ({ input, context }) => {
  return runAddConnection(context.session.organizationId, actorOf(context.session), input);
});

const replaceSecret = authedProcedure.input(replaceSecretSchema).handler(async ({ input, context }) => {
  return runReplaceSecret(context.session.organizationId, actorOf(context.session), input);
});

const remove = authedProcedure.input(connectionIdSchema).handler(async ({ input, context }) => {
  return runRemoveConnection(context.session.organizationId, actorOf(context.session), input.connectionId);
});

const assign = authedProcedure.input(assignSchema).handler(async ({ input, context }) => {
  return runAssignConnection(context.session.organizationId, actorOf(context.session), input);
});

const unassign = authedProcedure.input(unassignSchema).handler(async ({ input, context }) => {
  return runUnassignConnection(context.session.organizationId, actorOf(context.session), input.connectionId);
});

const approvePairing = authedProcedure.input(approvePairingSchema).handler(async ({ input, context }) => {
  return runApprovePairing(context.session.organizationId, actorOf(context.session), input);
});

const whatsappLogin = authedProcedure.input(whatsappLoginSchema).handler(async ({ input, context }) => {
  return runWhatsappLogin(context.session.organizationId, actorOf(context.session), input);
});

/** Who gets confirmation codes, and who the agents allowed but nobody confirmed (T-83). */
const codeRecipients = authedProcedure.handler(async ({ context }) => {
  return runGetCodeRecipients(context.session.organizationId, context.session.memberRole ?? "");
});

const addCodeRecipient = authedProcedure.input(codeRecipientSchema).handler(async ({ input, context }) => {
  return runChangeCodeRecipient("add_sender", context.session.organizationId, actorOf(context.session), input);
});

const removeCodeRecipient = authedProcedure.input(codeRecipientSchema).handler(async ({ input, context }) => {
  return runChangeCodeRecipient("remove_sender", context.session.organizationId, actorOf(context.session), input);
});

const getChange = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => {
  return runGetChannelChange(context.session.organizationId, input.changeId);
});

const confirm = authedProcedure.input(confirmChannelChangeSchema).handler(async ({ input, context }) => {
  return runConfirmChannelChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code);
});

const cancel = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => {
  return runCancelChannelChange(context.session.organizationId, actorOf(context.session), input.changeId);
});

export const channelsRouter = {
  listConnections,
  readAgentBox,
  listAgent,
  add,
  replaceSecret,
  remove,
  assign,
  unassign,
  approvePairing,
  whatsappLogin,
  codeRecipients,
  addCodeRecipient,
  removeCodeRecipient,
  getChange,
  confirm,
  cancel,
};
