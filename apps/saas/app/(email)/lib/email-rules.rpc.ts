import { authedProcedure } from "@/lib/orpc";
import { emailChangeId, emailChangeInput, emailConfirm, setAgentOutboundInput } from "./email-rules.schema";
import {
  confirmEmailChange,
  emailChangeStatus,
  emailMailboxes,
  proposeEmailChange,
  readEmailRules,
  setAgentOutbound,
} from "./email-rules.server";

export const emailRulesRouter = {
  get: authedProcedure.handler(({ context: { session } }) => readEmailRules(session)),
  mailboxes: authedProcedure.handler(({ context: { session } }) => emailMailboxes(session)),
  change: authedProcedure
    .input(emailChangeInput)
    .handler(({ context: { session }, input }) => proposeEmailChange(session, input.change)),
  status: authedProcedure
    .input(emailChangeId)
    .handler(({ context: { session }, input }) => emailChangeStatus(session, input.changeId)),
  confirm: authedProcedure
    .input(emailConfirm)
    .handler(({ context: { session }, input }) => confirmEmailChange(session, input.changeId, input.code)),
  setAgentOutbound: authedProcedure
    .input(setAgentOutboundInput)
    .handler(({ context: { session }, input }) => setAgentOutbound(session, input)),
  cancel: authedProcedure
    .input(emailChangeId)
    .handler(({ context: { session }, input }) => confirmEmailChange(session, input.changeId)),
};
