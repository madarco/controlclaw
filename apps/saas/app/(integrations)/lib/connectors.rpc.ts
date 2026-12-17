import { authedProcedure } from "@/lib/orpc";
import {
  assignSchema,
  changeIdSchema,
  confirmConnectorChangeSchema,
  connectSchema,
  connectionIdSchema,
  oauthConnectSchema,
  replaceSchema,
  searchCatalogSchema,
  setupSchema,
  vmIdSchema,
} from "./connectors.schema";
import {
  runAssign,
  runCancelConnectorChange,
  runConfirmConnectorChange,
  runConnect,
  runGetConnectorChange,
  runGetSetup,
  runListAgentConnectors,
  runListConnectors,
  runOauthConnect,
  runOauthReconnect,
  runRefreshConnectors,
  runRemoveConnection,
  runReplace,
} from "./connectors.server";
import { catalogCategories, connectableCount, CONNECTOR_VERSION, isConnectable, searchCatalog } from "./connector-catalog";

const actorOf = (session: { userId: string; memberRole?: string | null }) => ({ userId: session.userId, memberRole: session.memberRole ?? "" });

const list = authedProcedure.handler(async ({ context }) => runListConnectors(context.session.organizationId, context.session.memberRole ?? ""));
const listAgent = authedProcedure.input(vmIdSchema).handler(async ({ input, context }) => runListAgentConnectors(context.session.organizationId, input.vmId, context.session.memberRole ?? ""));
const getSetup = authedProcedure.input(setupSchema).handler(async ({ input, context }) => runGetSetup(context.session.organizationId, input.service, context.session.memberRole ?? ""));

/**
 * The provider catalog is public data pinned with the runtime, so it is searched here rather
 * than shipped whole to the browser: 1500 providers is a quarter of a megabyte.
 */
const search = authedProcedure.input(searchCatalogSchema).handler(async ({ input }) => ({
  version: CONNECTOR_VERSION,
  categories: catalogCategories().slice(0, 24),
  total: connectableCount(),
  providers: searchCatalog(input.q, input.category, input.limit, isConnectable),
}));

const connect = authedProcedure.input(connectSchema).handler(async ({ input, context }) => runConnect(context.session.organizationId, actorOf(context.session), input));
const replace = authedProcedure.input(replaceSchema).handler(async ({ input, context }) => runReplace(context.session.organizationId, actorOf(context.session), input));
const oauthConnect = authedProcedure.input(oauthConnectSchema).handler(async ({ input, context }) => runOauthConnect(context.session.organizationId, actorOf(context.session), input));
const oauthReconnect = authedProcedure.input(connectionIdSchema).handler(async ({ input, context }) => runOauthReconnect(context.session.organizationId, actorOf(context.session), input.connectionId));
const remove = authedProcedure.input(connectionIdSchema).handler(async ({ input, context }) => runRemoveConnection(context.session.organizationId, actorOf(context.session), input.connectionId));
const assign = authedProcedure.input(assignSchema).handler(async ({ input, context }) => runAssign(context.session.organizationId, actorOf(context.session), input));
const refresh = authedProcedure.handler(async ({ context }) => runRefreshConnectors(context.session.organizationId, actorOf(context.session)));

const getChange = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runGetConnectorChange(context.session.organizationId, input.changeId));
const confirm = authedProcedure.input(confirmConnectorChangeSchema).handler(async ({ input, context }) => runConfirmConnectorChange(context.session.organizationId, actorOf(context.session), input.changeId, input.code));
const cancel = authedProcedure.input(changeIdSchema).handler(async ({ input, context }) => runCancelConnectorChange(context.session.organizationId, actorOf(context.session), input.changeId));

export const connectorsRouter = {
  list,
  listAgent,
  getSetup,
  search,
  connect,
  replace,
  oauthConnect,
  oauthReconnect,
  remove,
  assign,
  refresh,
  getChange,
  confirm,
  cancel,
};
