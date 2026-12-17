import { z } from "zod";

/**
 * Team chat's counts (docs/plans/team-chat-overview-charts.md): the `teamchat_stats` record the
 * firewall ships, and what the Overview tab reads back. Counts, names and ids only.
 */

const count = z.number().int().min(0).max(1_000_000);
const id = z.string().min(1).max(128);
const name = z.string().max(200);
const iso = z.string().max(40).refine((s) => Number.isFinite(Date.parse(s)), "not a time");

export const teamChatStatsRecordSchema = z.object({
  source: z.literal("teamchat_stats"),
  /** Start of the 5-minute interval, ISO. */
  interval_start: iso,
  channels: z
    .array(
      z.object({
        id,
        name,
        people_msgs: count,
        agent_msgs: count,
        files: count,
        mentions: count,
        answered: count,
        reply_ms_median: z.number().int().min(0).max(24 * 60 * 60_000).nullable(),
        reply_n: count,
      }),
    )
    .max(200),
  pairs: z.array(z.object({ from_vm_id: id, to_vm_id: id, channel_id: id, count })).max(200),
  channel_list: z
    .array(z.object({ id, name, members: count.nullable(), archived: z.boolean(), last_message_at: iso.nullable() }))
    .max(400)
    .optional(),
  people: count.optional(),
});
export type TeamChatStatsRecord = z.infer<typeof teamChatStatsRecordSchema>;

/** The reader's time zone, for "today"; one this runtime does not know counts as UTC. */
export const teamChatOverviewInputSchema = z.object({ timeZone: z.string().max(64).optional() });

export type TeamChatCardView = {
  today: number;
  yesterday: number;
  /** 24 hourly values, oldest first. */
  hourly: number[];
};

export type TeamChatOverviewView = {
  /** The firewall ships counts (its beat says `stats`). False: "Update the firewall". */
  counting: boolean;
  /** A record has arrived; false while the first 5 minutes are not over. */
  reported: boolean;
  /** People in the workspace, from the newest record. */
  people: number | null;
  /** ISO hour starts matching each card's `hourly`. */
  hours: string[];
  messages: TeamChatCardView;
  files: TeamChatCardView;
  /** Today: mentions of agents, how many they answered, and the share per hour (null: no mentions). */
  mentions: { today: number; answered: number; hourly: Array<number | null> };
  /** Median reply time, today (ms), and per hour. */
  replyMs: { today: number | null; hourly: Array<number | null> };
  /** This week: who @mentioned whom, how often, and where most of it happened. */
  pairs: Array<{ fromVmId: string; fromName: string; toVmId: string; toName: string; count: number; channel: string | null }>;
  channels: Array<{ id: string; name: string; members: number | null; archived: boolean; lastMessageAt: string | null; messagesWeek: number }>;
};

/** "4.2 s", "2.5 min", "—". Pure, for the card and its tests. */
export function formatReplyMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${(ms / 60_000).toFixed(1)} min`;
}

/** The share of mentions answered, in percent; null with no mentions. */
export function answeredPct(mentions: number, answered: number): number | null {
  return mentions > 0 ? Math.round((Math.min(answered, mentions) / mentions) * 100) : null;
}

/** "3 people and 2 agents talking"; people unknown (no counts yet): "2 agents in the chat". */
export function teamChatHeadline(people: number | null, agents: number): string {
  const a = `${agents} ${agents === 1 ? "agent" : "agents"}`;
  if (people === null) return `${a} in the chat`;
  return `${people} ${people === 1 ? "person" : "people"} and ${a} talking`;
}

/**
 * An hour with nothing to measure (no mentions, no replies) carries the hour before it, so a quiet
 * night reads as "no change" rather than as 0% answered or 0 s replies. Hours before the first
 * measured one take its value.
 */
export function carryForward(series: ReadonlyArray<number | null>): number[] {
  const first = series.find((v) => v !== null) ?? 0;
  let last = first;
  return series.map((v) => (v === null ? last : (last = v)));
}
