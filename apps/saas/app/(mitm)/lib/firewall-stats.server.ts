import "server-only";
import { and, desc, eq, gt, gte, inArray, lt, ne, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentActivity, egressHourly } from "@/lib/db/schema/activity";
import { firewallCommand, vm } from "@/lib/db/schema/vm";
import { egressAiSettings, egressRule, teamChat } from "@/lib/db/schema/mitm";
import { securityRule } from "@/lib/db/schema/permissions";
import { channelConnection } from "@/lib/db/schema/channels";
import { llmCredential } from "@/lib/db/schema/llm";
import { webhookRegistration } from "@/lib/db/schema/webhooks";
import { organization } from "@/lib/db/schema/auth";
import { egressCounts, notBoxOwnCall } from "@/app/(activity)/lib/stats.server";
import { dayWindows, HOUR_MS, lastHours, zoneOffsetMs } from "@/app/(activity)/lib/stats";
import { agentDisplayName } from "@/app/(agents)/lib/agent-label";
import { FIREWALL_REACHABLE_MS } from "./firewall.schema";
import { findOrgMitmBox } from "./firewall-commands.server";
import { contentRulesSnapshot } from "@/app/(security)/lib/content-rules.schema";
import { emailRulesSnapshot } from "@/app/(email)/lib/email-rules.schema";
import { ROUTINE_ACTIVITY_RETENTION_DAYS } from "@/app/(activity)/lib/activity-ingest.schema";
import {
  EGRESS_HOURLY_RETENTION_MONTHS,
  RANGE_BUCKETS,
  RESPONSE_MAX_MS,
  monthStart,
  nextMonthStart,
  rangeBuckets,
  rollupGroups,
  type TrafficPoint,
  type TrafficRange,
} from "./firewall-stats";
import type {
  AgentTraffic,
  AiFinding,
  FirewallOverviewView,
  LiveRequest,
  ShieldCounts,
  TopHost,
} from "./firewall-stats.schema";

/**
 * The Firewall page's Overview tab (docs/plans/firewall-overview-charts.md): the cards, the
 * traffic chart, Live requests, top hosts, by agent, AI findings and the shields' counts. Raw
 * `agent_activity` rows for anything inside the last 24 hours, the `egress_hourly` rollup for 7
 * days and the month. Metadata only: hosts, methods, counts, durations, verdicts; never paths.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const LIVE_LIMIT = 20;
/**
 * How far before the cursor the live list looks again. `created_at` is when the inserting
 * transaction started, not when it committed, so a batch that started first can become visible
 * after one the list already showed; the browser drops the rows it has by id.
 */
export const LIVE_OVERLAP_MS = 30_000;
const PRUNE_BATCH = 5000;
const PRUNE_MAX_BATCHES = 200;
const TOP_HOSTS = 7;
const FINDINGS = 3;

// ---------------------------------------------------------------------------------------------
// The rollup

/**
 * Adds the egress rows an ingest batch really inserted to `egress_hourly`, one upsert for all
 * of them. Called in the insert's transaction with the rows its `RETURNING` gave back, so a batch
 * the box sends twice counts once.
 */
export async function bumpEgressHourly(
  tx: Tx,
  organizationId: string,
  rows: ReadonlyArray<{ source: string; vmId: string | null; status: string; occurredAt: Date; detail: Record<string, unknown> }>,
): Promise<number> {
  // In one fixed order, so two batches of one organization committing at once take the row locks
  // in the same order and cannot deadlock each other.
  const groups = rollupGroups(rows.filter((r) => r.source === "egress")).sort(
    (a, b) => a.vmId.localeCompare(b.vmId) || a.hour.getTime() - b.hour.getTime() || a.status.localeCompare(b.status),
  );
  if (groups.length === 0) return 0;
  await tx
    .insert(egressHourly)
    .values(groups.map((g) => ({ organizationId, ...g })))
    .onConflictDoUpdate({
      target: [egressHourly.organizationId, egressHourly.vmId, egressHourly.hour, egressHourly.status],
      set: {
        count: sql`${egressHourly.count} + excluded.count`,
        durationMsSum: sql`${egressHourly.durationMsSum} + excluded.duration_ms_sum`,
        durationN: sql`${egressHourly.durationN} + excluded.duration_n`,
      },
    });
  return groups.length;
}

/** The nightly prune step: rollup rows older than 13 months. */
export async function pruneEgressHourly(now = new Date()): Promise<{ deleted: number; cutoff: string }> {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - EGRESS_HOURLY_RETENTION_MONTHS, now.getUTCDate()));
  let deleted = 0;
  // In bounded batches, like the raw rows' prune, so a backlog is not one long delete.
  for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
    const res = await db.execute(
      sql`delete from ${egressHourly} where ctid in (select ctid from ${egressHourly} where ${lt(egressHourly.hour, cutoff)} limit ${PRUNE_BATCH})`,
    );
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < PRUNE_BATCH) break;
  }
  return { deleted, cutoff: cutoff.toISOString() };
}

/**
 * How many days back the nightly reconcile goes: every day the raw rows still fully cover. Routine
 * rows are kept only ROUTINE_ACTIVITY_RETENTION_DAYS, so an older hour recounted from the rows left
 * would lose its routine requests. Older hours keep what the ingest counted.
 */
export const RECONCILE_DAYS = ROUTINE_ACTIVITY_RETENTION_DAYS - 1;

/**
 * One day of the nightly reconcile: sets the rollup of each closed hour in that day to what the raw
 * rows say. Raw rows are inserted once, so while they are all kept they are the truth. It repairs what
 * the ingest did not count, such as rows stored by an older deploy after the migration ran (a
 * migration can run before the code that writes the rollup is deployed), and zeroes rollup rows whose raw rows
 * are gone. `day` 0 is the 24 hours ending at the previous hour; the current and the previous
 * hour are left to the ingest, which is still adding to them.
 *
 * One statement pair per organization, each on the (organization_id, source, occurred_at) index,
 * so no statement scans the whole table. An organization that fails is logged and skipped, so one
 * bad day never stops the steps after it.
 */
export async function reconcileEgressHourlyDay(
  day: number,
  now = new Date(),
): Promise<{ day: number; from: string; to: string; orgs: number; upserted: number; zeroed: number; failed: number }> {
  const to = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS - HOUR_MS - day * 24 * HOUR_MS);
  const from = new Date(to.getTime() - 24 * HOUR_MS);
  const orgs = await db.select({ id: organization.id }).from(organization);
  let upserted = 0;
  let zeroed = 0;
  let failed = 0;
  for (const { id } of orgs) {
    try {
      const r = await reconcileOrgWindow(id, from, to);
      upserted += r.upserted;
      zeroed += r.zeroed;
    } catch (err) {
      failed++;
      console.error(`[egress-hourly] reconcile of ${id} for ${from.toISOString()} failed`, err);
    }
  }
  return { day, from: from.toISOString(), to: to.toISOString(), orgs: orgs.length, upserted, zeroed, failed };
}

/** One organization's rollup over [from, to), set from its raw rows. Hours must be whole. */
export async function reconcileOrgWindow(organizationId: string, from: Date, to: Date): Promise<{ upserted: number; zeroed: number }> {
  const raw = and(
    eq(agentActivity.organizationId, organizationId),
    eq(agentActivity.source, "egress"),
    gte(agentActivity.occurredAt, from),
    lt(agentActivity.occurredAt, to),
    notBoxOwnCall(),
  );
  return db.transaction(async (tx) => {
    const set = await tx.execute(sql`
      insert into ${egressHourly} (organization_id, vm_id, hour, status, count, duration_ms_sum, duration_n)
      select organization_id, coalesce(vm_id, ''), date_trunc('hour', occurred_at), status,
        count(*)::int,
        coalesce(sum(${msExpr}) filter (where ${timedWhere}), 0)::bigint,
        (count(*) filter (where ${timedWhere}))::int
      from ${agentActivity}
      where ${raw} and ${agentActivity.status} in ('allowed', 'blocked', 'asked')
      group by 1, 2, 3, 4
      on conflict (organization_id, vm_id, hour, status) do update set
        count = excluded.count, duration_ms_sum = excluded.duration_ms_sum, duration_n = excluded.duration_n
      where (${egressHourly.count}, ${egressHourly.durationMsSum}, ${egressHourly.durationN}) is distinct from (excluded.count, excluded.duration_ms_sum, excluded.duration_n)`);
    // Counted hours with no raw rows behind them any more (rows deleted since).
    const zero = await tx.execute(sql`
      update ${egressHourly} h set count = 0, duration_ms_sum = 0, duration_n = 0
      where h.organization_id = ${organizationId} and h.hour >= ${from.toISOString()}::timestamp and h.hour < ${to.toISOString()}::timestamp
        and (h.count, h.duration_ms_sum, h.duration_n) is distinct from (0, 0, 0)
        and not exists (
          select 1 from ${agentActivity}
          where ${raw}
            and ${agentActivity.occurredAt} >= h.hour and ${agentActivity.occurredAt} < h.hour + interval '1 hour'
            and coalesce(${agentActivity.vmId}, '') = h.vm_id and ${agentActivity.status} = h.status
        )`);
    return { upserted: set.rowCount ?? 0, zeroed: zero.rowCount ?? 0 };
  });
}

// ---------------------------------------------------------------------------------------------
// Expressions over raw rows

/**
 * `detail.durationMs` as a whole number of ms, null when missing or not a number. Rounded per row
 * like the ingest (`rollupGroups`) and the migration's backfill, so all three agree on a sum.
 */
const msExpr = sql<number | null>`(case when jsonb_typeof(${agentActivity.detail}->'durationMs') = 'number' then round((${agentActivity.detail}->>'durationMs')::numeric) end)`;

/** The rows the response time is taken over (`isTimed` in firewall-stats.ts, in SQL). */
const timedWhere = sql`${agentActivity.status} = 'allowed' and coalesce(${agentActivity.detail}->>'tunnel', '') <> 'true' and ${msExpr} between 0 and ${sql.raw(String(RESPONSE_MAX_MS))}`;

/**
 * Buckets of `seconds` since the epoch, shifted by the zone's offset. `occurred_at` holds UTC
 * without a zone and `extract(epoch …)` reads it as UTC. Both numbers are inlined: as bound
 * parameters the SELECT and the GROUP BY would carry different ones and Postgres would not see
 * them as the same expression.
 */
function bucketExpr(column: SQL | typeof agentActivity.occurredAt | typeof egressHourly.hour, seconds: number, offsetSec = 0) {
  return sql<number>`floor((extract(epoch from ${column}) + ${sql.raw(String(Math.round(offsetSec)))}) / ${sql.raw(String(seconds))})::bigint`;
}

function egressScope(organizationId: string, since: Date, until: Date, vmId?: string) {
  return and(
    eq(agentActivity.organizationId, organizationId),
    vmId ? eq(agentActivity.vmId, vmId) : undefined,
    eq(agentActivity.source, "egress"),
    gte(agentActivity.occurredAt, since),
    lt(agentActivity.occurredAt, until),
    notBoxOwnCall(),
  );
}

function median(v: unknown): number | null {
  return v === null || v === undefined ? null : Math.round(Number(v));
}

// ---------------------------------------------------------------------------------------------
// Queries

/** Typical response time: today, yesterday to the same time, the last 24 h, and per hour. */
export async function typicalResponse({ organizationId, now, timeZone = "UTC" }: { organizationId: string; now: Date; timeZone?: string }) {
  const { todayStart, yesterdayStart, yesterdayEnd } = dayWindows(now, timeZone);
  const offsetMs = zoneOffsetMs(now, timeZone);
  const hours = lastHours(now, 24, offsetMs);
  const since = new Date(Math.min(yesterdayStart.getTime(), hours[0]!.getTime()));
  const hourExpr = bucketExpr(agentActivity.occurredAt, 3600, offsetMs / 1000);
  const where = and(egressScope(organizationId, since, now), timedWhere);
  const [[days], byHour] = await Promise.all([
    db
      .select({
        today: sql<string | null>`percentile_cont(0.5) within group (order by ${msExpr}) filter (where ${gte(agentActivity.occurredAt, todayStart)})`,
        yesterday: sql<string | null>`percentile_cont(0.5) within group (order by ${msExpr}) filter (where ${lt(agentActivity.occurredAt, yesterdayEnd)} and ${lt(agentActivity.occurredAt, todayStart)})`,
        last24: sql<string | null>`percentile_cont(0.5) within group (order by ${msExpr}) filter (where ${gte(agentActivity.occurredAt, hours[0]!)})`,
      })
      .from(agentActivity)
      .where(where),
    db
      .select({ bucket: hourExpr, ms: sql<string>`percentile_cont(0.5) within group (order by ${msExpr})` })
      .from(agentActivity)
      .where(and(where, gte(agentActivity.occurredAt, hours[0]!)))
      .groupBy(hourExpr),
  ]);
  const first = (hours[0]!.getTime() + offsetMs) / HOUR_MS;
  const series = hours.map(() => 0);
  for (const r of byHour) {
    const i = Number(r.bucket) - first;
    if (i >= 0 && i < series.length) series[i] = median(r.ms) ?? 0;
  }
  return { value: median(days?.last24), today: median(days?.today), yesterday: median(days?.yesterday), series };
}

/** Requests in the last full minute. */
async function lastMinute(organizationId: string, now: Date): Promise<number> {
  const end = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(agentActivity)
    .where(egressScope(organizationId, new Date(end.getTime() - 60_000), end));
  return row?.n ?? 0;
}

/** Requests this calendar month (UTC), from the rollup. */
export async function monthCount({ organizationId, now = new Date() }: { organizationId: string; now?: Date }): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`coalesce(sum(${egressHourly.count}), 0)::int` })
    .from(egressHourly)
    .where(and(eq(egressHourly.organizationId, organizationId), gte(egressHourly.hour, monthStart(now)), lt(egressHourly.hour, nextMonthStart(now))));
  return row?.n ?? 0;
}

/**
 * The traffic chart: allowed, asked and blocked per bucket. 1h and 24h count raw rows; 7d sums
 * the rollup in three-hour buckets (56 points).
 */
export async function egressSeries({ organizationId, range, now = new Date() }: { organizationId: string; range: TrafficRange; now?: Date }): Promise<TrafficPoint[]> {
  const { ms } = RANGE_BUCKETS[range];
  const starts = rangeBuckets(range, now);
  const seconds = ms / 1000;
  let rows: Array<{ bucket: number; status: string; n: number }>;
  if (range === "7d") {
    const b = bucketExpr(egressHourly.hour, seconds);
    rows = await db
      .select({ bucket: b, status: egressHourly.status, n: sql<number>`sum(${egressHourly.count})::int` })
      .from(egressHourly)
      .where(and(eq(egressHourly.organizationId, organizationId), gte(egressHourly.hour, starts[0]!)))
      .groupBy(b, egressHourly.status);
  } else {
    const b = bucketExpr(agentActivity.occurredAt, seconds);
    rows = await db
      .select({ bucket: b, status: agentActivity.status, n: sql<number>`count(*)::int` })
      .from(agentActivity)
      .where(egressScope(organizationId, starts[0]!, new Date(now.getTime() + 1)))
      .groupBy(b, agentActivity.status);
  }
  const points: TrafficPoint[] = starts.map((s) => ({ at: s.toISOString(), allowed: 0, asked: 0, blocked: 0 }));
  const first = starts[0]!.getTime() / ms;
  for (const r of rows) {
    const p = points[Number(r.bucket) - first];
    if (p && (r.status === "allowed" || r.status === "asked" || r.status === "blocked")) p[r.status] += r.n;
  }
  return points;
}

/** The newest egress rows, or the ones that reached the console after `after`. */
export async function liveRequests({ organizationId, after, now = new Date() }: { organizationId: string; after?: Date; now?: Date }): Promise<LiveRequest[]> {
  const rows = await db
    .select({
      id: agentActivity.id,
      createdAt: agentActivity.createdAt,
      occurredAt: agentActivity.occurredAt,
      status: agentActivity.status,
      vmId: agentActivity.vmId,
      host: sql<string | null>`${agentActivity.detail}->>'host'`,
      method: sql<string | null>`${agentActivity.detail}->>'method'`,
      tunnel: sql<boolean>`coalesce(${agentActivity.detail}->>'tunnel', '') = 'true'`,
      ms: msExpr,
    })
    .from(agentActivity)
    .where(
      and(
        // The last hour bounds the scan to the (org, source, occurred_at) index.
        egressScope(organizationId, new Date(now.getTime() - HOUR_MS), new Date(now.getTime() + 5 * 60_000)),
        after ? gt(agentActivity.createdAt, new Date(after.getTime() - LIVE_OVERLAP_MS)) : undefined,
      ),
    )
    .orderBy(desc(agentActivity.createdAt), desc(agentActivity.occurredAt))
    .limit(LIVE_LIMIT);
  const names = await agentNames(organizationId, rows.map((r) => r.vmId));
  return rows.map((r) => {
    const ms = r.ms === null ? null : Math.round(Number(r.ms));
    return {
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      occurredAt: r.occurredAt.toISOString(),
      method: r.method,
      host: r.host ?? "(unknown host)",
      agent: r.vmId ? (names.get(r.vmId)?.name ?? null) : null,
      verdict: r.status === "blocked" || r.status === "asked" ? r.status : "allowed",
      durationMs: ms,
      long: r.tunnel || (ms !== null && ms > RESPONSE_MAX_MS),
    };
  });
}

/** Where traffic goes today: the busiest hosts, with how many of their requests were blocked. */
export async function topHosts({ organizationId, since, now = new Date() }: { organizationId: string; since: Date; now?: Date }): Promise<TopHost[]> {
  const host = sql<string>`coalesce(${agentActivity.detail}->>'host', '')`;
  const rows = await db
    .select({ host, total: sql<number>`count(*)::int`, blocked: sql<number>`(count(*) filter (where ${agentActivity.status} = 'blocked'))::int` })
    .from(agentActivity)
    .where(egressScope(organizationId, since, now))
    .groupBy(host)
    .orderBy(desc(sql`count(*)`))
    .limit(TOP_HOSTS);
  return rows.map((r) => ({ host: r.host || "(unknown host)", total: r.total, blocked: r.blocked }));
}

/**
 * Requests and blocked requests per agent today, and per hour over 24 hours. Every agent of the
 * organization and its brain are listed, busiest first; traffic with no agent comes last as
 * "Firewall". Traffic from a box that is gone (or being deleted) shows as "Deleted agent", or as
 * "Brain" when the box was a brain.
 */
export async function byAgent({ organizationId, since, now = new Date(), timeZone = "UTC" }: { organizationId: string; since: Date; now?: Date; timeZone?: string }): Promise<AgentTraffic[]> {
  const offsetMs = zoneOffsetMs(now, timeZone);
  const hours = lastHours(now, 24, offsetMs);
  const hourExpr = bucketExpr(agentActivity.occurredAt, 3600, offsetMs / 1000);
  const [totals, perHour, agents] = await Promise.all([
    db
      .select({ vmId: agentActivity.vmId, total: sql<number>`count(*)::int`, blocked: sql<number>`(count(*) filter (where ${agentActivity.status} = 'blocked'))::int` })
      .from(agentActivity)
      .where(egressScope(organizationId, since, now))
      .groupBy(agentActivity.vmId),
    db
      .select({ vmId: agentActivity.vmId, bucket: hourExpr, n: sql<number>`count(*)::int` })
      .from(agentActivity)
      .where(egressScope(organizationId, hours[0]!, now))
      .groupBy(agentActivity.vmId, hourExpr),
    db.query.vm.findMany({
      where: and(eq(vm.organizationId, organizationId), inArray(vm.role, ["openclaw", "gbrain"]), ne(vm.status, "deleting")),
      columns: { id: true, name: true, status: true, role: true },
      with: { config: { columns: { metadata: true } } },
    }),
  ]);
  const first = (hours[0]!.getTime() + offsetMs) / HOUR_MS;
  const out = new Map<string, AgentTraffic>();
  const key = (id: string | null) => id ?? "";
  const empty = () => ({ total: 0, blocked: 0, hourly: hours.map(() => 0) });
  for (const a of agents) {
    const brain = a.role === "gbrain";
    out.set(a.id, { vmId: a.id, name: brain ? BRAIN_NAME : agentDisplayName(a), running: a.status === "running", deleted: false, ...(brain ? { brain } : {}), ...empty() });
  }
  // The boxes with traffic today that are not listed above: gone, being deleted, or a brain replaced since.
  const gone = await boxRoles(organizationId, [...totals, ...perHour].map((t) => t.vmId).filter((id): id is string => !!id && !out.has(id)));
  const row = (vmId: string | null) => {
    // The firewall box's own id, if it ever carries one, counts as the firewall's traffic.
    const id = vmId && gone.get(vmId) === "mitm" ? null : vmId;
    let r = out.get(key(id));
    if (!r) {
      if (!id) r = { vmId: null, name: "Firewall", running: false, deleted: false, ...empty() };
      else if (gone.get(id) === "gbrain") r = { vmId: id, name: BRAIN_NAME, running: false, deleted: true, brain: true, ...empty() };
      else r = { vmId: id, name: "Deleted agent", running: false, deleted: true, ...empty() };
      out.set(key(id), r);
    }
    return r;
  };
  for (const t of totals) {
    const r = row(t.vmId);
    r.total += t.total;
    r.blocked += t.blocked;
  }
  for (const h of perHour) {
    const i = Number(h.bucket) - first;
    if (i >= 0 && i < 24) row(h.vmId).hourly[i]! += h.n;
  }
  return [...out.values()]
    // A deleted agent with nothing today has no place in "today".
    .filter((a) => a.total > 0 || !a.deleted)
    .sort((a, b) => Number(a.vmId === null) - Number(b.vmId === null) || b.total - a.total || a.name.localeCompare(b.name));
}

/** The newest AI Log Review findings, leaving out the "looks normal" ones and those marked as false alarms. */
export async function aiFindings(organizationId: string): Promise<AiFinding[]> {
  const rows = await db
    .select({
      id: agentActivity.id,
      status: agentActivity.status,
      summary: agentActivity.summary,
      explanation: sql<string | null>`${agentActivity.detail}->>'explanation'`,
      vmId: agentActivity.vmId,
      occurredAt: agentActivity.occurredAt,
    })
    .from(agentActivity)
    .where(
      and(
        eq(agentActivity.organizationId, organizationId),
        eq(agentActivity.source, "ai_review"),
        sql`coalesce(${agentActivity.detail}->>'category', '') <> 'normal'`,
        sql`not (${agentActivity.detail} ? 'falseAlarm')`,
      ),
    )
    .orderBy(desc(agentActivity.occurredAt))
    .limit(FINDINGS);
  const names = await agentNames(organizationId, rows.map((r) => r.vmId));
  return rows.map((r) => ({
    id: r.id,
    severity: r.status === "high" || r.status === "medium" ? r.status : "low",
    title: r.summary,
    explanation: r.explanation,
    agent: r.vmId ? (names.get(r.vmId)?.name ?? null) : null,
    at: r.occurredAt.toISOString(),
  }));
}

/**
 * The newest answer of the org's firewall that carried its rules, among `actions`, or null when it
 * never answered one. No round trip: Messages and Email rules live on the firewall, and every
 * `read` and every applied change (a `confirm`, or a `propose` that needed no code) answers with
 * the whole set, so the newest such answer is how things are. The index on (mitm_vm_id, status,
 * created_at) keeps this a short scan.
 */
async function lastRulesAnswer(mitmVmId: string, actions: string[]): Promise<unknown> {
  const [row] = await db
    .select({ data: sql<unknown>`${firewallCommand.result}->'data'` })
    .from(firewallCommand)
    .where(
      and(
        eq(firewallCommand.mitmVmId, mitmVmId),
        eq(firewallCommand.status, "done"),
        inArray(firewallCommand.action, actions),
        sql`${firewallCommand.result}->'data' ? 'rules'`,
      ),
    )
    .orderBy(desc(firewallCommand.createdAt))
    .limit(1);
  return row?.data ?? null;
}

/** How many Messages and Email rules the firewall last said it holds; null for what it never told. */
export async function firewallRuleCounts(organizationId: string): Promise<{ messages: number | null; email: number | null }> {
  const box = await findOrgMitmBox(organizationId);
  if (!box) return { messages: null, email: null };
  const [content, email] = await Promise.all([lastRulesAnswer(box.id, ["rules.read", "rules.propose", "rules.confirm"]), lastRulesAnswer(box.id, ["email.read", "email.propose", "email.confirm"])]);
  const c = contentRulesSnapshot.safeParse(content);
  const e = emailRulesSnapshot.safeParse(email);
  return {
    messages: c.success ? c.data.rules.filter((r) => r.enabled).length : null,
    email: e.success ? e.data.rules.inbound.senders.length + e.data.rules.outbound.recipients.length : null,
  };
}

/** One count per shield, from the tables that hold each. */
export async function shieldCounts(organizationId: string): Promise<ShieldCounts> {
  const n = sql<number>`count(*)::int`;
  const [[sites], [rules], [channels], [keys], [hooks], chat, onFirewall, box] = await Promise.all([
    db.select({ n }).from(egressRule).where(and(eq(egressRule.organizationId, organizationId), eq(egressRule.enabled, true))),
    db
      .select({ n, ask: sql<number>`(count(*) filter (where ${securityRule.effect} = 'ask'))::int` })
      .from(securityRule)
      .where(and(eq(securityRule.organizationId, organizationId), eq(securityRule.enabled, true))),
    db.select({ n }).from(channelConnection).where(and(eq(channelConnection.organizationId, organizationId), eq(channelConnection.state, "active"))),
    db.select({ n }).from(llmCredential).where(and(eq(llmCredential.organizationId, organizationId), eq(llmCredential.state, "active"))),
    db.select({ n }).from(webhookRegistration).where(and(eq(webhookRegistration.organizationId, organizationId), eq(webhookRegistration.enabled, true))),
    db.query.teamChat.findFirst({ where: eq(teamChat.organizationId, organizationId), columns: { desired: true, state: true } }),
    firewallRuleCounts(organizationId),
    findOrgMitmBox(organizationId),
  ]);
  // A firewall that keeps the Auto approve rules says how many in its beat; the table is an older one's.
  const auto = box?.updateState?.autoApprove === true ? (box.updateState.autoApproveRules ?? null) : null;
  return {
    siteRules: sites?.n ?? 0,
    securityRules: auto ? auto.rules : (rules?.n ?? 0),
    messageRules: onFirewall.messages,
    emailRules: onFirewall.email,
    securityAsk: auto ? auto.ask : (rules?.ask ?? 0),
    channelTokens: channels?.n ?? 0,
    aiKeys: keys?.n ?? 0,
    webhooks: hooks?.n ?? 0,
    teamChat: !chat?.desired ? "off" : chat.state === "running" ? "on" : "starting",
  };
}

/** What the Overview calls the organization's brain box wherever it names a box. */
const BRAIN_NAME = "Brain";

/** The name each box is shown by: an agent's display name, "Brain" for the brain, "Firewall" for the firewall. */
async function agentNames(organizationId: string, ids: ReadonlyArray<string | null>) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (wanted.length === 0) return new Map<string, { name: string }>();
  const rows = await db.query.vm.findMany({
    where: and(eq(vm.organizationId, organizationId), inArray(vm.id, wanted)),
    columns: { id: true, name: true, role: true },
    with: { config: { columns: { metadata: true } } },
  });
  return new Map(rows.map((r) => [r.id, { name: r.role === "gbrain" ? BRAIN_NAME : r.role === "mitm" ? "Firewall" : agentDisplayName(r) }]));
}

/** The role of each of these boxes that still has a row in the organization, whatever its status. */
async function boxRoles(organizationId: string, ids: readonly string[]) {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Map<string, string>();
  const rows = await db
    .select({ id: vm.id, role: vm.role })
    .from(vm)
    .where(and(eq(vm.organizationId, organizationId), inArray(vm.id, wanted)));
  return new Map<string, string>(rows.map((r) => [r.id, r.role]));
}

/** Whether the org's firewall is up: running, its proxy service active, and checking in. */
export async function firewallRunning(organizationId: string, now: Date): Promise<boolean> {
  const box = await db.query.vm.findFirst({
    where: and(eq(vm.organizationId, organizationId), eq(vm.role, "mitm"), ne(vm.status, "deleting")),
    columns: { status: true, serviceStatus: true, lastSeenAt: true },
  });
  return (
    !!box &&
    box.status === "running" &&
    box.serviceStatus === "active" &&
    !!box.lastSeenAt &&
    now.getTime() - box.lastSeenAt.getTime() <= FIREWALL_REACHABLE_MS
  );
}

/** Everything the Overview tab shows, in one call. */
export async function firewallOverview({
  organizationId,
  range = "24h",
  now = new Date(),
  timeZone = "UTC",
  withLive = true,
}: {
  organizationId: string;
  range?: TrafficRange;
  now?: Date;
  timeZone?: string;
  /** False for the page's own refresh: the live list keeps itself current. */
  withLive?: boolean;
}): Promise<FirewallOverviewView> {
  const { todayStart } = dayWindows(now, timeZone);
  const [counts, perMinute, response, month, traffic, live, hosts, agents, findings, ai, shields, running] = await Promise.all([
    egressCounts({ organizationId, now, timeZone }),
    lastMinute(organizationId, now),
    typicalResponse({ organizationId, now, timeZone }),
    monthCount({ organizationId, now }),
    egressSeries({ organizationId, range, now }),
    withLive ? liveRequests({ organizationId, now }) : Promise.resolve([]),
    topHosts({ organizationId, since: todayStart, now }),
    byAgent({ organizationId, since: todayStart, now, timeZone }),
    aiFindings(organizationId),
    db.query.egressAiSettings.findFirst({ where: eq(egressAiSettings.organizationId, organizationId), columns: { logReviewEnabled: true } }),
    shieldCounts(organizationId),
    firewallRunning(organizationId, now),
  ]);
  return {
    running,
    generatedAt: now.toISOString(),
    hours: counts.hourly.map((h) => h.hour),
    perMinute: {
      value: perMinute,
      today: counts.today.total,
      yesterday: counts.yesterday.total,
      // The hour's average per minute, so the line and the number read in the same unit.
      series: counts.hourly.map((h) => Math.round((h.total / 60) * 10) / 10),
    },
    blocked: { today: counts.today.blocked, yesterday: counts.yesterday.blocked, series: counts.hourly.map((h) => h.blocked) },
    response,
    month: { count: month, resetsAt: nextMonthStart(now).toISOString() },
    traffic: { range, points: traffic },
    live,
    topHosts: hosts,
    byAgent: agents,
    ai: { enabled: ai?.logReviewEnabled ?? false, findings },
    shields,
  };
}
