import { authedProcedure } from "@/lib/orpc";
import { changeIdSchema, confirmConnectorChangeSchema, vmIdSchema } from "./connectors.schema";
import { addMcpServerSchema, assignMcpServerSchema, mcpServerIdSchema, reconnectMcpServerSchema, replaceMcpServerSchema } from "./mcp-servers.schema";
import {
  runAddMcpServer,
  runAssignMcpServer,
  runCancelMcpServerChange,
  runConfirmMcpServerChange,
  runGetMcpServerChange,
  runListAgentMcpServers,
  runListMcpServers,
  runReconnectMcpServer,
  runReadMcpServers,
  runRefreshMcpServerTools,
  runRemoveMcpServer,
  runReplaceMcpServer,
} from "./mcp-servers.server";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

/** The organization's MCP servers (docs/plans/mcp-servers.md). */
export const mcpServersRouter = {
  list: authedProcedure.handler(async ({ context }) => runListMcpServers(context.session.organizationId, context.session.memberRole ?? "")),
  listAgent: authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => runListAgentMcpServers(context.session.organizationId, input.vmId, context.session.memberRole ?? "")),
  add: authedProcedure.input(addMcpServerSchema).handler(async ({ input, context }) => runAddMcpServer(context.session.organizationId, actorOf(context.session), input)),
  replace: authedProcedure.input(replaceMcpServerSchema).handler(async ({ input, context }) => runReplaceMcpServer(context.session.organizationId, actorOf(context.session), input)),
  reconnect: authedProcedure.input(reconnectMcpServerSchema).handler(async ({ input, context }) => runReconnectMcpServer(context.session.organizationId, actorOf(context.session), input)),
  remove: authedProcedure.input(mcpServerIdSchema).handler(async ({ input, context }) => runRemoveMcpServer(context.session.organizationId, actorOf(context.session), input.serverId)),
  assign: authedProcedure.input(assignMcpServerSchema).handler(async ({ input, context }) => runAssignMcpServer(context.session.organizationId, actorOf(context.session), input)),
  /** Have the firewall send its own list, so this one catches up. */
  read: authedProcedure.handler(async ({ context }) => runReadMcpServers(context.session.organizationId, actorOf(context.session))),
  refreshTools: authedProcedure.input(mcpServerIdSchema).handler(async ({ input, context }) => runRefreshMcpServerTools(context.session.organizationId, actorOf(context.session), input.serverId)),
  getChange: authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runGetMcpServerChange(context.session.organizationId, input.changeId)),
  confirm: authedProcedure.input(confirmConnectorChangeSchema).handler(async ({ input, context }) => runConfirmMcpServerChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code)),
  cancel: authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runCancelMcpServerChange(context.session.organizationId, actorOf(context.session), input.changeId)),
};
