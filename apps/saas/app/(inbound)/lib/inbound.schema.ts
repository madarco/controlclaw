import { z } from "zod";

export const channelKeySchema = z.enum(["web", "telegram", "whatsapp", "slack", "email", "api"]);

export type ChannelKey = z.infer<typeof channelKeySchema>;

export type BuiltinChannel = {
  key: ChannelKey;
  name: string;
  letter: string;
  color: string;
  defaultSub: string;
  defaultDesc: string;
};

// Display metadata for the 6 built-in inbound channels. Strings copied verbatim
// from theme/dash/dashboard-data.jsx so the UI matches the design source.
export const BUILTIN_CHANNELS: readonly BuiltinChannel[] = [
  {
    key: "web",
    name: "Web embed",
    letter: "◐",
    color: "linear-gradient(140deg, oklch(0.6 0.18 265), oklch(0.4 0.17 265))",
    defaultSub: "Not connected",
    defaultDesc: "Chat widget on your site. Public traffic; the firewall scans every message.",
  },
  {
    key: "telegram",
    name: "Telegram",
    letter: "✈",
    color: "linear-gradient(140deg, #37aee2, #1e88c7)",
    defaultSub: "Not connected",
    defaultDesc: "Direct messages and group mentions routed through the firewall.",
  },
  {
    key: "whatsapp",
    name: "WhatsApp",
    letter: "✆",
    color: "linear-gradient(140deg, #25d366, #128c4b)",
    defaultSub: "Not connected",
    defaultDesc: "Business number connected via the WhatsApp Cloud API.",
  },
  {
    key: "slack",
    name: "Slack",
    letter: "#",
    color: "linear-gradient(140deg, #611f69, #4a154b)",
    defaultSub: "Not connected",
    defaultDesc: "Internal workspace agent: mentions, direct messages and slash commands.",
  },
  {
    key: "email",
    name: "Email",
    letter: "@",
    color: "linear-gradient(140deg, oklch(0.7 0.13 60), oklch(0.55 0.14 45))",
    defaultSub: "Not connected",
    defaultDesc: "Inbound mailbox. Each thread becomes a conversation, and the agent drafts replies.",
  },
  {
    key: "api",
    name: "REST API",
    letter: "{}",
    color: "linear-gradient(140deg, #1f2937, #0d1117)",
    defaultSub: "Not connected",
    defaultDesc: "Programmatic access for your own apps and other AI agents.",
  },
] as const;

export const inboundChannelItemSchema = z.object({
  key: channelKeySchema,
  name: z.string(),
  letter: z.string(),
  color: z.string(),
  sub: z.string(),
  desc: z.string(),
  enabled: z.boolean(),
  updatedAt: z.string().nullable(),
});

export const listInboundChannelsOutputSchema = z.array(inboundChannelItemSchema);

export const setInboundChannelEnabledInputSchema = z.object({
  key: channelKeySchema,
  enabled: z.boolean(),
});

export type InboundChannelListItem = z.infer<typeof inboundChannelItemSchema>;
export type SetInboundChannelEnabledInput = z.infer<typeof setInboundChannelEnabledInputSchema>;
