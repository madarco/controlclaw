"use client";

import { Card, CardHead } from "@/app/(dashboard)/components/console-ui";
import { Avatar } from "@/app/(dashboard)/components/people";
import type { TeamChatOverviewView } from "../../lib/team-chat-stats.schema";

/** An agent's mark: an avatar with squarer corners than a person's, as in the chat. */
export function AgentMark({ name, size = 24 }: { name: string; size?: number }) {
  return <Avatar name={name} size={size} className="rounded-[30%]" />;
}

/** "Agents helping agents": who @mentioned whom this week, how often, and in which channel most. */
export function AgentHandoffs({ pairs }: { pairs: TeamChatOverviewView["pairs"] }) {
  const max = Math.max(1, ...pairs.map((p) => p.count));
  return (
    <Card className="overflow-hidden" data-testid="team-chat-handoffs">
      <CardHead title="Agents helping agents" sub="Agents read each other only when one @mentions another." right={<span className="text-[12.5px] text-ink-2">this week</span>} />
      {pairs.length === 0 ? (
        <p className="px-5 py-4 text-[13px] text-ink-2" data-testid="team-chat-handoffs-empty">
          No agent has @mentioned another this week.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {pairs.map((p) => (
            <li key={`${p.fromVmId} ${p.toVmId}`} className="flex items-center gap-2.5 px-4 py-2.5 sm:px-5">
              <AgentMark name={p.fromName} />
              <span className="relative mt-3 h-1.5 w-[56px] shrink-0 rounded-full bg-muted-2 sm:w-[70px]" aria-hidden="true">
                <span className="block h-full rounded-full bg-brand" style={{ width: `${(p.count / max) * 100}%` }} />
                <b className="absolute -top-[15px] left-1/2 -translate-x-1/2 text-[10.5px] text-brand-soft-fg tabular-nums">{p.count}×</b>
              </span>
              <AgentMark name={p.toName} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-ink" title={`${p.fromName} → ${p.toName}`}>
                  {p.fromName} → {p.toName}
                </div>
                <div className="truncate text-[12.5px] text-ink-2">
                  <span className="sr-only">{p.count} times, </span>
                  {p.channel ? `mostly in #${p.channel}` : "in a channel since deleted"}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
