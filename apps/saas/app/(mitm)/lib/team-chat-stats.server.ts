import "server-only";
import { ORPCError } from "@orpc/server";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { teamChat } from "@/lib/db/schema/mitm";
import { teamChatChannel, teamChatPair, teamChatStat } from "@/lib/db/schema/team-chat-stats";
import { vm } from "@/lib/db/schema/vm";
import { hasPermission, type MemberRole } from "@/lib/permissions";
import { DAY_MS, dayWindows, HOUR_MS, lastHours, zoneOffsetMs } from "@/app/(activity)/lib/stats";
import type { TeamChatOverviewView } from "./team-chat-stats.schema";

/**
 * The Team chat page's Overview and Channels tabs (docs/plans/team-chat-overview-charts.md), from
 * the counts the firewall ships (`team-chat-stats.sink.ts`). Next to `team-chat.server.ts`, which
 * keeps the on/off state.
 *
 * Reply time is the reply-count-weighted mean of the per-interval medians: the firewall sends a
 * median per channel and interval, not every sample, so a true median over a day cannot be had.
 */

const WEEK_MS = 7 * DAY_MS;
const MAX_PAIRS = 8;

function agentLabel(row: { name: string; config?: { metadata: unknown } | null }): string {
  return (row.config?.metadata as { displayName?: string } | null)?.displayName || row.name;
}

/** The Overview for the RPC: everyone who may open Team chat may see its counts. */
export async function readTeamChatOverview(organizationId: string, actor: { memberRole: string }, timeZone?: string): Promise<TeamChatOverviewView> {
  if (!hasPermission(actor.memberRole as MemberRole, "openTeamChat")) throw new ORPCError("FORBIDDEN", { message: "You don’t have permission to open Team chat." });
  return getTeamChatOverview(organizationId, { timeZone });
}

export async function getTeamChatOverview(organizationId: string, { now = new Date(), timeZone = "UTC" }: { now?: Date; timeZone?: string } = {}): Promise<TeamChatOverviewView> {
  const { todayStart, yesterdayStart, yesterdayEnd } = dayWindows(now, timeZone);
  const offsetMs = zoneOffsetMs(now, timeZone);
  const hours = lastHours(now, 24, offsetMs);
  const weekStart = new Date(now.getTime() - WEEK_MS);
  const s = teamChatStat;
  const msgs = sql<number>`(${s.peopleMsgs} + ${s.agentMsgs})`;
  const inToday = gte(s.intervalStart, todayStart);
  const inYesterday = and(gte(s.intervalStart, yesterdayStart), lt(s.intervalStart, yesterdayEnd));
  // Hours of the zone since the epoch; the offset inlined for the same reason as in `egressCounts`.
  const hourExpr = sql<number>`floor((extract(epoch from ${s.intervalStart}) + ${sql.raw(String(Math.round(offsetMs / 1000)))}) / 3600)::int`;
  const scope = (since: Date) => and(eq(s.organizationId, organizationId), gte(s.intervalStart, since), lt(s.intervalStart, now));

  const [row, [days], byHour, pairRows, channelRows, weekByChannel] = await Promise.all([
    db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, organizationId), columns: { statsSupported: true, statsAt: true, people: true } }),
    db
      .select({
        msgsToday: sql<number>`coalesce(sum(${msgs}) filter (where ${inToday}), 0)::int`,
        msgsYesterday: sql<number>`coalesce(sum(${msgs}) filter (where ${inYesterday}), 0)::int`,
        filesToday: sql<number>`coalesce(sum(${s.files}) filter (where ${inToday}), 0)::int`,
        filesYesterday: sql<number>`coalesce(sum(${s.files}) filter (where ${inYesterday}), 0)::int`,
        mentionsToday: sql<number>`coalesce(sum(${s.mentions}) filter (where ${inToday}), 0)::int`,
        answeredToday: sql<number>`coalesce(sum(${s.answered}) filter (where ${inToday}), 0)::int`,
        replyToday: sql<number | null>`(sum(${s.replyMsMedian}::bigint * ${s.replyN}) filter (where ${inToday} and ${s.replyN} > 0) / nullif(sum(${s.replyN}) filter (where ${inToday} and ${s.replyN} > 0), 0))::int`,
      })
      .from(s)
      .where(scope(yesterdayStart)),
    db
      .select({
        hour: hourExpr,
        msgs: sql<number>`sum(${msgs})::int`,
        files: sql<number>`sum(${s.files})::int`,
        mentions: sql<number>`sum(${s.mentions})::int`,
        answered: sql<number>`sum(${s.answered})::int`,
        reply: sql<number | null>`(sum(${s.replyMsMedian}::bigint * ${s.replyN}) filter (where ${s.replyN} > 0) / nullif(sum(${s.replyN}), 0))::int`,
      })
      .from(s)
      .where(scope(hours[0]!))
      .groupBy(hourExpr),
    db
      .select({ from: teamChatPair.fromVmId, to: teamChatPair.toVmId, channel: teamChatPair.channelId, n: sql<number>`sum(${teamChatPair.count})::int` })
      .from(teamChatPair)
      .where(and(eq(teamChatPair.organizationId, organizationId), gte(teamChatPair.intervalStart, weekStart)))
      .groupBy(teamChatPair.fromVmId, teamChatPair.toVmId, teamChatPair.channelId),
    db.select().from(teamChatChannel).where(eq(teamChatChannel.organizationId, organizationId)),
    db
      .select({ channel: s.channelId, name: sql<string>`max(${s.channelName})`, n: sql<number>`sum(${msgs})::int` })
      .from(s)
      .where(scope(weekStart))
      .groupBy(s.channelId),
  ]);

  const first = (hours[0]!.getTime() + offsetMs) / HOUR_MS;
  const hourly = hours.map(() => ({ msgs: 0, files: 0, mentions: 0, answered: 0, reply: null as number | null }));
  for (const r of byHour) {
    const b = hourly[r.hour - first];
    if (b) Object.assign(b, { msgs: r.msgs, files: r.files, mentions: r.mentions, answered: r.answered, reply: r.reply });
  }

  // Pairs: one line per (from, to), with the channel where most of it happened.
  const byPair = new Map<string, { from: string; to: string; count: number; top: { channel: string; n: number } }>();
  for (const p of pairRows) {
    const key = `${p.from} ${p.to}`;
    const cur = byPair.get(key);
    if (!cur) byPair.set(key, { from: p.from, to: p.to, count: p.n, top: { channel: p.channel, n: p.n } });
    else {
      cur.count += p.n;
      if (p.n > cur.top.n) cur.top = { channel: p.channel, n: p.n };
    }
  }
  const pairIds = [...new Set([...byPair.values()].flatMap((p) => [p.from, p.to]))];
  const agents = pairIds.length
    ? await db.query.vm.findMany({
        where: and(eq(vm.organizationId, organizationId), inArray(vm.id, pairIds)),
        columns: { id: true, name: true },
        with: { config: { columns: { metadata: true } } },
      })
    : [];
  const names = new Map(agents.map((a) => [a.id, agentLabel(a)]));
  const channelName = new Map<string, string>([...weekByChannel.map((c) => [c.channel, c.name] as const), ...channelRows.map((c) => [c.channelId, c.name] as const)]);
  const pairs = [...byPair.values()]
    .filter((p) => names.has(p.from) && names.has(p.to))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_PAIRS)
    .map((p) => ({ fromVmId: p.from, fromName: names.get(p.from)!, toVmId: p.to, toName: names.get(p.to)!, count: p.count, channel: channelName.get(p.top.channel) ?? null }));

  const weekCount = new Map(weekByChannel.map((c) => [c.channel, c.n]));
  const channels = channelRows
    .map((c) => ({
      id: c.channelId,
      name: c.name,
      members: c.members,
      archived: c.archived,
      lastMessageAt: c.lastMessageAt?.toISOString() ?? null,
      messagesWeek: weekCount.get(c.channelId) ?? 0,
    }))
    .sort((a, b) => Number(a.archived) - Number(b.archived) || (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? "") || a.name.localeCompare(b.name));

  return {
    counting: row?.statsSupported === true,
    reported: !!row?.statsAt,
    people: row?.people ?? null,
    hours: hours.map((h) => h.toISOString()),
    messages: { today: days?.msgsToday ?? 0, yesterday: days?.msgsYesterday ?? 0, hourly: hourly.map((h) => h.msgs) },
    files: { today: days?.filesToday ?? 0, yesterday: days?.filesYesterday ?? 0, hourly: hourly.map((h) => h.files) },
    mentions: {
      today: days?.mentionsToday ?? 0,
      answered: days?.answeredToday ?? 0,
      hourly: hourly.map((h) => (h.mentions ? Math.round((h.answered / h.mentions) * 100) : null)),
    },
    replyMs: { today: days?.replyToday ?? null, hourly: hourly.map((h) => h.reply) },
    pairs,
    channels,
  };
}
