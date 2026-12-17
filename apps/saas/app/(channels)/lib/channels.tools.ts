import { PUBLIC, catalogTool, emptyInput, project, CONSOLE } from "@/lib/tools/catalog-tool";
import {
  listConnectionsSchema,
  addConnectionSchema,
  replaceSecretSchema,
  connectionIdSchema,
  assignSchema,
  unassignSchema,
  approvePairingSchema,
  codeRecipientSchema,
} from "@/app/(channels)/lib/channels.schema";

export const tools = [
  catalogTool({
    name: "channels_list",
    surfaces: PUBLIC,
    description: "Channels list. Returns metadata only.",
    input: listConnectionsSchema,
    permission: "manageChannels",
    readOnly: true,
    call: (client, input, options) => client.channels.listConnections(input, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt type label connections agents assignedVm firewall reachable pairings senderId connectionId pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),
  catalogTool({
    name: "channels_add",
    surfaces: CONSOLE,
    description:
      "Channels add. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: addConnectionSchema,
    permission: "manageChannels",
    readOnly: false,
    call: (client, input, options) => client.channels.add(input, options),
  }),
  catalogTool({
    name: "channels_replace_secret",
    surfaces: CONSOLE,
    description:
      "Channels replace secret. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: replaceSecretSchema,
    permission: "manageChannels",
    readOnly: false,
    call: (client, input, options) => client.channels.replaceSecret(input, options),
  }),
  catalogTool({
    name: "channels_remove",
    surfaces: PUBLIC,
    description:
      "Channels remove. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: connectionIdSchema,
    permission: "manageChannels",
    readOnly: false,
    confirm: async () => ({ effect: "Removes this channel connection. The agents that used it stop receiving and sending messages on it, and its token is deleted from the firewall; adding it back means typing the token again in the console." }),
    call: (client, input, options) => client.channels.remove(input, options),
  }),
  catalogTool({
    name: "channels_assign",
    surfaces: PUBLIC,
    description:
      "Channels assign. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: assignSchema,
    permission: "manageChannels",
    readOnly: false,
    call: (client, input, options) => client.channels.assign(input, options),
  }),
  catalogTool({
    name: "channels_unassign",
    surfaces: PUBLIC,
    description:
      "Channels unassign. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: unassignSchema,
    permission: "manageChannels",
    readOnly: false,
    call: (client, input, options) => client.channels.unassign(input, options),
  }),
  catalogTool({
    name: "channels_approve_pairing",
    surfaces: PUBLIC,
    description:
      "Channels approve pairing. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: approvePairingSchema,
    permission: "manageChannels",
    readOnly: false,
    // Loosening (the person can then talk to the agent, and may get confirmation codes), so an
    // agent only asks; the person approving the card types the code if the firewall sends one.
    agent: {
      target: "vmId",
      self: "request",
      codeArea: "channels",
      what: "Let somebody talk to you: someone who messaged you on a channel and got a pairing code (agent_settings lists your channels and their connectionId)",
      title: (i, t) => `Let ${i.label ?? i.senderId} talk to ${t}`,
    },
    call: (client, input, options) => client.channels.approvePairing(input, options),
  }),
  catalogTool({
    name: "channels_add_code_recipient",
    surfaces: PUBLIC,
    description:
      "Channels add code recipient. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: codeRecipientSchema,
    permission: "manageChannels",
    readOnly: false,
    call: (client, input, options) => client.channels.addCodeRecipient(input, options),
  }),
  catalogTool({
    name: "channels_remove_code_recipient",
    surfaces: PUBLIC,
    description:
      "Channels remove code recipient. If a changeId is returned, poll change_status and ask the human for their confirmation code before change_confirm.",
    input: codeRecipientSchema,
    permission: "manageChannels",
    readOnly: false,
    call: (client, input, options) =>
      client.channels.removeCodeRecipient(input, options),
  }),
  catalogTool({
    name: "channels_list_code_recipients",
    surfaces: PUBLIC,
    description: "Channels list code recipients. Returns metadata only.",
    input: emptyInput,
    permission: "manageChannels",
    readOnly: true,
    call: (client, input, options) => client.channels.codeRecipients(undefined, options),
    select: (result) =>
      project(
        result,
        "id name displayName status state vmId createdAt updatedAt approved allowed connectionId connectionLabel senderId senderLabel type agentName pending recent openChange changeId kind attemptsLeft expiresAt tofu stuck",
      ),
  }),

];
