import { z } from "zod";

export const agentMcpModeSchema = z.enum(["off", "read", "read_and_request"]);
export type AgentMcpModeValue = z.infer<typeof agentMcpModeSchema>;
export const setAgentMcpInputSchema = z.object({ mode: agentMcpModeSchema });

/** Where the organization's setting lives: "Agents can edit ControlClaw settings" on the Firewall page. */
export const AGENT_MCP_HREF = "/dashboard/firewall#agent-settings";

/** One agent's own setting: follow the organization (null), or narrow it. */
export const agentMcpOverrideSchema = z.enum(["off", "read"]).nullable();
export const setAgentMcpOverrideInputSchema = z.object({ vmId: z.string().min(1), override: agentMcpOverrideSchema });
export const agentMcpForAgentInputSchema = z.object({ vmId: z.string().min(1) });

/** How much each mode lets an agent do, for "is this raising it" checks. */
export const AGENT_MCP_RANK: Record<AgentMcpModeValue, number> = { off: 0, read: 1, read_and_request: 2 };
/** What an agent actually gets: the organization's setting, narrowed by its own. */
export function effectiveAgentMcp(org: AgentMcpModeValue, override: "off" | "read" | null): AgentMcpModeValue {
  if (!override) return org;
  return AGENT_MCP_RANK[override] < AGENT_MCP_RANK[org] ? override : org;
}

export type AgentMcpForAgentView = {
  orgMode: AgentMcpModeValue;
  override: "off" | "read" | null;
  effective: AgentMcpModeValue;
  canManage: boolean;
  /** The agent reports the ControlClaw tools entry in its OpenClaw config (`console_mcp`). */
  configured: boolean;
  firewallReady: boolean | null;
  /** An agent the organization runs (BYOC): its vm-agent and firewall carry no such tools, whatever their release. */
  byoc?: boolean;
};

/** The Firewall page section: the switch, and whether the boxes can use it yet. */
export type AgentMcpView = {
  mode: AgentMcpModeValue;
  canManage: boolean;
  /** Null with no firewall yet; false until it reports the gate (`controlplane_mcp`). */
  firewallReady: boolean | null;
  agents: number;
  /** Agents that report `console_mcp`: the ControlClaw tools entry is in their OpenClaw config. */
  agentsReady: number;
  /** A firewall the organization runs (BYOC): it carries no such tools, whatever its release, so no update is asked for. */
  byoc?: boolean;
};

/** Why a machine the organization runs has no ControlClaw tools, said instead of "needs an update". */
export const AGENT_MCP_BYOC_LINE = "Machines you run do not have these tools: the firewall and agent ControlClaw installs there do not carry them. An update does not add them.";
