import "server-only";
import { and, eq, lt, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { teamChat } from "@/lib/db/schema/mitm";
import { teamChatChannel, teamChatPair, teamChatStat } from "@/lib/db/schema/team-chat-stats";
import type { ActivitySink } from "@/app/(vm)/lib/activity-sinks";
import { teamChatStatsRecordSchema, type TeamChatStatsRecord } from "./team-chat-stats.schema";

/**
 * `teamchat_stats` from the firewall (rust/bins/mitm-agent/src/integrations/teamchat/stats.rs), into
 * `team_chat_stat`, `team_chat_pair` and `team_chat_channel`. Idempotent: the counts are keyed by
 * interval and channel (`ON CONFLICT DO NOTHING`), and the channel list only moves forward
 * (`reported_at`), so a resent batch changes nothing.
 */
const INSERT_ROWS = 2_000;

export async function writeTeamChatStats(records: TeamChatStatsRecord[], organizationId: string, now: Date): Promise<number> {
  if (!records.length) return 0;
  const stats = records.flatMap((r) =>
    r.channels.map((c) => ({
      organizationId,
      intervalStart: new Date(r.interval_start),
      channelId: c.id,
      channelName: c.name,
      peopleMsgs: c.people_msgs,
      agentMsgs: c.agent_msgs,
      files: c.files,
      mentions: c.mentions,
      answered: Math.min(c.answered, c.mentions),
      replyMsMedian: c.reply_ms_median,
      replyN: c.reply_n,
    })),
  );
  const pairs = records.flatMap((r) =>
    r.pairs.map((p) => ({ organizationId, intervalStart: new Date(r.interval_start), fromVmId: p.from_vm_id, toVmId: p.to_vm_id, channelId: p.channel_id, count: p.count })),
  );
  // In slices: a catch-up batch can hold tens of thousands of rows, past Postgres's 65,535 parameters.
  for (let i = 0; i < stats.length; i += INSERT_ROWS) await db.insert(teamChatStat).values(stats.slice(i, i + INSERT_ROWS)).onConflictDoNothing();
  for (let i = 0; i < pairs.length; i += INSERT_ROWS) await db.insert(teamChatPair).values(pairs.slice(i, i + INSERT_ROWS)).onConflictDoNothing();

  // The newest list in the batch is the one that counts.
  const listed = records.filter((r) => r.channel_list).sort((a, b) => Date.parse(b.interval_start) - Date.parse(a.interval_start))[0];
  if (listed?.channel_list) {
    const reportedAt = new Date(listed.interval_start);
    const list = listed.channel_list;
    await db.transaction(async (tx) => {
      if (list.length) {
        await tx
          .insert(teamChatChannel)
          .values(
            list.map((c) => ({
              organizationId,
              channelId: c.id,
              name: c.name,
              members: c.members,
              archived: c.archived,
              lastMessageAt: c.last_message_at ? new Date(c.last_message_at) : null,
              reportedAt,
            })),
          )
          .onConflictDoUpdate({
            target: [teamChatChannel.organizationId, teamChatChannel.channelId],
            set: {
              name: sql`excluded.name`,
              members: sql`excluded.members`,
              archived: sql`excluded.archived`,
              lastMessageAt: sql`excluded.last_message_at`,
              reportedAt: sql`excluded.reported_at`,
            },
            setWhere: sql`excluded.reported_at >= ${teamChatChannel.reportedAt}`,
          });
      }
      // Gone from the firewall's list: deleted in ClickClack. Only rows older than this list.
      await tx
        .delete(teamChatChannel)
        .where(
          and(
            eq(teamChatChannel.organizationId, organizationId),
            lt(teamChatChannel.reportedAt, reportedAt),
            list.length ? notInArray(teamChatChannel.channelId, list.map((c) => c.id)) : undefined,
          ),
        );
    });
  }
  const people = listed?.people;
  await db
    .update(teamChat)
    .set(people === undefined ? { statsAt: now } : { statsAt: now, people })
    .where(eq(teamChat.organizationId, organizationId));
  return records.length;
}

/** Registered in `ACTIVITY_SINKS`. A type import only, so the registry and this file do not import each other. */
export const teamChatStatsSink: ActivitySink<TeamChatStatsRecord> = {
  source: "teamchat_stats",
  schema: teamChatStatsRecordSchema,
  roles: ["mitm"],
  write: (records, ctx) => writeTeamChatStats(records, ctx.organizationId, new Date(ctx.now)),
};

/** How long the counts are kept. The channel list is replaced, not pruned. */
export const TEAM_CHAT_STATS_RETENTION_DAYS = 90;

const PRUNE_BATCH = 5_000;
const PRUNE_MAX_BATCHES = 200;

/** Deletes rows older than `cutoff` in bounded batches, as `pruneAgentActivity` does. */
async function pruneBefore(table: "team_chat_stat" | "team_chat_pair", cutoff: Date): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
    const r = await db.execute(
      sql`delete from ${sql.identifier(table)} where ctid in (select ctid from ${sql.identifier(table)} where interval_start < ${cutoff.toISOString()}::timestamp limit ${PRUNE_BATCH})`,
    );
    const n = Number((r as { rowCount?: number | null }).rowCount ?? 0);
    deleted += n;
    if (n < PRUNE_BATCH) break;
  }
  return deleted;
}

/** The nightly prune step for the counts (`PRUNE_STATS_STEPS` in retention.server.ts). */
export async function pruneTeamChatStats(now: Date): Promise<{ stats: number; pairs: number; cutoff: string }> {
  const cutoff = new Date(now.getTime() - TEAM_CHAT_STATS_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  return { stats: await pruneBefore("team_chat_stat", cutoff), pairs: await pruneBefore("team_chat_pair", cutoff), cutoff: cutoff.toISOString() };
}
