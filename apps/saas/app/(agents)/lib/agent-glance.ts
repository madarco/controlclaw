import type { AgentChannelType } from "@/lib/db/schema/channels";

/** What a channel is called on a card. Kept next to the glance so every card agrees. */
export const CHANNEL_LABEL: Record<AgentChannelType, string> = {
  telegram: "Telegram",
  slack: "Slack",
  whatsapp: "WhatsApp",
};

/**
 * The agent card's one line of substance: what it answers with, and where people reach it.
 * "Web chat only" is the truth when no channel is connected, not an absence. "Applying model…" is a
 * model the box has not taken yet while the control plane is still sending it.
 */
export function glanceLine(model: string | null, channels: readonly string[], modelApplying = false): string {
  const where = channels.length
    ? channels.map((c) => CHANNEL_LABEL[c as AgentChannelType] ?? c).join(" · ")
    : "Web chat only";
  return `${model ?? (modelApplying ? "Applying model…" : "No model yet")} · ${where}`;
}
