import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  searchCatalogSchema,
  setupSchema,
  connectSchema,
  replaceSchema,
  connectionIdSchema,
  assignSchema,
  oauthConnectSchema,
} from "@/app/(integrations)/lib/connectors.schema";

export const tools = [
  catalogTool({
    name: "integrations_list",
    surfaces: PUBLIC,
    description: "Integrations list. Returns metadata only.",
    input: emptyInput,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, input, options) => client.integrations.list(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt service serviceName authType label accountLabel connections agents firewall reachable supported pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "integrations_search",
    surfaces: PUBLIC,
    description: "Integrations search. Returns metadata only.",
    input: searchCatalogSchema,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, input, options) => client.integrations.search(input, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt results providers items total service category description authTypes",
      ),
  }),
  catalogTool({
    name: "integrations_setup",
    surfaces: PUBLIC,
    description: "Integrations setup. Returns metadata only.",
    input: setupSchema,
    permission: "manageIntegrations",
    readOnly: true,
    call: (client, input, options) => client.integrations.getSetup(input, options),
    select: (result) =>
      project(
        result,
        "service serviceName auth type fields clientFields authorizationOptions id inputType defaultSelected risk requires scopes key name label required secret description options value oauthClient configured expectedRedirectUri missingFields",
      ),
  }),
  catalogTool({
    name: "integrations_connect",
    surfaces: CONSOLE,
    description:
      "Integrations connect. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.integrations.connect(input, options),
  }),
  catalogTool({
    name: "integrations_replace",
    surfaces: CONSOLE,
    description:
      "Integrations replace. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: replaceSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.integrations.replace(input, options),
  }),
  catalogTool({
    name: "integrations_remove",
    surfaces: PUBLIC,
    description:
      "Integrations remove. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectionIdSchema,
    permission: "manageIntegrations",
    readOnly: false,
    confirm: async () => ({ effect: "Removes this app integration. The agents that used it lose its tools, and its key or sign-in is deleted from the firewall; connecting it again is done in the console." }),
    call: (client, input, options) => client.integrations.remove(input, options),
  }),
  catalogTool({
    name: "integrations_assign",
    surfaces: PUBLIC,
    description:
      "Integrations assign. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: assignSchema,
    permission: "manageIntegrations",
    readOnly: false,
    agent: { target: "vmId", self: "request", codeArea: "integrations", what: "Give an agent one of the organization's app integrations (on: true) or take it away (on: false); agent_settings lists the connection ids", title: (i, t) => (i.on ? `Give ${t} an app integration` : `Take an app integration away from ${t}`) },
    call: (client, input, options) => client.integrations.assign(input, options),
  }),
  catalogTool({
    name: "integrations_oauth_connect",
    surfaces: CONSOLE,
    description:
      "Integrations oauth connect. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: oauthConnectSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.integrations.oauthConnect(input, options),
  }),
  catalogTool({
    name: "integrations_oauth_reconnect",
    surfaces: PUBLIC,
    description:
      "Integrations oauth reconnect. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectionIdSchema,
    permission: "manageIntegrations",
    readOnly: false,
    call: (client, input, options) => client.integrations.oauthReconnect(input, options),
  }),

];
