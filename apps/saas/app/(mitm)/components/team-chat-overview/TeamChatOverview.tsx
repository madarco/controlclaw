"use client";

import { useCallback, useEffect, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import { Card, CardHead, StatusLine } from "@/app/(dashboard)/components/console-ui";
import type { TeamChatView } from "../../lib/team-chat.schema";
import type { TeamChatOverviewView } from "../../lib/team-chat-stats.schema";
import { TeamChatAgentList } from "../TeamChatCard";
import { AgentHandoffs } from "./AgentHandoffs";
import { NeedsAttention } from "./NeedsAttention";
import { TeamChatCards } from "./TeamChatCards";

/**
 * The counts for the Overview and Channels tabs: read once in the reader's time zone (the server's
 * first paint counts "today" in UTC), then every 5 minutes, as often as the firewall sends them,
 * while one of those tabs is open.
 */
export function useTeamChatOverview({ live, on, initial }: { live: boolean; on: boolean; initial: TeamChatOverviewView | null }) {
  const [data, setData] = useState(initial);
  const load = useCallback(async () => {
    try {
      setData(await orpc.teamChat.overview({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
    } catch (e) {
      console.error("teamChat.overview failed", e);
    }
  }, []);
  useEffect(() => {
    if (!live || !on) return;
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 5 * 60_000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [live, on, load]);
  return data;
}

/**
 * The Team chat page's Overview tab (docs/plans/team-chat-overview-charts.md): four cards with
 * their last 24 hours, the agents that @mention each other, the agents that could not join, and
 * every agent's place in the chat. Counts only: no message text reaches the console.
 */
export function TeamChatOverview({ view, data }: { view: TeamChatView; data: TeamChatOverviewView | null }) {
  if (!view.desired) {
    return (
      <Card className="mt-[18px] p-5" data-testid="team-chat-overview-off">
        <StatusLine tone="neutral" plain>
          {view.canManage
            ? "Team chat is off. Turn it on to start a chat server on your firewall and connect every agent."
            : "Team chat is off. Ask an owner or admin to turn it on."}
        </StatusLine>
      </Card>
    );
  }
  const note = !data
    ? null
    : !data.counting
      ? "Update your firewall to see chat numbers."
      : !data.reported
        ? "The first numbers arrive within 10 minutes of Team chat starting."
        : null;
  return (
    <div className="mt-[18px] flex flex-col gap-[14px]" data-testid="team-chat-overview">
      {note ? (
        <Card className="px-5 py-3.5" data-testid="team-chat-overview-note">
          <StatusLine tone={data?.counting ? "neutral" : "warn"} plain>
            {note}
          </StatusLine>
        </Card>
      ) : null}
      {data?.counting ? <TeamChatCards data={data} /> : null}
      <div className="grid items-start gap-[14px] lg:grid-cols-2">
        {data?.counting ? <AgentHandoffs pairs={data.pairs} /> : null}
        <NeedsAttention agents={view.agents} />
      </div>
      <Card className="overflow-hidden">
        <CardHead title="Agents" sub="Every agent joins #general on its own and answers when someone @mentions it." />
        <div className="p-4 sm:px-5">
          <TeamChatAgentList agents={view.agents} />
        </div>
      </Card>
    </div>
  );
}
