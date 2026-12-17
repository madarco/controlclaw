"use client";

import Link from "next/link";
import { MessagesSquare } from "lucide-react";
import { StatusPill } from "@/app/(dashboard)/components/StatusPill";
import { TEAM_CHAT_AGENT_LABEL, teamChatAgentTone, type TeamChatAgentView } from "../lib/team-chat.schema";
import type { TeamChatAgentStatus } from "@/lib/db/schema/mitm";

/** The agents in Team chat and how each is doing. */
export function TeamChatAgentList({ agents }: { agents: TeamChatAgentView[] }) {
  if (agents.length === 0) {
    return (
      <p className="text-[13px] text-ink-2" data-testid="team-chat-agents-empty">
        No agents in Team chat yet. They join within a minute of it starting.
      </p>
    );
  }
  return (
    <ul className="divide-y divide-line rounded-[10px] border border-line" data-testid="team-chat-agents">
      {agents.map((a) => (
        <li key={a.vmId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5">
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink" title={a.name}>
            {a.name}
          </span>
          <StatusPill tone={teamChatAgentTone(a.status)} className="text-xs">
            {TEAM_CHAT_AGENT_LABEL[a.status]}
          </StatusPill>
          {a.error ? <p className="w-full text-[12.5px] break-words text-ink-2">{a.error}</p> : null}
        </li>
      ))}
    </ul>
  );
}

/** The read-only Team chat row on an agent's Channels page. */
export function TeamChatChannelCard({ status, error }: { status: TeamChatAgentStatus | null; error: string | null }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-sm" data-testid="channel-card-team-chat">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-ink">
          <MessagesSquare className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-ink">Team chat · automatic</div>
          <div className="mt-0.5 text-xs text-ink-2">It answers in #general when someone @mentions it.</div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <StatusPill tone={teamChatAgentTone(status)} data-testid="channel-status-team-chat">
          {status ? TEAM_CHAT_AGENT_LABEL[status] : "Joining"}
        </StatusPill>
        <Link href="/dashboard/team-chat" className="font-medium text-ink-2 underline underline-offset-4">
          Open team chat
        </Link>
      </div>
      {error ? <p className="text-[12.5px] break-words text-ink-2">{error}</p> : null}
    </div>
  );
}
