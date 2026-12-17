import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  addCredentialSchema,
  credentialIdSchema,
  checkCredentialSchema,
  bindSchema,
  unbindSchema,
} from "@/app/(llm)/lib/llm.schema";
import { addWebSearchKeySchema } from "@/app/(web-search)/lib/web-search.schema";

export const tools = [
  catalogTool({
    name: "models_list_credentials",
    surfaces: PUBLIC,
    description: "Models list credentials. Returns metadata only.",
    input: emptyInput,
    permission: "manageLlm",
    readOnly: true,
    call: (client, input, options) => client.llm.listProviders(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt providers credential credentials provider kinds kind primary fallback label isDefault mode agents firewall reachable pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "models_add_credential",
    surfaces: CONSOLE,
    description:
      "Models add credential. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: addCredentialSchema,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.llm.addCredential(input, options),
  }),
  catalogTool({
    name: "models_remove_credential",
    surfaces: PUBLIC,
    description:
      "Models remove credential. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: credentialIdSchema,
    permission: "manageLlm",
    readOnly: false,
    confirm: async () => ({ effect: "Removes this model provider key from the firewall. Agents that use one of its models stop answering until they are given another model; adding it back means typing the key again in the console." }),
    call: (client, input, options) => client.llm.removeCredential(input, options),
  }),
  catalogTool({
    name: "models_check_credential",
    surfaces: PUBLIC,
    description:
      "Check one model provider key or sign-in now: the firewall tries it at the provider (a ChatGPT sign-in is refreshed) and says what the provider answered. Never returns the key. The first call answers state \"pending\" with a commandId; call again with that commandId every few seconds until state is \"done\", then read line.text.",
    input: checkCredentialSchema,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.llm.checkCredential(input, options),
  }),
  catalogTool({
    name: "models_set_default",
    surfaces: PUBLIC,
    description:
      "Models set default. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: credentialIdSchema,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.llm.setDefault(input, options),
  }),
  catalogTool({
    name: "models_bind_agent",
    surfaces: PUBLIC,
    description:
      "Models bind agent. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: bindSchema,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.llm.bindModel(input, options),
  }),
  catalogTool({
    name: "models_unbind_agent",
    surfaces: PUBLIC,
    description:
      "Models unbind agent. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: unbindSchema,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.llm.unbind(input, options),
  }),
  catalogTool({
    name: "models_enable_included",
    surfaces: PUBLIC,
    description:
      "Models enable included. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.llm.enableIncluded(undefined, options),
  }),
  catalogTool({
    name: "web_search_status",
    surfaces: PUBLIC,
    description: "Web search status. Returns metadata only.",
    input: emptyInput,
    permission: "manageLlm",
    readOnly: true,
    call: (client, input, options) => client.webSearch.get(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt providers credential defaultProvider agents provider connected configured firewall reachable pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "web_search_add_key",
    surfaces: CONSOLE,
    description:
      "Web search add key. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: addWebSearchKeySchema,
    permission: "manageLlm",
    readOnly: false,
    call: (client, input, options) => client.webSearch.addKey(input, options),
  }),
  catalogTool({
    name: "web_search_remove_key",
    surfaces: PUBLIC,
    description:
      "Web search remove key. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: emptyInput,
    permission: "manageLlm",
    readOnly: false,
    confirm: async () => ({ effect: "Removes the web search key. Agents can no longer search the web until a key is added again in the console." }),
    call: (client, input, options) => client.webSearch.removeKey(undefined, options),
  }),

];
