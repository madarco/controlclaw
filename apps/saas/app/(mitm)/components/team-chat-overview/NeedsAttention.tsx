"use client";

import { Card, CardHead } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import type { TeamChatAgentView } from "../../lib/team-chat.schema";
import { AgentMark } from "./AgentHandoffs";

/** Agents that could not join, or are still joining, with the firewall's reason. */
export function NeedsAttention({ agents }: { agents: TeamChatAgentView[] }) {
  const stuck = agents.filter((a) => a.status === "failed" || a.status === "connecting").sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  const joined = agents.filter((a) => a.status === "connected").length;
  return (
    <Card className="overflow-hidden" data-testid="team-chat-attention">
      <CardHead title="Needs attention" />
      {stuck.length === 0 ? (
        <p className="px-5 py-4 text-[13px] text-ink-2" data-testid="team-chat-attention-empty">
          {joined ? `${joined === 1 ? "Your agent is" : `All ${joined} agents are`} in the chat.` : "No agents yet. They join within a minute of Team chat starting."}
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {stuck.map((a) => (
            <li key={a.vmId} className="flex items-start gap-2.5 px-4 py-2.5 sm:px-5">
              <AgentMark name={a.name} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-ink" title={a.name}>
                  {a.name} {a.status === "failed" ? "couldn’t join" : "is still joining"}
                </div>
                <div className="text-[12.5px] break-words text-ink-2">
                  {a.error ?? (
                    <>
                      Started <RelativeTime date={a.at} />
                    </>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
