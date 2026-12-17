/**
 * The AI usage page's arithmetic (docs/features/ai-usage.md), on the client: the month's cells
 * summed for the agents picked, each agent's and the firewall's forecast to the end of the month,
 * the keys. Pure, so the agent picker needs no round trip and the numbers are tested.
 *
 * The forecast of an agent (or the firewall) is the average of its last 7 full days (fewer early in
 * the month; on the 1st, today so far scaled to a day), carried to the end of the month. "Billed"
 * is the list-price cost of what went through keys paid per use; subscriptions and the included
 * tokens bill nothing per token.
 */
import type { AiUsageData, UsageCell, UsageEntity, UsageKey } from "./ai-usage.schema";

export const FORECAST_DAYS = 7;

export type Agg = {
  calls: number;
  inp: number;
  out: number;
  cached: number;
  tok: number;
  /** At API list prices, of the cells that have a price. */
  api: number;
  /** Some cell had no price: `api` is a floor. */
  unpriced: boolean;
  billed: number;
  /** Month-end forecasts. */
  pTok: number;
  pApi: number;
  pBilled: number;
};

const zero = (): Agg => ({ calls: 0, inp: 0, out: 0, cached: 0, tok: 0, api: 0, unpriced: false, billed: 0, pTok: 0, pApi: 0, pBilled: 0 });

export function addAgg(a: Agg, b: Agg): Agg {
  return {
    calls: a.calls + b.calls,
    inp: a.inp + b.inp,
    out: a.out + b.out,
    cached: a.cached + b.cached,
    tok: a.tok + b.tok,
    api: a.api + b.api,
    unpriced: a.unpriced || b.unpriced,
    billed: a.billed + b.billed,
    pTok: a.pTok + b.pTok,
    pApi: a.pApi + b.pApi,
    pBilled: a.pBilled + b.pBilled,
  };
}

export const sumAggs = (list: Agg[]) => list.reduce(addAgg, zero());

/** One row of a table: a model on a key (and, for the firewall, a check). */
export type UsageLine = Agg & { id: string; key: UsageKey; model: string; activity: string };

export type EntityUsage = Agg & {
  entity: UsageEntity;
  lines: UsageLine[];
  /** Tokens per day of the month, index 0 = the 1st; actual up to today, forecast after. */
  series: number[];
  /** Tokens a day at the forecast's rate. */
  rate: number;
  /** Tokens per activity this month. */
  activities: Record<string, Agg>;
};

/**
 * The days the rate is read from: the last full days before today, up to 7, from the first day
 * with any use. Days before that (a new organization, an agent made this week) would read as zero.
 */
function basisDays(day: number, series: number[]): number[] {
  const first = series.findIndex((t) => t > 0) + 1;
  const out: number[] = [];
  if (first < 1) return out;
  for (let d = Math.max(first, day - FORECAST_DAYS); d < day; d++) out.push(d);
  return out;
}

function rateOf(series: number[], day: number, dayFraction: number): number {
  const basis = basisDays(day, series);
  if (basis.length) return basis.reduce((t, d) => t + series[d - 1], 0) / basis.length;
  // The 1st, or the first day of use: today so far, scaled to a whole day (not before an hour has gone).
  return series[day - 1] / Math.max(dayFraction, 1 / 24);
}

/** What one entity used this month, and its forecast. */
export function entityUsage(data: Pick<AiUsageData, "day" | "monthDays" | "dayFraction">, entity: UsageEntity, cells: UsageCell[], keys: Map<string, UsageKey>): EntityUsage {
  const series = Array.from({ length: data.monthDays }, () => 0);
  const lines = new Map<string, UsageLine>();
  const activities: Record<string, Agg> = {};
  for (const c of cells) {
    const key = keys.get(c.k) ?? { id: c.k, name: c.k, mask: null, kind: "api" as const };
    const tok = c.inp + c.out + c.cached;
    const api = c.api ?? 0;
    const cell: Agg = { ...zero(), calls: c.calls, inp: c.inp, out: c.out, cached: c.cached, tok, api, unpriced: c.api === null, billed: key.kind === "api" ? api : 0 };
    if (c.d >= 1 && c.d <= data.monthDays) series[c.d - 1] += tok;
    // The firewall's rows are its checks; an agent's, its models on each key.
    const id = entity.src === "fw" ? `${c.a}/${c.k}/${c.m}` : `${c.k}/${c.m}`;
    const prev = lines.get(id);
    lines.set(id, prev ? { ...addAgg(prev, cell), id, key, model: c.m, activity: prev.activity } : { ...cell, id, key, model: c.m, activity: c.a });
    activities[c.a] = addAgg(activities[c.a] ?? zero(), cell);
  }
  const rate = rateOf(series, data.day, data.dayFraction);
  for (let d = data.day + 1; d <= data.monthDays; d++) series[d - 1] = rate;
  const tok = [...lines.values()].reduce((t, l) => t + l.tok, 0);
  const projected = tok + rate * (data.monthDays - data.day + Math.max(0, 1 - data.dayFraction));
  // Each line grows with the entity: its share of the month so far is its share of the forecast.
  const f = tok > 0 ? projected / tok : 0;
  const withForecast = [...lines.values()]
    .map((l) => ({ ...l, pTok: l.tok * f, pApi: l.api * f, pBilled: l.billed * f }))
    .sort((a, b) => b.tok - a.tok);
  return { ...sumAggs(withForecast), entity, lines: withForecast, series, rate, activities };
}

export type KeyUsage = Agg & { key: UsageKey; agents: string[]; firewall: boolean };

export type UsageCalc = {
  ents: EntityUsage[];
  fw: EntityUsage | null;
  tot: { agents: Agg; fw: Agg; all: Agg };
  /** Tokens per day of the selection, actual then forecast. */
  series: number[];
  /** Last 7 days' average, times 30. */
  monthlyNeed: number;
  /** Full days the pace is read from (0: today's pace so far). */
  basisDays: number;
  /** The month-end forecast's spread: the forecast at the basis days' lowest and highest pace. */
  range: { low: number; high: number };
  byKey: KeyUsage[];
};

/** Every entity's usage, once: the picker filters these, it does not recompute them. */
export function allEntities(data: AiUsageData): { agents: EntityUsage[]; fw: EntityUsage | null } {
  const keys = new Map(data.keys.map((k) => [k.id, k]));
  const byEntity = new Map<string, UsageCell[]>();
  for (const c of data.cells) {
    const list = byEntity.get(c.e);
    if (list) list.push(c);
    else byEntity.set(c.e, [c]);
  }
  const agents = data.entities.filter((e) => e.src === "agent").map((e) => entityUsage(data, e, byEntity.get(e.id) ?? [], keys));
  const fwEntity = data.entities.find((e) => e.src === "fw");
  return { agents: agents.sort((a, b) => b.tok - a.tok || a.entity.name.localeCompare(b.entity.name)), fw: fwEntity ? entityUsage(data, fwEntity, byEntity.get(fwEntity.id) ?? [], keys) : null };
}

export function calc(data: AiUsageData, all: { agents: EntityUsage[]; fw: EntityUsage | null }, selected: ReadonlySet<string>, fwOn: boolean): UsageCalc {
  const ents = all.agents.filter((a) => selected.has(a.entity.id));
  const fw = fwOn ? all.fw : null;
  const counted = fw ? [...ents, fw] : ents;
  const series = Array.from({ length: data.monthDays }, (_, i) => counted.reduce((t, e) => t + e.series[i], 0));
  const rate = counted.reduce((t, e) => t + e.rate, 0);
  const basis = basisDays(data.day, series).map((d) => series[d - 1]);
  const used = counted.reduce((t, e) => t + e.tok, 0);
  const left = data.monthDays - data.day + Math.max(0, 1 - data.dayFraction);
  const range = basis.length ? { low: used + Math.min(...basis) * left, high: used + Math.max(...basis) * left } : { low: used + rate * left, high: used + rate * left };
  const keyRows = new Map<string, KeyUsage>();
  for (const e of counted) {
    for (const l of e.lines) {
      const prev = keyRows.get(l.key.id) ?? { ...zero(), key: l.key, agents: [], firewall: false };
      const next: KeyUsage = { ...addAgg(prev, l), key: l.key, agents: prev.agents, firewall: prev.firewall };
      if (e.entity.src === "fw") next.firewall = true;
      else if (!next.agents.includes(e.entity.name)) next.agents = [...next.agents, e.entity.name];
      keyRows.set(l.key.id, next);
    }
  }
  return {
    ents: ents.filter((e) => e.tok > 0),
    fw,
    tot: { agents: sumAggs(ents), fw: fw ? sumAggs([fw]) : zero(), all: sumAggs(counted) },
    series,
    monthlyNeed: rate * 30,
    basisDays: basis.length,
    range,
    byKey: [...keyRows.values()].filter((k) => k.tok > 0).sort((a, b) => b.tok - a.tok),
  };
}

/** `2026-10` → `October 2026`. */
export function monthLabel(key: string): string {
  return new Date(`${key}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** A usage page's link for a month; this month has none (`null`). */
export function monthHref(path: string, month: string | null): string {
  return month ? `${path}?month=${month}` : path;
}

/** `12.4M`, `830K`, `95`: the design's token figures. */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(Math.round(n));
}

/** `moonshotai/kimi-k2.6` → `kimi-k2.6`: the vendor is in the key's name already. */
export function modelLabel(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1);
}

/** `$1,234`, `$4.20`. */
export function fmtUsd(v: number): string {
  return `$${v >= 100 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2)}`;
}

/** The CSV the page exports: one line per agent or firewall, key, model and activity. No text. */
export function toCsv(data: AiUsageData): string {
  const names = new Map(data.entities.map((e) => [e.id, e.name]));
  const keys = new Map(data.keys.map((k) => [k.id, k.name]));
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  const day = (d: number) => new Date(new Date(data.monthStart).getTime() + (d - 1) * 86_400_000).toISOString().slice(0, 10);
  const head = ["date", "agent", "key", "model", "activity", "calls", "input", "cached", "output", ...(data.canSeeCost ? ["api_price_usd"] : [])];
  const lines = data.cells.map((c) =>
    [day(c.d), names.get(c.e) ?? c.e, keys.get(c.k) ?? c.k, c.m, c.a, c.calls, c.inp, c.cached, c.out, ...(data.canSeeCost ? [c.api === null ? "" : c.api.toFixed(6)] : [])].map((v) => q(String(v))).join(","),
  );
  return [head.join(","), ...lines].join("\n");
}

/**
 * What the MCP tools return (`ai_usage_get`, the agents' `ai_usage`): a month's totals (and, for
 * this month, the forecast), by agent, by firewall check and by key, without the per-day cells.
 * Dollars only when the reader may see them (they are null in the data otherwise).
 */
export function usageSummary(data: AiUsageData) {
  const all = allEntities(data);
  const c = calc(data, all, new Set(all.agents.map((a) => a.entity.id)), true);
  const cost = data.canSeeCost;
  const now = data.month.current;
  // An earlier month is complete: its "forecast" would only repeat what was used.
  const money = (a: Agg) =>
    cost ? { billedUsd: round(a.billed), atApiPricesUsd: round(a.api), ...(now ? { forecastBilledUsd: round(a.pBilled), forecastAtApiPricesUsd: round(a.pApi) } : {}) } : {};
  const tokens = (a: Agg) => ({ tokens: Math.round(a.tok), input: a.inp, cached: a.cached, output: a.out, ...(now ? { forecastTokens: Math.round(a.pTok) } : {}) });
  return {
    month: data.month.key,
    current: now,
    ...(now ? { day: data.day } : {}),
    monthDays: data.monthDays,
    monthsAvailable: data.month.options,
    ...(data.month.runsKept !== "all" ? { notKept: data.month.runsKept === "none" ? "Runs older than 35 days are not kept." : `Runs before ${data.month.runsFrom?.slice(0, 10)} are not kept.` } : {}),
    reporting: data.reporting,
    total: {
      ...tokens(c.tot.all),
      ...money(c.tot.all),
      ...(now ? { monthlyNeedTokens: Math.round(c.monthlyNeed), forecastRangeTokens: { low: Math.round(c.range.low), high: Math.round(c.range.high) } } : {}),
    },
    agents: c.ents.map((e) => ({ agentId: e.entity.id, name: e.entity.name, ...tokens(e), ...money(e), models: e.lines.map((l) => ({ model: l.model, key: l.key.name, kind: l.key.kind, ...tokens(l), ...money(l) })) })),
    firewall: c.fw ? { ...tokens(c.fw), ...money(c.fw), checks: c.fw.lines.map((l) => ({ check: l.activity, model: l.model, calls: l.calls, ...tokens(l), ...money(l) })) } : null,
    keys: c.byKey.map((k) => ({ key: k.key.name, kind: k.key.kind, usedBy: k.agents, firewall: k.firewall, ...tokens(k), ...money(k) })),
    included: now ? data.included : { on: data.included.on, usedInMonth: data.included.past ?? null, ...(data.included.past === null ? { notKept: "The included tokens' samples are kept 62 days." } : {}) },
    topupAmountsUsd: data.topupOnSale && now ? data.topupAmounts : [],
    pricesTakenAt: data.pricesTakenAt,
  };
}

const round = (v: number) => Math.round(v * 100) / 100;
