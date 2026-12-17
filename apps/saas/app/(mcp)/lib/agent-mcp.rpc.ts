import { authedProcedure } from "@/lib/orpc";
import { agentMcpForAgentInputSchema, setAgentMcpInputSchema, setAgentMcpOverrideInputSchema } from "./agent-mcp.schema";
import { runGetAgentMcp, runGetAgentMcpForAgent, runSetAgentMcp, runSetAgentMcpForAgent } from "./agent-mcp.server";

const get = authedProcedure.handler(async ({ context }) => runGetAgentMcp(context.session.organizationId, context.session.memberRole));
const set = authedProcedure
  .input(setAgentMcpInputSchema)
  .handler(async ({ input, context }) => runSetAgentMcp(input.mode, context.session));

const getForAgent = authedProcedure
  .input(agentMcpForAgentInputSchema)
  .handler(async ({ input, context }) => runGetAgentMcpForAgent(context.session.organizationId, input.vmId, context.session.memberRole));
const setForAgent = authedProcedure
  .input(setAgentMcpOverrideInputSchema)
  .handler(async ({ input, context }) => runSetAgentMcpForAgent(input.vmId, input.override, context.session));

export const agentMcpRouter = { get, set, getForAgent, setForAgent };
