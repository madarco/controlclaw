import "server-only";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { firewallKeepsAutoApprove } from "@/app/(mitm)/lib/auto-approve.server";
import { ruleHourly } from "@/lib/db/schema/activity";
import { egressRule } from "@/lib/db/schema/mitm";
import { loadManagedEgressRules } from "@/app/(mitm)/lib/managed-egress.server";
import { MANAGED_EGRESS_ID_PREFIX } from "@controlclaw/console-ui/lib/managed-egress";
import { securityRule } from "@/lib/db/schema/permissions";
import { EGRESS_HOURLY_RETENTION_MONTHS } from "@/app/(mitm)/lib/firewall-stats";
import { RULE_TYPE_LABELS, type RuleType } from "./security-rules-list";
import {
  DEFAULT_KEY,
  DEFAULT_NAMES,
  EMAIL_NAMES,
  NAME_KEY_PREFIX,
  RANGE_HOURS,
  RULE_OUTCOMES,
  SERIES_BARS,
  addSeries,
  autoDetail,
  barHours,
  builtinDetail,
  emptyCounts,
  groupHits,
  hitsFromActivity,
  hourOf,
  rangeSince,
  websitesDetail,
  type InsertedActivity,
  type RuleActivityItem,
  type RuleHit,
  type RuleOverviewItem,
  type RuleMetricRange,
  type RuleOutcome,
} from "./rule-metrics";

/**
 * Matches per Security rule (docs/plans/rule-metrics.md): adding them to `rule_hourly` at ingest
 * and when a permission request is decided, reading them for the Firewall page, Security rules and
 * the MCP tool, and the nightly prune.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Db = Tx | typeof db;

const PRUNE_BATCH = 5000;
const PRUNE_MAX_BATCHES = 200;

/** Adds matches to the rollup, one upsert for all of them. Call it in the transaction that wrote the rows they come from. */
export async function bumpRuleHourly(tx: Db, organizationId: string, hits: readonly RuleHit[]): Promise<number> {
  const groups = groupHits(hits);
  if (groups.length === 0) return 0;
  await tx
    .insert(ruleHourly)
    .values(groups.map((g) => ({ organizationId, ...g })))
    .onConflictDoUpdate({
      target: [ruleHourly.organizationId, ruleHourly.vmId, ruleHourly.hour, ruleHourly.ruleType, ruleHourly.ruleKey, ruleHourly.outcome],
      set: {
        count: sql`${ruleHourly.count} + excluded.count`,
        lastAt: sql`greatest(${ruleHourly.lastAt}, excluded.last_at)`,
        name: sql`coalesce(excluded.name, ${ruleHourly.name})`,
      },
    });
  return groups.length;
}

/**
 * The matches in the rows one ingest batch inserted, added to the rollup. A record from a firewall
 * that sends no rule id is matched to the organization's Websites rule by its label, when exactly
 * one rule has it.
 */
export async function bumpRuleHourlyFromActivity(tx: Db, organizationId: string, rows: readonly InsertedActivity[]): Promise<number> {
  // Only records from a firewall that sends no ids (no `ruleId` key at all) are matched by label.
  const needsNames = rows.some((r) => r.source === "egress" && !("ruleId" in (r.detail ?? {})) && typeof r.detail?.rule === "string" && r.detail.rule && r.detail.rule !== "email");
  const byLabel = new Map<string, string | null>();
  if (needsNames) {
    const rules = await tx.select({ id: egressRule.id, name: egressRule.name, matchDomain: egressRule.matchDomain }).from(egressRule).where(eq(egressRule.organizationId, organizationId));
    for (const r of rules) {
      // The proxy labels a record with the rule's name, or its domain when the name is empty.
      const label = r.name || r.matchDomain;
      byLabel.set(label, byLabel.has(label) ? null : r.id);
    }
  }
  return bumpRuleHourly(tx, organizationId, hitsFromActivity(rows, (label) => byLabel.get(label) ?? null));
}

/** The nightly prune step: rollup rows older than 13 months, as for `egress_hourly`. */
export async function pruneRuleHourly(now = new Date()): Promise<{ deleted: number; cutoff: string }> {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - EGRESS_HOURLY_RETENTION_MONTHS, now.getUTCDate()));
  let deleted = 0;
  for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
    const res = await db.execute(sql`delete from ${ruleHourly} where ctid in (select ctid from ${ruleHourly} where ${lt(ruleHourly.hour, cutoff)} limit ${PRUNE_BATCH})`);
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < PRUNE_BATCH) break;
  }
  return { deleted, cutoff: cutoff.toISOString() };
}

/**
 * Every rule that matched in the range, with its counts per outcome and its newest match, the
 * grey rows included. Names: Websites and Auto approve from their tables (a rule gone from them is
 * `deleted`), Messages and Integrations from the last name a record carried.
 */
export async function ruleActivity(organizationId: string, range: RuleMetricRange, now = new Date(), vmId?: string | null): Promise<RuleActivityItem[]> {
  return readActivity(organizationId, range, now, vmId ?? null, false);
}

/**
 * The Firewall page's "Most used rules" and "Security rules" (T-183): every rule that matched in the
 * range, as `ruleActivity` reads them, plus a line saying what each does (Websites, Auto approve and
 * the grey rows; Messages and Integrations rules live on the firewall, the page fills those in) and
 * its matches per sparkline bar. Two queries on `rule_hourly`, both on (organization, hour).
 */
export async function ruleOverview(organizationId: string, range: RuleMetricRange, now = new Date()): Promise<RuleOverviewItem[]> {
  return readActivity(organizationId, range, now, null, true);
}

async function readActivity(organizationId: string, range: RuleMetricRange, now: Date, vmId: string | null, overview: false): Promise<RuleActivityItem[]>;
async function readActivity(organizationId: string, range: RuleMetricRange, now: Date, vmId: string | null, overview: true): Promise<RuleOverviewItem[]>;
async function readActivity(organizationId: string, range: RuleMetricRange, now: Date, vmId: string | null, overview: boolean): Promise<Array<RuleActivityItem | RuleOverviewItem>> {
  const since = rangeSince(range, now);
  const where = and(eq(ruleHourly.organizationId, organizationId), gte(ruleHourly.hour, since), ...(vmId ? [eq(ruleHourly.vmId, vmId)] : []));
  const bar = barHours(range) * 3600;
  const [rows, bars] = await Promise.all([
    db
    .select({
      type: ruleHourly.ruleType,
      key: ruleHourly.ruleKey,
      outcome: ruleHourly.outcome,
      count: sql<number>`sum(${ruleHourly.count})::int`,
      lastAt: sql<Date>`max(${ruleHourly.lastAt})`,
      name: sql<string | null>`(array_agg(${ruleHourly.name} order by ${ruleHourly.hour} desc) filter (where ${ruleHourly.name} is not null))[1]`,
    })
    .from(ruleHourly)
    .where(where)
    .groupBy(ruleHourly.ruleType, ruleHourly.ruleKey, ruleHourly.outcome),
    overview
      ? db
          .select({
            type: ruleHourly.ruleType,
            key: ruleHourly.ruleKey,
            bar: sql<number>`floor((extract(epoch from ${ruleHourly.hour}) - ${since.getTime() / 1000}::bigint) / ${bar}::int)::int`.as("bar"),
            count: sql<number>`sum(${ruleHourly.count})::int`,
          })
          .from(ruleHourly)
          .where(where)
          .groupBy(ruleHourly.ruleType, ruleHourly.ruleKey, sql`bar`)
      : Promise.resolve([]),
  ]);
  if (rows.length === 0) return [];
  const series = new Map<string, number[]>();
  for (const b of bars) {
    if (b.bar < 0 || b.bar >= SERIES_BARS) continue;
    const k = `${b.type}:${b.key}`;
    const line = series.get(k) ?? new Array<number>(SERIES_BARS).fill(0);
    line[b.bar] += b.count;
    series.set(k, line);
  }

  const ids = (t: RuleType) => [...new Set(rows.filter((r) => r.type === t && r.key !== DEFAULT_KEY).map((r) => r.key))];
  // A firewall that keeps the Auto approve rules names them on the records it sends, as the
  // Messages and Integrations rules are named (the table names only what was counted before it did);
  // whether one was deleted is for the tab to say, which reads the firewall's list.
  const autosOnFirewall = ids("auto").length > 0 && (await firewallKeepsAutoApprove(organizationId));
  const [sites, autos] = await Promise.all([
    ids("websites").length
      ? db
          .select({ id: egressRule.id, name: egressRule.name, matchDomain: egressRule.matchDomain, matchPath: egressRule.matchPath, matchMethod: egressRule.matchMethod, effect: egressRule.effect, exit: egressRule.exit })
          .from(egressRule)
          .where(and(eq(egressRule.organizationId, organizationId), inArray(egressRule.id, ids("websites"))))
      : [],
    ids("auto").length
      ? db
          .select({ id: securityRule.id, name: securityRule.name, effect: securityRule.effect, description: securityRule.description, condDisplay: securityRule.condDisplay })
          .from(securityRule)
          .where(and(eq(securityRule.organizationId, organizationId), inArray(securityRule.id, ids("auto"))))
      : [],
  ]);
  // The rules added for providers and channels are no rows: their names come from the settings that make them.
  const managed = ids("websites").some((id) => id.startsWith(MANAGED_EGRESS_ID_PREFIX)) ? await loadManagedEgressRules(organizationId) : [];
  const siteName = new Map([...sites.map((s) => [s.id, s.name || s.matchDomain] as const), ...managed.map((m) => [m.id, m.name] as const)]);
  const autoName = new Map(autos.map((a) => [a.id, a.name]));
  const ruleDetail = new Map<string, string>([
    ...sites.map((s) => [`websites:${s.id}`, websitesDetail(s)] as const),
    ...managed.map((m) => [`websites:${m.id}`, websitesDetail({ effect: "allow", matchDomain: m.matchDomain, matchPath: m.matchPath, matchMethod: null })] as const),
    ...autos.map((a) => [`auto:${a.id}`, autoDetail(a)] as const),
  ]);

  // The last name a record carried, over every outcome of the rule: the newest one wins.
  const lastName = new Map<string, { name: string; at: number }>();
  for (const r of rows) {
    const at = new Date(r.lastAt).getTime();
    const k = `${r.type}:${r.key}`;
    if (r.name && (lastName.get(k)?.at ?? -1) < at) lastName.set(k, { name: r.name, at });
  }

  const items = new Map<string, RuleActivityItem>();
  for (const r of rows) {
    const type = r.type as RuleType;
    const k = `${type}:${r.key}`;
    let item = items.get(k);
    if (!item) {
      const builtin = r.key === DEFAULT_KEY || type === "email";
      const byName = r.key.startsWith(NAME_KEY_PREFIX);
      const known =
        type === "websites" ? siteName.get(r.key) : type === "auto" ? (autosOnFirewall ? (lastName.get(k)?.name ?? autoName.get(r.key)) : autoName.get(r.key)) : undefined;
      const deleted = !builtin && (type === "websites" || (type === "auto" && !autosOnFirewall)) && known === undefined;
      const name =
        type === "email"
          ? (EMAIL_NAMES[r.key] ?? "Everyone else")
          : builtin
            ? (DEFAULT_NAMES[type] ?? "No rule")
            : (known ?? lastName.get(k)?.name ?? (byName ? r.key.slice(NAME_KEY_PREFIX.length) : `${RULE_TYPE_LABELS[type]} rule`));
      item = { type, key: r.key, ruleId: builtin || byName ? null : r.key, name, builtin, deleted, counts: emptyCounts(), total: 0, lastAt: new Date(0).toISOString() };
      items.set(k, item);
    }
    if ((RULE_OUTCOMES as readonly string[]).includes(r.outcome)) item.counts[r.outcome as RuleOutcome] += r.count;
    item.total += r.count;
    const at = new Date(r.lastAt).toISOString();
    if (at > item.lastAt) item.lastAt = at;
  }
  // An Integrations rule counted by name (an older firewall, or the backfill) and by id since is one
  // rule: the name-keyed counts go to the rule that now carries that name, when exactly one does.
  const appIds = new Map<string, RuleActivityItem | null>();
  for (const i of items.values()) if (i.type === "apps" && i.ruleId) appIds.set(i.name, appIds.has(i.name) ? null : i);
  for (const [k, i] of items) {
    if (i.type !== "apps" || !i.key.startsWith(NAME_KEY_PREFIX)) continue;
    const into = appIds.get(i.name);
    if (!into) continue;
    for (const o of RULE_OUTCOMES) into.counts[o] += i.counts[o];
    into.total += i.total;
    if (i.lastAt > into.lastAt) into.lastAt = i.lastAt;
    items.delete(k);
    if (overview) series.set(`apps:${into.key}`, addSeries(series.get(`apps:${into.key}`) ?? [], series.get(k) ?? []));
  }
  if (!overview) return [...items.values()];
  return [...items.values()].map((i) => ({
    ...i,
    detail: i.builtin ? builtinDetail(i.type, i.key, i.counts) : (ruleDetail.get(`${i.type}:${i.key}`) ?? null),
    series: series.get(`${i.type}:${i.key}`) ?? new Array<number>(SERIES_BARS).fill(0),
  }));
}

/** Each rule's total in the range by id, for the old count tools (Messages by id, Auto approve by name). */
export async function ruleTotals(organizationId: string, type: RuleType, range: RuleMetricRange, outcomes?: readonly RuleOutcome[], now = new Date()): Promise<Record<string, number>> {
  const since = hourOf(new Date(now.getTime() - (RANGE_HOURS[range] - 1) * 3_600_000));
  const rows = await db
    .select({ key: ruleHourly.ruleKey, n: sql<number>`sum(${ruleHourly.count})::int` })
    .from(ruleHourly)
    .where(
      and(
        eq(ruleHourly.organizationId, organizationId),
        eq(ruleHourly.ruleType, type),
        gte(ruleHourly.hour, since),
        ...(outcomes ? [inArray(ruleHourly.outcome, [...outcomes])] : []),
      ),
    )
    .groupBy(ruleHourly.ruleKey);
  return Object.fromEntries(rows.filter((r) => r.key !== DEFAULT_KEY).map((r) => [r.key, r.n]));
}
