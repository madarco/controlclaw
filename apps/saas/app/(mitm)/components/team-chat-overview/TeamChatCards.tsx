"use client";

import { SparkStatCard } from "@/app/(dashboard)/components/charts";
import { answeredPct, carryForward, formatReplyMs, type TeamChatOverviewView } from "../../lib/team-chat-stats.schema";

/**
 * The four numbers on Team chat's Overview, each with its last 24 hours: messages today, the
 * share of @mentions an agent answered within 5 minutes, how fast agents answer, files shared.
 */
export function TeamChatCards({ data }: { data: TeamChatOverviewView }) {
  const pct = answeredPct(data.mentions.today, data.mentions.answered);
  return (
    <div className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 lg:grid-cols-4" data-testid="team-chat-cards">
      <SparkStatCard
        label="Messages today"
        series={data.messages.hourly}
        hours={data.hours}
        today={data.messages.today}
        yesterday={data.messages.yesterday}
        data-testid="team-chat-card-messages"
      />
      <SparkStatCard
        label="Mentions answered"
        value={pct === null ? "—" : `${pct}%`}
        unit="%"
        series={carryForward(data.mentions.hourly)}
        hours={data.hours}
        tone="allow"
        data-testid="team-chat-card-answered"
      />
      <SparkStatCard
        label="Agent reply time"
        value={formatReplyMs(data.replyMs.today)}
        unit=" s"
        series={carryForward(data.replyMs.hourly).map((v) => v / 1000)}
        hours={data.hours}
        format={(n) => n.toFixed(n < 10 ? 1 : 0)}
        tone="muted"
        data-testid="team-chat-card-reply"
      />
      <SparkStatCard
        label="Files shared"
        series={data.files.hourly}
        hours={data.hours}
        today={data.files.today}
        yesterday={data.files.yesterday}
        data-testid="team-chat-card-files"
      />
    </div>
  );
}
