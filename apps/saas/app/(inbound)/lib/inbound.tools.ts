import { PUBLIC, catalogTool, emptyInput } from "@/lib/tools/catalog-tool";
import { setInboundChannelEnabledInputSchema } from "./inbound.schema";

/** Which ways in the organization's agents accept messages on (web, Telegram, WhatsApp, Slack, email, API). */
export const tools = [
  catalogTool({
    name: "inbound_channels_list",
    surfaces: PUBLIC,
    description: "The ways in the agents accept messages on, and whether each is on.",
    input: emptyInput,
    permission: "manageInboundChannels",
    readOnly: true,
    call: (client, _input, options) => client.inbound.listInboundChannels(undefined, options),
    select: (r) => r,
  }),
  catalogTool({
    name: "inbound_channels_set",
    surfaces: PUBLIC,
    description: "Turn one way in on or off for the organization's agents.",
    input: setInboundChannelEnabledInputSchema,
    permission: "manageInboundChannels",
    readOnly: false,
    confirm: async (_client, input) => (input.enabled ? null : { effect: `Turns ${input.key} off: the agents stop accepting messages that way until it is turned on again.` }),
    call: (client, input, options) => client.inbound.setInboundChannelEnabled(input, options),
    select: (r) => r,
  }),
];
