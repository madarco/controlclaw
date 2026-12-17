"use client";

import { Badge, Card } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import type { TeamChatOverviewView } from "../../lib/team-chat-stats.schema";

/**
 * The Channels tab: every channel the firewall reported, read-only. Creating, archiving and
 * notification choices stay in ClickClack ("Open team chat").
 */
export function TeamChatChannels({ channels, empty }: { channels: TeamChatOverviewView["channels"]; empty: string }) {
  if (channels.length === 0) {
    return (
      <Card className="px-5 py-4 text-[13px] text-ink-2" data-testid="team-chat-channels-empty">
        {empty}
      </Card>
    );
  }
  return (
    <Card className="overflow-hidden" data-testid="team-chat-channels">
      <ul className="divide-y divide-line">
        {channels.map((c) => (
          <li key={c.id} className={c.archived ? "flex items-center gap-3 px-4 py-3 opacity-65 sm:px-5" : "flex items-center gap-3 px-4 py-3 sm:px-5"}>
            <span className="grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[8px] bg-bg-2 font-semibold text-ink-2" aria-hidden="true">
              #
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <b className="min-w-0 truncate text-[13.5px] text-ink" title={c.name}>
                  {c.name}
                </b>
                {c.archived ? <Badge>Archived</Badge> : null}
              </div>
              <p className="text-[12.5px] text-ink-2">
                {c.members !== null ? `${c.members} ${c.members === 1 ? "member" : "members"} · ` : null}
                {c.lastMessageAt ? (
                  <>
                    last message <RelativeTime date={c.lastMessageAt} />
                  </>
                ) : (
                  "no messages yet"
                )}
                {c.messagesWeek > 0 ? ` · ${c.messagesWeek.toLocaleString("en-US")} this week` : null}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
