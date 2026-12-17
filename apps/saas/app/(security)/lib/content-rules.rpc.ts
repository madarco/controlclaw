import { authedProcedure } from "@/lib/orpc";
import { contentChangeId, contentChangeInput, contentConfirm, contentTryInput } from "./content-rules.schema";
import { confirmContentChange, contentChangeStatus, countContentRuleHits, openContentRulesPage, proposeContentChange, readContentRules, tryContentMessage } from "./content-rules.server";

export const contentRulesRouter = {
  get: authedProcedure.handler(({ context: { session } }) => readContentRules(session)),
  change: authedProcedure.input(contentChangeInput).handler(({ context: { session }, input }) => proposeContentChange(session, input.change)),
  status: authedProcedure.input(contentChangeId).handler(({ context: { session }, input }) => contentChangeStatus(session, input.changeId)),
  confirm: authedProcedure.input(contentConfirm).handler(({ context: { session }, input }) => confirmContentChange(session, input.changeId, input.code)),
  counts: authedProcedure.handler(({ context: { session } }) => countContentRuleHits(session)),
  open: authedProcedure.handler(({ context: { session, user } }) => openContentRulesPage({ ...session, email: user.email ?? null })),
  try: authedProcedure.input(contentTryInput).handler(({ context: { session }, input }) => tryContentMessage(session, input)),
  cancel: authedProcedure.input(contentChangeId).handler(({ context: { session }, input }) => confirmContentChange(session, input.changeId)),
};
