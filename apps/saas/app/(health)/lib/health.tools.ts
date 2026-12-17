import { PUBLIC, catalogTool, project, scrubCodes } from "@/lib/tools/catalog-tool";
import { healthStepSchema, healthVmSchema } from "./health.schema";
import { agentStatsInputSchema } from "./agent-stats";

/**
 * An agent's health check and Home tab (docs/features/health-check.md, docs/features/agent-stats.md):
 * metadata only, as the console shows it. Run titles, never what a person wrote.
 */
export const tools = [
  catalogTool({
    name: "agent_health",
    surfaces: PUBLIC,
    description: "An agent's health check: each step (firewall, the agent through the firewall, the agent from the console, OpenClaw, its model, its channels...), whether it passed, and the fix offered.",
    input: healthVmSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.health.agent(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "agent_health_step",
    surfaces: PUBLIC,
    description: "Run one step of an agent's health check again and read its answer (for firewall-agent, pass back the commandId from the first call). The model step asks the model, which spends a few tokens.",
    input: healthStepSchema,
    permission: "manageAgents",
    // Asks the firewall or the model: not for a read-only connection.
    readOnly: false,
    call: (client, input, options) => client.health.step(input, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "agent_resources",
    surfaces: PUBLIC,
    description: "An agent's CPU, memory and disk now.",
    input: healthVmSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.health.resources(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agent_resource_history",
    surfaces: PUBLIC,
    description: "An agent's CPU and memory over the last 24 hours, one sample a minute, with gaps where it did not report.",
    input: healthVmSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.health.resourceHistory(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agent_stats",
    surfaces: PUBLIC,
    description: "An agent's Home tab numbers for today: requests, blocked, runs, and the like (timeZone sets when today starts).",
    input: agentStatsInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.agentStats.cards(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agent_timeline",
    surfaces: PUBLIC,
    description: "An agent's last 12 hours: its runs by kind and title (titles for owners and admins only), and its scheduled runs.",
    input: agentStatsInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.agentStats.timeline(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "agent_doing_now",
    surfaces: PUBLIC,
    description: "What an agent is doing right now: idle, or working since when, on which channel, its steps by name, and whether it waits for an approval. Never the request a person sent it, or who sent it.",
    input: agentStatsInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.agentStats.now(input, options),
    // Without `request` and `sender`: what a person wrote, and who, stay in the console's live view.
    select: (r) => project(r, "state checkedAt startedAt channel steps name status waitingApproval"),
  }),
  catalogTool({
    name: "agent_last_actions",
    surfaces: PUBLIC,
    description: "An agent's last actions: what kind each was, its one-line title and when.",
    input: agentStatsInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.agentStats.lastActions(input, options),
    select: (r) => project(r, "kind at what host verdict requestId"),
  }),
];
