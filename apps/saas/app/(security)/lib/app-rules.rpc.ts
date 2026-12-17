import { authedProcedure } from "@/lib/orpc";
import { appActionsInput, appRulesChangeId, appRulesChangeInput, appRulesConfirm } from "./app-rules.schema";
import { appActions, appRulesChangeStatus, confirmAppRulesChange, mcpServerOptions, proposeAppRulesChange, readAppRules } from "./app-rules.server";

export const appRulesRouter = {
  get: authedProcedure.handler(({ context: { session } }) => readAppRules(session)),
  change: authedProcedure.input(appRulesChangeInput).handler(({ context: { session }, input }) => proposeAppRulesChange(session, input.change)),
  status: authedProcedure.input(appRulesChangeId).handler(({ context: { session }, input }) => appRulesChangeStatus(session, input.changeId)),
  confirm: authedProcedure.input(appRulesConfirm).handler(({ context: { session }, input }) => confirmAppRulesChange(session, input.changeId, input.code)),
  cancel: authedProcedure.input(appRulesChangeId).handler(({ context: { session }, input }) => confirmAppRulesChange(session, input.changeId)),
  actions: authedProcedure.input(appActionsInput).handler(({ context: { session }, input }) => appActions(session, input.service)),
  /** The MCP servers agents use and their tools, for the rule dialog (asks the firewall). */
  mcpServers: authedProcedure.handler(({ context: { session } }) => mcpServerOptions(session)),
};
