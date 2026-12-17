import { z } from "zod";
import { catalogTool, emptyInput, PUBLIC } from "@/lib/tools/catalog-tool";
import { AGENT_MCP_BYOC_LINE, AGENT_MCP_RANK, agentMcpModeSchema, type AgentMcpModeValue } from "./agent-mcp.schema";

/**
 * "Edit ControlClaw settings" for one agent (docs/features/mcp.md, "One agent can be narrowed").
 * It never gives an agent more than the organization's setting.
 */
export const agentToolsModeInput = z.object({ vmId: z.string().min(1), mode: z.enum(["follow", "read", "off"]) });

const MODE_WORDS: Record<AgentMcpModeValue, string> = {
  off: "agents have no ControlClaw tools",
  read: "agents can read their settings and their peers'",
  read_and_request: "agents can read settings and ask for changes, each one a card a person approves",
};

export const tools = [
  catalogTool({
    name: "agent_tools_get",
    surfaces: PUBLIC,
    description: "The organization's \"Agents can edit ControlClaw settings\" switch: off, read, or read_and_request; and how many agents have the tools set up.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.agentMcp.get(undefined, options),
    select: (r) => ({ mode: r.mode, firewallReady: r.firewallReady, agents: r.agents, agentsReady: r.agentsReady, ...(r.byoc ? { byoc: true, note: AGENT_MCP_BYOC_LINE } : {}) }),
  }),
  catalogTool({
    name: "agent_tools_set_org_mode",
    surfaces: PUBLIC,
    description:
      'Set the organization\'s "Agents can edit ControlClaw settings" switch: off, read, or read_and_request. Lowering it takes effect at once. Raising it gives every agent more: call without confirm first, tell the person, then call with confirm: true.',
    input: z.object({ mode: agentMcpModeSchema }),
    permission: "manageAgents",
    confirm: async (client, input, options) => {
      const current = await client.agentMcp.get(undefined, options);
      if (AGENT_MCP_RANK[input.mode] <= AGENT_MCP_RANK[current.mode]) return null;
      return { effect: `Raises the switch from ${current.mode} to ${input.mode}: ${MODE_WORDS[input.mode]}.` };
    },
    call: (client, input, options) => client.agentMcp.set(input, options),
    select: (r) => ({ mode: r.mode }),
  }),
  catalogTool({
    name: "agent_tools_set_mode",
    surfaces: PUBLIC,
    description:
      'Narrow what one agent may do with its ControlClaw tools: "follow" the organization\'s setting, "read" (read only) or "off". It can only narrow: an agent never gets more than the organization allows. Going back to "follow" can give the agent more: call without confirm first, then with confirm: true.',
    input: agentToolsModeInput,
    permission: "manageAgents",
    confirm: async (client, input, options) => {
      if (input.mode !== "follow") return null;
      const current = await client.agentMcp.getForAgent({ vmId: input.vmId }, options);
      if (current.override === null || AGENT_MCP_RANK[current.orgMode] <= AGENT_MCP_RANK[current.override]) return null;
      return { effect: `The agent follows the organization's setting again (${current.orgMode}): ${MODE_WORDS[current.orgMode]}.` };
    },
    call: (client, input, options) => client.agentMcp.setForAgent({ vmId: input.vmId, override: input.mode === "follow" ? null : input.mode }, options),
    select: (r) => r,
  }),
];
