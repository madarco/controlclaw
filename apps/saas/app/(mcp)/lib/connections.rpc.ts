import { authedProcedure } from "@/lib/orpc";
import { disconnectCallSchema, setCodesInConsoleInputSchema } from "./connections.schema";
import { runDisconnect, runListMyConnections, runListOrgConnections, runSetCodesInConsole } from "./connections.server";

const listMine = authedProcedure.handler(async ({ context }) => runListMyConnections(context.session.userId));
const listOrg = authedProcedure.handler(async ({ context }) =>
  runListOrgConnections(context.session.organizationId, context.session.memberRole),
);
const disconnect = authedProcedure
  .input(disconnectCallSchema)
  .handler(async ({ input, context }) => runDisconnect(input.consentId, context.session, { organizationOnly: input.organizationOnly }));

const setCodesInConsole = authedProcedure
  .input(setCodesInConsoleInputSchema)
  .handler(async ({ input, context }) => runSetCodesInConsole(input.enabled, context.session));

export const mcpConnectionsRouter = { listMine, listOrg, disconnect, setCodesInConsole };
