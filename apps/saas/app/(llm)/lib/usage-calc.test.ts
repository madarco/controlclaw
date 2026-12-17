/**
 * Unit tests for the AI usage page's arithmetic (no DB).
 * Run: npx tsx "app/(llm)/lib/usage-calc.test.ts"
 */
import assert from "node:assert/strict";
import type { AiUsageData, UsageCell } from "./ai-usage.schema";
import { allEntities, calc, fmtTokens, fmtUsd, monthHref, monthLabel, toCsv, usageSummary } from "./usage-calc";

let fails = 0;
const t = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fails++;
    console.log(`  ❌ ${name} — ${(e as Error).message}`);
  }
};

const cell = (e: string, k: string, d: number, inp: number, api: number | null = inp / 1_000_000, more: Partial<UsageCell> = {}): UsageCell => ({ e, k, m: "kimi", a: "chat", d, calls: 1, inp, out: 0, cached: 0, api, ...more });

function data(cells: UsageCell[], over: Partial<AiUsageData> = {}): AiUsageData {
  return {
    monthStart: "2026-11-01T00:00:00.000Z",
    month: { key: "2026-11", current: true, options: ["2026-11"], runsKept: "all", runsFrom: null },
    day: 11,
    monthDays: 30,
    dayFraction: 1,
    pricesTakenAt: "2026-11-13",
    canSeeCost: true,
    canBuy: true,
    topupOnSale: true,
    topupAmounts: [10, 25, 50],
    keys: [
      { id: "included", name: "Included AI tokens", mask: "ControlClaw", kind: "incl" },
      { id: "anthropic", name: "Anthropic API key", mask: "…x9Qd", kind: "api" },
      { id: "openai_codex", name: "ChatGPT subscription", mask: null, kind: "sub" },
    ],
    entities: [
      { id: "a1", name: "sales", src: "agent" },
      { id: "a2", name: "support", src: "agent" },
      { id: "a3", name: "idle", src: "agent" },
      { id: "fw", name: "Firewall", src: "fw" },
    ],
    cells,
    included: { on: true, available: true, state: "active", includedTokens: 5_000_000, topupTokens: 0, topupLeftTokens: 0, usedTokens: 0, resetsAt: "2026-12-01T00:00:00.000Z", otherTokens: 0, forecast: null },
    topups: [],
    runs: null,
    runsByActivity: null,
    reporting: true,
    ...over,
  };
}

console.log("AI usage page arithmetic");

// a1: 1M a day on the Anthropic key, days 1-10 and today (11, a full day).
const steady = Array.from({ length: 11 }, (_, i) => cell("a1", "anthropic", i + 1, 1_000_000, 3));
const d = data([...steady, cell("a2", "openai_codex", 10, 700_000, 2), cell("fw", "included", 10, 100_000, 0.1, { a: "requests", calls: 40 })]);
const all = allEntities(d);

t("an agent's month is carried forward at its last 7 days' pace", () => {
  const a1 = all.agents.find((a) => a.entity.id === "a1")!;
  assert.equal(a1.tok, 11_000_000);
  assert.equal(a1.rate, 1_000_000);
  assert.equal(Math.round(a1.pTok), 30_000_000, "11M so far, 19 more days at 1M");
  assert.equal(a1.series[29], 1_000_000);
  assert.equal(a1.billed, 33, "a key paid per use is billed at list price");
  assert.equal(Math.round(a1.pBilled), 90);
});

t("a subscription bills nothing but has a price at the API", () => {
  const a2 = all.agents.find((a) => a.entity.id === "a2")!;
  assert.equal(a2.billed, 0);
  assert.equal(a2.api, 2);
});

t("the picker keeps agents with no usage out of the tables but not out of the list", () => {
  assert.equal(all.agents.length, 3);
  const c = calc(d, all, new Set(["a1", "a2", "a3"]), true);
  assert.deepEqual(c.ents.map((e) => e.entity.id), ["a1", "a2"]);
});

t("the firewall is counted only when it is included", () => {
  const withFw = calc(d, all, new Set(["a1"]), true);
  const without = calc(d, all, new Set(["a1"]), false);
  assert.equal(withFw.tot.all.tok - without.tot.all.tok, 100_000);
  assert.equal(without.fw, null);
  assert.equal(withFw.fw!.lines[0].calls, 40);
  assert.equal(withFw.fw!.lines[0].activity, "requests");
});

t("keys gather who used them", () => {
  const c = calc(d, all, new Set(["a1", "a2"]), true);
  const incl = c.byKey.find((k) => k.key.id === "included")!;
  assert.equal(incl.firewall, true);
  assert.deepEqual(c.byKey.find((k) => k.key.id === "anthropic")!.agents, ["sales"]);
});

t("monthly need is the pace times 30, and the range brackets the forecast", () => {
  const c = calc(d, all, new Set(["a1"]), false);
  assert.equal(c.monthlyNeed, 30_000_000);
  assert.equal(c.range.low, 30_000_000);
  assert.equal(c.range.high, 30_000_000);
});

t("on the 1st, today so far is scaled to a day", () => {
  const first = data([cell("a1", "anthropic", 1, 250_000)], { day: 1, dayFraction: 0.25 });
  const a1 = allEntities(first).agents.find((a) => a.entity.id === "a1")!;
  assert.equal(a1.rate, 1_000_000);
});

t("a cell with no price makes the cost a floor, not zero by mistake", () => {
  const nd = data([cell("a1", "anthropic", 5, 1000, null)]);
  const a1 = allEntities(nd).agents.find((a) => a.entity.id === "a1")!;
  assert.equal(a1.unpriced, true);
});

t("the CSV names agents and keys and leaves out dollars for members", () => {
  const csv = toCsv(data([cell("a1", "anthropic", 3, 10)], { canSeeCost: false }));
  assert.equal(csv.split("\n")[1], "2026-11-03,sales,Anthropic API key,kimi,chat,1,10,0,0");
  assert.ok(!csv.includes("api_price_usd"));
});

t("figures read like the design", () => {
  assert.equal(fmtTokens(12_400_000), "12.4M");
  assert.equal(fmtTokens(2_345_000), "2.35M");
  assert.equal(fmtTokens(830_400), "830K");
  assert.equal(fmtUsd(4.2), "$4.20");
  assert.equal(fmtUsd(1234.4), "$1,234");
});

t("a new organization's pace comes from its days of use, not the empty days before", () => {
  // First use today, day 14, half gone: 37K so far. The days 7-13 before it existed are not zeros.
  const d = data([cell("a1", "included", 14, 37_000)], { day: 14, dayFraction: 0.5 });
  const c = calc(d, allEntities(d), new Set(["a1", "a2"]), true);
  assert.equal(c.basisDays, 0);
  assert.equal(Math.round(c.monthlyNeed), 74_000 * 30);
  // A second day: day 13 counts, the days before it still do not.
  const d2 = data([cell("a1", "included", 13, 20_000), cell("a1", "included", 14, 5_000)], { day: 14, dayFraction: 0.5 });
  const c2 = calc(d2, allEntities(d2), new Set(["a1", "a2"]), true);
  assert.equal(c2.basisDays, 1);
  assert.equal(Math.round(c2.monthlyNeed), 20_000 * 30);
});

t("an earlier month is complete: its forecast is what was used, and the summary has none", () => {
  // October: 31 days, used every day; the server sends day = monthDays and a whole last day.
  const oct = Array.from({ length: 31 }, (_, i) => cell("a1", "anthropic", i + 1, 1_000_000, 3));
  const past = data(oct, {
    monthStart: "2026-10-01T00:00:00.000Z",
    month: { key: "2026-10", current: false, options: ["2026-11", "2026-10"], runsKept: "part", runsFrom: "2026-10-12T09:00:00.000Z" },
    day: 31,
    monthDays: 31,
    dayFraction: 1,
  });
  const c = calc(past, allEntities(past), new Set(["a1"]), true);
  assert.equal(c.tot.all.tok, 31_000_000);
  assert.equal(c.tot.all.pTok, c.tot.all.tok, "nothing is left of the month to forecast");
  assert.equal(c.tot.all.billed, 93);
  const s = usageSummary(past);
  assert.equal(s.month, "2026-10");
  assert.equal(s.current, false);
  assert.equal("forecastTokens" in s.total, false);
  assert.equal("monthlyNeedTokens" in s.total, false);
  assert.equal((s.total as { billedUsd?: number }).billedUsd, 93);
  assert.match(String(s.notKept), /before 2026-10-12/);
  assert.deepEqual(s.topupAmountsUsd, []);
  assert.equal("forecastTokens" in usageSummary(d).total, true, "this month keeps its forecast");
});

t("months read and link as people expect", () => {
  assert.equal(monthLabel("2026-10"), "October 2026");
  assert.equal(monthHref("/dashboard/ai-usage", null), "/dashboard/ai-usage");
  assert.equal(monthHref("/dashboard/ai-usage/vm1", "2026-10"), "/dashboard/ai-usage/vm1?month=2026-10");
});

if (fails) {
  console.log(`\n${fails} failed`);
  process.exit(1);
}
