import "server-only";
import { and, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { BOX_OWN_RULES } from "@controlclaw/console-ui/lib/managed-egress";
import { db } from "@/lib/db";
import { agentActivity } from "@/lib/db/schema/activity";
import { addStatus, dayWindows, emptyCounts, HOUR_MS, lastHours, zoneOffsetMs, type EgressCounts } from "./stats";

/**
 * The egress queries the console's chart pages share (docs/plans/console-v3.md, unit 0). Each page
 * keeps its own queries in its own file; what is here is what more than one of them reads.
 */

/**
 * Not a box's own call to ControlClaw or its backups (`isBoxOwnCall`, on a stored row). The ingest
 * drops these; rows stored before it did stay out of every list and count until they are pruned.
 * `alias` is the table's alias in a raw query.
 */
export function notBoxOwnCall(alias?: string): SQL {
  const col = (name: "source" | "status" | "detail") => (alias ? sql.raw(`${alias}.${name}`) : sql`${agentActivity[name]}`);
  const rules = sql.join(
    BOX_OWN_RULES.map((r) => sql`${r}`),
    sql`, `,
  );
  return sql`not (${col("source")} = 'egress' and ${col("status")} = 'allowed' and coalesce(${col("detail")}->>'rule', '') in (${rules}) and ${col("detail")}->>'ruleId' is null)`;
}

/**
 * Requests and blocked requests for an organization, or one agent of it: today so far, yesterday
 * up to the same time, and the last 24 hours by hour. Two queries over raw `agent_activity`
 * egress rows, on the (organization_id, vm_id, occurred_at) index.
 */
export async function egressCounts({
  organizationId,
  vmId,
  now = new Date(),
  timeZone = "UTC",
}: {
  organizationId: string;
  vmId?: string;
  now?: Date;
  timeZone?: string;
}): Promise<EgressCounts> {
  const { todayStart, yesterdayStart, yesterdayEnd } = dayWindows(now, timeZone);
  const offsetMs = zoneOffsetMs(now, timeZone);
  const hours = lastHours(now, 24, offsetMs);
  const scope = (since: Date) =>
    and(
      eq(agentActivity.organizationId, organizationId),
      vmId ? eq(agentActivity.vmId, vmId) : undefined,
      eq(agentActivity.source, "egress"),
      gte(agentActivity.occurredAt, since),
      lt(agentActivity.occurredAt, now),
      notBoxOwnCall(),
    );
  // Hours of the zone since the epoch. `occurred_at` is a timestamp without time zone holding UTC,
  // and `extract(epoch …)` reads it as UTC, where a Date from the driver would be read as local
  // time. The offset is inlined, a number we computed: as a bound parameter the SELECT and the
  // GROUP BY would carry two different ones, and Postgres would not see them as the same column.
  const hourExpr = sql<number>`floor((extract(epoch from ${agentActivity.occurredAt}) + ${sql.raw(String(Math.round(offsetMs / 1000)))}) / 3600)::int`;

  const [days, byHour] = await Promise.all([
    db
      .select({
        status: agentActivity.status,
        today: sql<number>`count(*) filter (where ${gte(agentActivity.occurredAt, todayStart)})::int`,
        yesterday: sql<number>`count(*) filter (where ${lt(agentActivity.occurredAt, yesterdayEnd)} and ${lt(agentActivity.occurredAt, todayStart)})::int`,
      })
      .from(agentActivity)
      .where(scope(yesterdayStart))
      .groupBy(agentActivity.status),
    db
      .select({ hour: hourExpr, status: agentActivity.status, n: sql<number>`count(*)::int` })
      .from(agentActivity)
      .where(scope(hours[0]!))
      .groupBy(hourExpr, agentActivity.status),
  ]);

  const today = emptyCounts();
  const yesterday = emptyCounts();
  for (const d of days) {
    addStatus(today, d.status, d.today);
    addStatus(yesterday, d.status, d.yesterday);
  }
  const hourly = hours.map((h) => ({ hour: h.toISOString(), ...emptyCounts() }));
  const first = (hours[0]!.getTime() + offsetMs) / HOUR_MS;
  for (const r of byHour) {
    const bucket = hourly[r.hour - first];
    if (bucket) addStatus(bucket, r.status, r.n);
  }
  return { today, yesterday, hourly };
}
