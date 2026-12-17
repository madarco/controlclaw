import { z } from "zod";
import { PUBLIC, catalogTool, consolePage, emptyInput, project } from "@/lib/tools/catalog-tool";
import { hostOf } from "./mcp-host";
import { addMcpServerBase, assignMcpServerSchema, mcpServerIdSchema, mcpServerNameSchema, mcpServerUrlSchema } from "./mcp-servers.schema";

/**
 * The organization's MCP servers as tools (docs/plans/mcp-servers.md). Every change goes to the
 * firewall and may wait for its code: a tool that starts one returns a changeId, change_status with
 * area "mcp_servers" says where it is, change_confirm takes the code.
 *
 * A key is never taken here: a header server is added in the console, where the key goes straight
 * into the firewall's command instead of an MCP client's history. OAuth needs no secret from the
 * caller when the server lets the firewall register itself.
 */

const NEEDS_CODE = ' If a changeId is returned, poll change_status with area "mcp_servers" and ask the human for their confirmation code before change_confirm.';

/** What an MCP tool may add: no header key. */
const addInput = addMcpServerBase.omit({ headerName: true, headerValue: true, clientId: true, clientSecret: true }).extend({ auth: z.enum(["none", "oauth"]) });

export const tools = [
  catalogTool({
    name: "mcp_servers_list",
    surfaces: PUBLIC,
    description: "The organization's MCP servers: name, address, how the firewall signs in, state, the agents that have each, and how many tools each lists. Never a key or a token.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, _input, options) => client.mcpServers.list(undefined, options),
    select: (r) => ({
      servers: r.servers.map((s) => ({ id: s.id, name: s.name, url: s.url, auth: s.auth, headerName: s.headerName, state: s.state, lastError: s.lastError, tools: s.tools.length, agents: s.agents.map((a) => ({ vmId: a.vmId, name: a.name, state: a.state })) })),
      agents: project(r.agents, "vmId name displayName status"),
      pending: r.pending ? project(r.pending, "id kind summary status sentVia attemptsLeft expiresAt") : null,
      firewall: r.firewall,
    }),
  }),
  catalogTool({
    name: "mcp_servers_tools",
    surfaces: PUBLIC,
    description: "One MCP server's tools as the firewall last read them: name, title, description and annotations (readOnlyHint, destructiveHint). Metadata only.",
    input: mcpServerIdSchema,
    permission: "manageIntegrations",
    readOnly: true,
    call: async (client, input, options) => {
      const { servers } = await client.mcpServers.list(undefined, options);
      const s = servers.find((x) => x.id === input.serverId);
      if (!s) throw new Error("No MCP server with that id in this organization.");
      return { name: s.name, toolsAt: s.toolsAt, tools: s.tools };
    },
    select: (r) => r,
  }),
  catalogTool({
    name: "mcp_servers_add",
    surfaces: PUBLIC,
    description:
      'Add a remote MCP server for the organization: a name (it becomes the server\'s name in the agents\' config), its https address, and auth "none" or "oauth" (the firewall signs in; for OAuth, change_status with openAuthorization gives the sign-in link the human opens). A server that takes a key in a header is added in the console (mcp_servers_page), so the key never passes through here. vmIds gives it to agents at once.' +
      NEEDS_CODE,
    input: addInput,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.mcpServers.add({ ...input, vmIds: input.vmIds ?? [] }, options),
  }),
  catalogTool({
    name: "mcp_servers_remove",
    surfaces: PUBLIC,
    description: "Remove one of the organization's MCP servers: the firewall deletes its key or sign-in, and every agent that had it loses its tools." + NEEDS_CODE,
    input: mcpServerIdSchema,
    permission: "manageIntegrations",
    readOnly: false,
    confirm: async () => ({ effect: "Removes this MCP server. The agents that had it lose its tools, and its key or sign-in is deleted from the firewall." }),
    call: (client, input, options) => client.mcpServers.remove(input, options),
  }),
  catalogTool({
    name: "mcp_servers_assign",
    surfaces: PUBLIC,
    description: "Give an agent one of the organization's MCP servers (on: true) or take it away (on: false)." + NEEDS_CODE,
    input: assignMcpServerSchema,
    permission: "manageIntegrations",
    readOnly: false,
    agent: {
      target: "vmId",
      self: "request",
      codeArea: "mcp_servers",
      what: "Give an agent one of the organization's MCP servers (on: true) or take it away (on: false); agent_settings lists them by serverId",
      // `serverName` is put in by the card's preparation (`agent-catalog.server.ts`), read from the organization's own row.
      title: (i, t) => {
        const name = (i as { serverName?: unknown }).serverName;
        const server = typeof name === "string" ? `the MCP server ${name}` : "an MCP server";
        return i.on ? `Give ${t} ${server}` : `Take ${server} away from ${t}`;
      },
    },
    call: (client, input, options) => client.mcpServers.assign(input, options),
  }),
  catalogTool({
    name: "mcp_servers_add_for_agent",
    surfaces: PUBLIC,
    description:
      'Add a remote MCP server for the organization and give it to one agent: a name, its https address, and auth "none" or "oauth". One that takes a key in a header is added in the console (mcp_servers_page).' +
      NEEDS_CODE,
    input: z.object({ name: mcpServerNameSchema, url: mcpServerUrlSchema, auth: z.enum(["none", "oauth"]), vmId: z.string().min(1) }),
    permission: "manageIntegrations",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "mcp_servers", what: "Add a remote MCP server (one with no key) for the organization and give it to an agent", title: (i, t) => `Add the MCP server ${i.name} (${hostOf(i.url)}) for ${t}` },
    call: (client, input, options) => client.mcpServers.add({ name: input.name, url: input.url, auth: input.auth, vmIds: [input.vmId] }, options),
  }),
  catalogTool({
    name: "mcp_servers_reconnect",
    surfaces: PUBLIC,
    description:
      'Sign the firewall in to an OAuth MCP server again (its sign-in ended). change_status with area "mcp_servers" and openAuthorization gives the link the human opens.' + NEEDS_CODE,
    input: mcpServerIdSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.mcpServers.reconnect(input, options),
  }),
  catalogTool({
    name: "mcp_servers_sync",
    surfaces: PUBLIC,
    description: "Have the firewall send its own list of the organization's MCP servers, so the console catches up (a server a template gave, a sign-in that ended). Needs no code; read mcp_servers_list a few seconds later.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, _input, options) => client.mcpServers.read(undefined, options),
  }),
  catalogTool({
    name: "mcp_servers_refresh_tools",
    surfaces: PUBLIC,
    description: "Have the firewall read an MCP server's tool list again (after the server added or changed tools). Needs no code.",
    input: mcpServerIdSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.mcpServers.refreshTools(input, options),
  }),
  catalogTool({
    name: "mcp_servers_page",
    surfaces: PUBLIC,
    description: "The console page where the person adds MCP servers (also with a key in a header) and gives them to agents.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: async () => consolePage("/dashboard/integrations?source=mcp", "MCP servers on the Integrations page."),
    select: (r) => r,
  }),
];
