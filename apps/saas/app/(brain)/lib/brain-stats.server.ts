import "server-only";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { brain, brainStat } from "@/lib/db/schema/brain";
import { vm } from "@/lib/db/schema/vm";
import { dayWindows, DAY_MS, HOUR_MS, lastHours, zoneOffsetMs } from "@/app/(activity)/lib/stats";
import { ACTIVITY_RETENTION_DAYS } from "@/app/(activity)/lib/activity-ingest.schema";
import {
  emptyOverview,
  SAVE_OPS,
  SEARCH_OPS,
  typeChanges,
  type BrainAgentUsage,
  type BrainFeedItem,
  type BrainGrowthDay,
  type BrainOverviewView,
} from "./brain-stats";

/**
 * The Brain Overview's queries (docs/plans/brain-overview-charts.md, step 2). Agents' calls are
 * `brain_call` rows in `agent_activity` (operation, duration, the agent; never arguments), on the
 * (organization_id, source, occurred_at) index. The page and type counts are `brain_stat` rows,
 * one per 15-minute reading from the brain box.
 *
 * Calls are scoped to the brain's own box (`detail.brainVmId`): a brain deleted and created again
 * starts from nothing, as its counts do.
 */

type Scope = { organizationId: string; boxId: string };

/** How far back the feed looks, and how many lines it keeps. */
const FEED_DAYS = 7;
const FEED_LIMIT = 20;
const GROWTH_DAYS = 30;
const QUARTER_MS = 15 * 60_000;

const opExpr = sql<string>`(${agentActivity.detail} ->> 'operation')`;
const durationExpr = sql<number>`(${agentActivity.detail} ->> 'durationMs')::numeric`;
// The names are inlined, not bound: as parameters the SELECT and the GROUP BY would carry
// different ones, and Postgres would not see `groupExpr` as the same column. They are our own
// constants, checked to be plain identifiers.
const opList = (ops: readonly string[]) => {
  if (!ops.every((o) => /^[a-z_]+$/.test(o))) throw new Error("brain operation names must be plain identifiers");
  return sql.raw(ops.map((o) => `'${o}'`).join(", "));
};
const isSearch = sql`${opExpr} in (${opList(SEARCH_OPS)})`;
const isSave = sql`${opExpr} in (${opList(SAVE_OPS)})`;
/** 's' for a search, 'w' for a save, null otherwise. */
const groupExpr = sql<"s" | "w" | null>`case when ${isSearch} then 's' when ${isSave} then 'w' end`;

function calls(scope: Scope, since: Date, until?: Date) {
  return and(
    eq(agentActivity.organizationId, scope.organizationId),
    eq(agentActivity.source, "brain_call"),
    gte(agentActivity.occurredAt, since),
    until ? lt(agentActivity.occurredAt, until) : undefined,
    sql`${agentActivity.detail} ->> 'brainVmId' = ${scope.boxId}`,
  );
}

/** Hours (or days) of the zone since the epoch, inlined: see `stats.server.ts` for why. */
function bucketExpr(column: typeof agentActivity.occurredAt | typeof brainStat.ts, offsetMs: number, sizeMs: number) {
  return sql<number>`floor((extract(epoch from ${column}) + ${sql.raw(String(Math.round(offsetMs / 1000)))}) / ${sql.raw(String(sizeMs / 1000))})::int`;
}

/** Searches and saves today, yesterday to the same time, per hour; the answer time; the last save. */
export async function brainCards(scope: Scope, now: Date, timeZone: string) {
  const { todayStart, yesterdayStart, yesterdayEnd } = dayWindows(now, timeZone);
  const offsetMs = zoneOffsetMs(now, timeZone);
  const hours = lastHours(now, 24, offsetMs);
  const hourExpr = bucketExpr(agentActivity.occurredAt, offsetMs, HOUR_MS);
  const ok = sql`${agentActivity.status} = 'succeeded'`;
  // Every search counts; a save that failed saved nothing.
  const counted = sql`(${isSearch} or (${isSave} and ${ok}))`;

  const [days, byHour, last] = await Promise.all([
    db
      .select({
        group: groupExpr,
        today: sql<number>`count(*) filter (where ${gte(agentActivity.occurredAt, todayStart)})::int`,
        yesterday: sql<number>`count(*) filter (where ${lt(agentActivity.occurredAt, yesterdayEnd)} and ${lt(agentActivity.occurredAt, todayStart)})::int`,
        medianMs: sql<number | null>`percentile_cont(0.5) within group (order by ${durationExpr}) filter (where ${gte(agentActivity.occurredAt, todayStart)} and ${ok})`,
      })
      .from(agentActivity)
      .where(and(calls(scope, yesterdayStart, now), counted))
      .groupBy(groupExpr),
    db
      .select({
        hour: hourExpr,
        group: groupExpr,
        n: sql<number>`count(*)::int`,
        medianMs: sql<number | null>`percentile_cont(0.5) within group (order by ${durationExpr}) filter (where ${ok})`,
      })
      .from(agentActivity)
      .where(and(calls(scope, hours[0]!, now), counted))
      .groupBy(hourExpr, groupExpr),
    db
      .select({ at: sql<string | null>`max(${agentActivity.occurredAt})` })
      .from(agentActivity)
      // A save that failed did not save anything.
      // `brain_call` rows are kept ACTIVITY_RETENTION_DAYS, so nothing older can be found anyway.
      .where(and(calls(scope, new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS), now), isSave, ok)),
  ]);

  const view = emptyOverview(hours.map((h) => h.toISOString()));
  for (const d of days) {
    const target = d.group === "s" ? view.searches : view.saves;
    target.today = d.today;
    target.yesterday = d.yesterday;
    if (d.group === "s" && d.medianMs != null) view.answerMs.today = Math.round(Number(d.medianMs));
  }
  const first = (hours[0]!.getTime() + offsetMs) / HOUR_MS;
  for (const r of byHour) {
    const i = r.hour - first;
    if (i < 0 || i >= hours.length) continue;
    if (r.group === "s") {
      view.searches.hourly[i] = r.n;
      view.answerMs.hourly[i] = r.medianMs == null ? 0 : Math.round(Number(r.medianMs));
    } else view.saves.hourly[i] = r.n;
  }
  // `max()` over a timestamp without time zone comes back as text holding UTC.
  view.lastSavedAt = last[0]?.at ? utcIso(last[0].at) : null;
  return view;
}

function utcIso(v: string | Date): string {
  if (v instanceof Date) return v.toISOString();
  return new Date(`${v.replace(" ", "T")}${/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? "" : "Z"}`).toISOString();
}

/** The newest reading of the counts. */
export async function brainLatest(scope: Scope): Promise<BrainOverviewView["latest"]> {
  const row = await db.query.brainStat.findFirst({
    where: and(eq(brainStat.organizationId, scope.organizationId), eq(brainStat.boxId, scope.boxId)),
    orderBy: desc(brainStat.ts),
  });
  if (!row) return null;
  return {
    at: row.ts.toISOString(),
    pageCount: row.pageCount,
    chunkCount: row.chunkCount,
    byType: row.byType,
    diskUsedBytes: row.diskUsedBytes,
    diskFreeBytes: row.diskFreeBytes,
  };
}

/**
 * "Just learned": saves grouped by agent and quarter hour, and the change in pages per type between
 * consecutive readings, merged newest first. Never a page or a search.
 */
export async function brainFeed(scope: Scope, now: Date, limit = FEED_LIMIT): Promise<BrainFeedItem[]> {
  const since = new Date(now.getTime() - FEED_DAYS * DAY_MS);
  const quarter = bucketExpr(agentActivity.occurredAt, 0, QUARTER_MS);
  const savesQuery = db
      .select({
        vmId: agentActivity.vmId,
        name: vm.name,
        // An outside app's saves (T-219): no agent, the app's name.
        client: sql<string | null>`${agentActivity.detail} ->> 'client'`,
        quarter,
        n: sql<number>`count(*)::int`,
        at: sql<string>`max(${agentActivity.occurredAt})`,
      })
      .from(agentActivity)
      .leftJoin(vm, eq(vm.id, agentActivity.vmId))
      .where(and(calls(scope, since, now), isSave, sql`${agentActivity.status} = 'succeeded'`))
      .groupBy(agentActivity.vmId, vm.name, sql`${agentActivity.detail} ->> 'client'`, quarter)
      .orderBy(desc(quarter))
      .limit(limit);
    // The readings whose counts moved, each with the one before it (the window's first reading
    // compared with the last one before the window). A brain whose counts did not move this week
    // returns nothing, whatever the number of readings.
  const readingsQuery = db.execute<{ ts: string | Date; by_type: Record<string, number>; prev: Record<string, number> }>(sql`
      select ts, by_type, prev from (
        select ${brainStat.ts} as ts, ${brainStat.byType} as by_type, lag(${brainStat.byType}) over (order by ${brainStat.ts}) as prev
        from ${brainStat}
        where ${brainStat.organizationId} = ${scope.organizationId} and ${brainStat.boxId} = ${scope.boxId}
          and ${brainStat.ts} >= coalesce(
            (select max(${brainStat.ts}) from ${brainStat} where ${brainStat.boxId} = ${scope.boxId} and ${brainStat.ts} < ${since.toISOString()}::timestamp),
            ${since.toISOString()}::timestamp)
      ) r
      where prev is not null and prev is distinct from by_type
      order by ts desc
      limit ${limit}
    `);
  const [saves, readings]: [Array<{ vmId: string | null; name: string | null; client: string | null; quarter: number; n: number; at: string }>, Awaited<typeof readingsQuery>] =
    await Promise.all([savesQuery, readingsQuery]);

  const items: BrainFeedItem[] = saves.map((s) => ({
    kind: "saves",
    id: `s:${s.vmId ?? (s.client ? `app:${s.client}` : "-")}:${s.quarter}`,
    at: utcIso(s.at),
    agentVmId: s.vmId,
    agentName: s.name,
    clientName: s.vmId ? null : s.client,
    count: s.n,
  }));
  for (const r of readings.rows) {
    const at = utcIso(r.ts);
    const changes = typeChanges(r.prev, r.by_type);
    if (changes.length) items.push({ kind: "changes", id: `c:${Date.parse(at)}`, at, changes });
  }
  return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}

/** "YYYY-MM-DD" of the zone's day number since the epoch. */
function dayKey(dayNumber: number): string {
  return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

/**
 * "Memory over 30 days": pages at each day's last reading (null before the first), and saves per
 * day. Days are the reader's.
 */
export async function brainGrowth(scope: Scope, now: Date, timeZone: string, days = GROWTH_DAYS): Promise<BrainGrowthDay[]> {
  const offsetMs = zoneOffsetMs(now, timeZone);
  const today = Math.floor((now.getTime() + offsetMs) / DAY_MS);
  const firstDay = today - days + 1;
  const since = new Date(firstDay * DAY_MS - offsetMs);
  const statDay = bucketExpr(brainStat.ts, offsetMs, DAY_MS);
  const callDay = bucketExpr(agentActivity.occurredAt, offsetMs, DAY_MS);
  const [before, pages, saves] = await Promise.all([
    // The last count before the window, so a window that starts while the box was off carries it.
    db.query.brainStat.findFirst({
      where: and(eq(brainStat.organizationId, scope.organizationId), eq(brainStat.boxId, scope.boxId), lt(brainStat.ts, since)),
      orderBy: desc(brainStat.ts),
      columns: { pageCount: true },
    }),
    db
      .selectDistinctOn([statDay], { day: statDay, pages: brainStat.pageCount })
      .from(brainStat)
      .where(and(eq(brainStat.organizationId, scope.organizationId), eq(brainStat.boxId, scope.boxId), gte(brainStat.ts, since)))
      .orderBy(statDay, desc(brainStat.ts)),
    db
      .select({ day: callDay, n: sql<number>`count(*)::int` })
      .from(agentActivity)
      .where(and(calls(scope, since, now), isSave, sql`${agentActivity.status} = 'succeeded'`))
      .groupBy(callDay),
  ]);
  const pagesBy = new Map(pages.map((p) => [p.day, p.pages]));
  const savesBy = new Map(saves.map((s) => [s.day, s.n]));
  const out: BrainGrowthDay[] = [];
  // A day with no reading after the first one keeps the day before's count: the brain did not
  // shrink, the box was off. Days before the first reading ever stay empty, not zero.
  let carried: number | null = before?.pageCount ?? null;
  for (let d = firstDay; d <= today; d++) {
    const p = pagesBy.get(d);
    if (p !== undefined) carried = p;
    out.push({ day: dayKey(d), pages: carried, saves: savesBy.get(d) ?? 0 });
  }
  return out;
}

/** Searches and saves per agent over the last 30 days, busiest first. */
export async function brainByAgent(scope: Scope, now: Date): Promise<BrainAgentUsage[]> {
  const since = new Date(now.getTime() - GROWTH_DAYS * DAY_MS);
  const rows = await db
    .select({
      vmId: agentActivity.vmId,
      searches: sql<number>`count(*) filter (where ${isSearch})::int`,
      saves: sql<number>`count(*) filter (where ${isSave} and ${agentActivity.status} = 'succeeded')::int`,
      lastAt: sql<string | null>`max(${agentActivity.occurredAt})::text`,
    })
    .from(agentActivity)
    .where(and(calls(scope, since, now), sql`${agentActivity.vmId} is not null`))
    .groupBy(agentActivity.vmId);
  return rows
    .filter((r): r is typeof r & { vmId: string } => !!r.vmId && r.searches + r.saves > 0)
    .map((r) => ({ vmId: r.vmId, searches: r.searches, saves: r.saves, lastAt: r.lastAt ? new Date(`${r.lastAt.replace(" ", "T")}Z`).toISOString() : null }))
    .sort((a, b) => b.searches + b.saves - (a.searches + a.saves) || a.vmId.localeCompare(b.vmId));
}

/** The organization's brain box, or null when it has none yet. */
async function brainBox(organizationId: string): Promise<string | null> {
  const row = await db.query.brain.findFirst({ where: eq(brain.organizationId, organizationId), columns: { vmId: true } });
  return row?.vmId ?? null;
}

/** Everything the Overview and the Agents tab show. Any member of the organization may read it. */
export async function runBrainOverview(organizationId: string, { timeZone = "UTC", now = new Date() }: { timeZone?: string; now?: Date } = {}): Promise<BrainOverviewView> {
  const boxId = await brainBox(organizationId);
  if (!boxId) return emptyOverview();
  const scope = { organizationId, boxId };
  const [cards, latest, feed, growth, agents] = await Promise.all([
    brainCards(scope, now, timeZone),
    brainLatest(scope),
    brainFeed(scope, now),
    brainGrowth(scope, now, timeZone),
    brainByAgent(scope, now),
  ]);
  return { ...cards, latest, feed, growth, agents };
}

// Raw SQL gets dates as ISO text: `ts` is a timestamp without time zone holding UTC, and a Date
// bound by node-postgres carries the process's offset, which the cast would drop.

/**
 * The nightly prune of `brain_stat`: 15-minute readings for 7 days, then one reading per (UTC) day
 * for a year. The one kept is the one nearest 12:00 UTC: the 30-day line buckets by the reader's
 * day, and noon UTC falls on the same date everywhere from UTC−12 to UTC+11, where the day's last
 * reading (23:45 UTC) would be the next day east of UTC. Two statements; a brain has 96 readings a
 * day, so no batching.
 */
export async function pruneBrainStats(now = new Date()): Promise<{ thinned: number; expired: number }> {
  const week = new Date(now.getTime() - 7 * DAY_MS);
  const year = new Date(now.getTime() - 365 * DAY_MS);
  const expired = await db.delete(brainStat).where(lt(brainStat.ts, year)).returning({ id: brainStat.id });
  const thinned = await db.execute(sql`
    delete from ${brainStat}
    where ts < ${week.toISOString()}::timestamp
      and id not in (
        select distinct on (box_id, date_trunc('day', ts)) id
        from ${brainStat}
        where ts < ${week.toISOString()}::timestamp
        order by box_id, date_trunc('day', ts), abs(extract(epoch from ts - (date_trunc('day', ts) + interval '12 hours'))), ts
      )
  `);
  return { thinned: Number((thinned as { rowCount?: number | null }).rowCount ?? 0), expired: expired.length };
}

/** For the e2e test: the operations the database has seen, to catch a GBrain rename. */
export async function seenBrainOperations(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ op: opExpr })
    .from(agentActivity)
    .where(and(eq(agentActivity.source, "brain_call"), inArray(agentActivity.status, ["succeeded", "failed"])));
  return rows.map((r) => r.op).filter((o): o is string => !!o);
}
