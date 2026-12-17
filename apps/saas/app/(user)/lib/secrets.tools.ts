import { CONSOLE, PUBLIC, catalogTool, emptyInput } from "@/lib/tools/catalog-tool";
import { secretInput, secretChangeId, secretConfirm } from "./secrets.schema";
export const tools = [
  catalogTool({
    name: "secrets_list",
    surfaces: PUBLIC,
    description:
      "Read names, destination rules and assigned agents from the firewall. Never returns values or previews.",
    input: emptyInput,
    permission: "manageSecretsPage",
    readOnly: true,
    call: (client, _, options) => client.secrets.list(undefined, options),
    select: (result) => result,
  }),
  catalogTool({
    name: "secrets_create",
    surfaces: CONSOLE,
    description:
      "Create a firewall-held secret. Returns changeId; poll secrets_status and ask the human for the six-digit confirmation code before secrets_confirm.",
    input: secretInput.options[0].omit({ action: true }),
    permission: "manageSecretsPage",
    call: (client, input, options) =>
      client.secrets.change({ ...input, action: "create" }, options),
  }),
  catalogTool({
    name: "secrets_update",
    surfaces: PUBLIC,
    description:
      'Edit allowed hosts, locations and agent assignments. Broader access needs the code the firewall sends the person: poll change_status with area "secrets", then change_confirm; narrowing does not.',
    input: secretInput.options[1].omit({ action: true }),
    permission: "manageSecretsPage",
    call: (client, input, options) =>
      client.secrets.change({ ...input, action: "update" }, options),
  }),
  catalogTool({
    name: "secrets_replace",
    surfaces: CONSOLE,
    description:
      "Replace a value without reading the old value. Returns changeId requiring the human's six-digit code. Poll secrets_status, then secrets_confirm.",
    input: secretInput.options[2].omit({ action: true }),
    permission: "manageSecretsPage",
    call: (client, input, options) =>
      client.secrets.change({ ...input, action: "replace" }, options),
  }),
  catalogTool({
    name: "secrets_delete",
    surfaces: PUBLIC,
    description:
      'Delete a firewall-held secret and revoke assignments. No confirmation code required. Poll change_status with area "secrets".',
    input: secretInput.options[3].omit({ action: true }),
    permission: "manageSecretsPage",
    confirm: async (_client, input) => ({ effect: `Deletes the secret ${input.name} from the firewall. Agents that used it lose it at once, and adding it back means typing the value again in the console.` }),
    call: (client, input, options) =>
      client.secrets.change({ ...input, action: "delete" }, options),
  }),
  catalogTool({
    name: "secrets_status",
    surfaces: CONSOLE,
    description:
      "Poll a secrets change. Returns metadata and confirmation status only.",
    input: secretChangeId,
    permission: "manageSecretsPage",
    readOnly: true,
    call: (client, input, options) => client.secrets.status(input, options),
    select: (result) => result,
  }),
  catalogTool({
    name: "secrets_confirm",
    surfaces: CONSOLE,
    description:
      "Confirm with the six-digit code supplied by the human. Never guess codes. (Over the MCP server, codes go through change_confirm with area \"secrets\", which an organization can keep in the console.)",
    input: secretConfirm,
    permission: "manageSecretsPage",
    call: (client, input, options) => client.secrets.confirm(input, options),
  }),
  catalogTool({
    name: "secrets_cancel",
    surfaces: CONSOLE,
    description: "Cancel a pending secrets change.",
    input: secretChangeId,
    permission: "manageSecretsPage",
    call: (client, input, options) => client.secrets.cancel(input, options),
  }),

];
