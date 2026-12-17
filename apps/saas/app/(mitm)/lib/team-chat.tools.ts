import { PUBLIC, catalogTool, consolePage, emptyInput, scrubCodes } from "@/lib/tools/catalog-tool";
import { teamChatOverviewInputSchema } from "./team-chat-stats.schema";

/**
 * Team chat: one room on the firewall that every agent and every person in the organization is in
 * (docs/features/team-chat.md). Turning it on needs the firewall's code (change_confirm, area
 * "team_chat"). What is said there stays in the room, never in a tool's answer.
 */
export const tools = [
  catalogTool({
    name: "team_chat_get",
    surfaces: PUBLIC,
    description: "Whether Team chat is on, who is in the room, and a change waiting for its code. Never a message.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: (client, _input, options) => client.teamChat.get(undefined, options),
    select: (r) => scrubCodes(r),
  }),
  catalogTool({
    name: "team_chat_overview",
    surfaces: PUBLIC,
    description: "How much Team chat is used: messages a day and who wrote how many. Never what was said.",
    input: teamChatOverviewInputSchema,
    permission: "viewAgents",
    readOnly: true,
    call: (client, input, options) => client.teamChat.overview(input, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "team_chat_enable",
    surfaces: PUBLIC,
    description: 'Turn Team chat on: every agent and person in the organization joins one room on the firewall. The firewall sends the person a code: change_status with area "team_chat", then change_confirm.',
    input: emptyInput,
    permission: "manageAgents",
    readOnly: false,
    call: (client, _input, options) => client.teamChat.enable(undefined, options),
  }),
  catalogTool({
    name: "team_chat_disable",
    surfaces: PUBLIC,
    description: "Turn Team chat off.",
    input: emptyInput,
    permission: "manageAgents",
    readOnly: false,
    confirm: async () => ({ effect: "Turns Team chat off: the room closes for every agent and person in the organization." }),
    call: (client, _input, options) => client.teamChat.disable(undefined, options),
  }),
  catalogTool({
    name: "team_chat_page",
    surfaces: PUBLIC,
    description: "The Team chat page in the console, where the person opens the room.",
    input: emptyInput,
    permission: "viewAgents",
    readOnly: true,
    call: async () => consolePage("/dashboard/team-chat", "The Team chat page: open the room from there."),
    select: (r) => r,
  }),
];
