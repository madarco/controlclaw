"use client";

import { ChannelsPanel as SharedChannelsPanel, type ChannelsPanelProps } from "@controlclaw/console-ui/firewall/channels";
import { TeamChatChannelCard } from "@/app/(mitm)/components/TeamChatCard";

export type { ChannelsPanelProps };

/** The shared Channels panel with the console's Team chat card, which every agent is in. */
export function ChannelsPanel(props: Omit<ChannelsPanelProps, "afterCards">) {
  return (
    <SharedChannelsPanel
      {...props}
      afterCards={(view) => (view.teamChat ? <TeamChatChannelCard status={view.teamChat.status} error={view.teamChat.error} /> : null)}
    />
  );
}
