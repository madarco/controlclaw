import { authedProcedure } from "@/lib/orpc";
import { addCredentialSchema, bindSchema, changeIdSchema, checkCredentialSchema, confirmLlmChangeSchema, credentialIdSchema, unbindSchema, vmIdSchema } from "./llm.schema";
import {
  runAddCredential,
  runBindAgent,
  runCancelLlmChange,
  runCheckLlmCredential,
  runConfirmLlmChange,
  runGetLlmChange,
  runListAgentLlm,
  runListProviders,
  runNewAgentModel,
  runRemoveCredential,
  runSetDefaultCredential,
  runStartCodexLogin,
  runUnbindAgent,
} from "./llm.server";
import { runEnableIncludedAi, runGetIncludedAi } from "./included-ai.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const listProviders = authedProcedure.handler(async ({ context }) => runListProviders(context.session.organizationId, context.session.memberRole ?? ""));
const addCredential = authedProcedure.input(addCredentialSchema).handler(async ({ input, context }) => runAddCredential(context.session.organizationId, actorOf(context.session), input));
const removeCredential = authedProcedure.input(credentialIdSchema).handler(async ({ input, context }) => runRemoveCredential(context.session.organizationId, actorOf(context.session), input.credentialId));
const setDefault = authedProcedure.input(credentialIdSchema).handler(async ({ input, context }) => runSetDefaultCredential(context.session.organizationId, actorOf(context.session), input.credentialId));
const startCodexLogin = authedProcedure.handler(async ({ context }) => runStartCodexLogin(context.session.organizationId, actorOf(context.session)));
const checkCredential = authedProcedure.input(checkCredentialSchema).handler(async ({ input, context }) => runCheckLlmCredential(context.session.organizationId, actorOf(context.session), input));
const listAgent = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => runListAgentLlm(context.session.organizationId, input.vmId, context.session.memberRole ?? ""));
const bindModel = authedProcedure.input(bindSchema).handler(async ({ input, context }) => runBindAgent(context.session.organizationId, actorOf(context.session), input));
const unbind = authedProcedure.input(unbindSchema).handler(async ({ input, context }) => runUnbindAgent(context.session.organizationId, actorOf(context.session), input));
const getChange = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runGetLlmChange(context.session.organizationId, input.changeId));
const confirm = authedProcedure.input(confirmLlmChangeSchema).handler(async ({ input, context }) => runConfirmLlmChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));
const cancel = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runCancelLlmChange(context.session.organizationId, actorOf(context.session), input.changeId));

const newAgentModel = authedProcedure.handler(async ({ context }) => runNewAgentModel(context.session.organizationId));

const getIncluded = authedProcedure.handler(async ({ context }) => runGetIncludedAi(context.session.organizationId, context.session.memberRole ?? ""));
const enableIncluded = authedProcedure.handler(async ({ context }) => runEnableIncludedAi(context.session.organizationId, context.session.memberRole ?? ""));

export const llmRouter = { newAgentModel, getIncluded, enableIncluded, listProviders, addCredential, removeCredential, setDefault, startCodexLogin, checkCredential, listAgent, bindModel, unbind, getChange, confirm, cancel };
