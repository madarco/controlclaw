"use client";

import React, { useMemo, useState } from "react";
import { useSelfHosted } from "@/lib/self-hosted-context";
import Link from "next/link";
import { Activity, BarChart3, Bot, ChevronRight, Download, Info, KeyRound, ShieldCheck, Sparkles, TrendingUp, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { StatCard, StatGrid } from "@/app/(dashboard)/components/StatCard";
import { Badge, Card, EmptyState, KV, Sec, StatusLine, UsageBar } from "@/app/(dashboard)/components/console-ui";
import type { AiUsageData } from "../lib/ai-usage.schema";
import { allEntities, calc, fmtTokens, fmtUsd, modelLabel, monthHref, monthLabel, toCsv, type EntityUsage, type UsageCalc } from "../lib/usage-calc";
import { UsageDailyChart, type ChartView } from "./UsageDailyChart";
import { AgentPicker, AtApi, Billed, CHECK_LABEL, KindBadge, MonthPicker, Share, TopupButton, goToTopup } from "./usage-ui";

/**
 * The AI usage page, "Usage and cost" (docs/features/ai-usage.md; the owner's design, Console v3
 * `p-usage.jsx`): a month's tokens of the agents picked and the firewall, the tables by agent, check
 * and key, and the included tokens. This month also has the forecast to its end and the top-ups; an
 * earlier month is complete and says what of it is no longer kept.
 */

const AGENT_COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-5)", "var(--series-6)"];
const FW_COLOR = "var(--series-4)";
const OTHER_COLOR = "var(--series-other)";

/** The picked agents and the firewall switch survive going into an agent's page and back. */
const remembered: { sel: Set<string> | null; fw: boolean } = { sel: null, fw: true };

const rate = (o: { api: number; tok: number }) => (o.tok ? o.api / o.tok : 0);

export function AiUsageView({ data, topup }: { data: AiUsageData; topup: { suggested: number | null; done: boolean } }) {
  const selfHosted = useSelfHosted();
  const all = useMemo(() => allEntities(data), [data]);
  const allIds = useMemo(() => all.agents.map((a) => a.entity.id), [all]);
  const [sel, setSelRaw] = useState<Set<string>>(() => remembered.sel ?? new Set(allIds));
  const [fwOn, setFwRaw] = useState(remembered.fw);
  const setSel = (s: Set<string>) => {
    remembered.sel = s;
    setSelRaw(s);
  };
  const setFwOn = (v: boolean) => {
    remembered.fw = v;
    setFwRaw(v);
  };
  const C = useMemo(() => calc(data, all, sel, fwOn && !!all.fw), [data, all, sel, fwOn]);
  const filtered = sel.size !== allIds.length || (!fwOn && !!all.fw);
  const reset = () => {
    setSel(new Set(allIds));
    setFwOn(true);
  };
  const cost = data.canSeeCost;
  const { tot } = C;
  const nApi = C.byKey.filter((k) => k.key.kind === "api").length;
  const picked = all.agents.filter((a) => sel.has(a.entity.id));
  const now = data.month.current;
  const inMonth = now ? "this month" : `in ${monthLabel(data.month.key)}`;

  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob([toCsv(data)], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `ai-usage-${data.monthStart.slice(0, 7)}.csv` });
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div data-testid="ai-usage-page">
      <PageHead
        title="Usage"
        serifAccent="and cost"
        sub={`Every token your agents and the firewall used ${inMonth}, by agent, by check and by key.`}
        actions={
          <>
            <AgentPicker agents={all.agents} selected={sel} onSelected={setSel} firewall={all.fw} fwOn={fwOn} onFwOn={setFwOn} />
            <MonthPicker month={data.month} path="/dashboard/ai-usage" />
            <Button variant="outline" onClick={exportCsv} disabled={!data.cells.length} data-testid="ai-usage-export">
              <Download className="h-3.5 w-3.5" /> Export CSV
            </Button>
          </>
        }
      />

      {topup.done ? (
        <StatusLine tone="ok" className="mb-4" data-testid="ai-usage-topup-ok">
          Thanks: your AI credit is being added. Agents that had run out answer again within a minute.
        </StatusLine>
      ) : null}

      {filtered ? (
        <div className="-mt-2 mb-[18px] flex flex-wrap items-center gap-1.5" data-testid="ai-usage-filter">
          <span className="text-[12.5px] text-ink-2">Showing</span>
          {sel.size === allIds.length ? (
            <Badge>All {allIds.length} agents</Badge>
          ) : (
            picked.slice(0, 8).map((e) => (
              <button
                key={e.entity.id}
                type="button"
                aria-label={`Remove ${e.entity.name}`}
                className="inline-flex h-[24px] items-center gap-1 rounded-full border border-line bg-surface px-[10px] text-[12px] text-ink hover:bg-bg-2"
                onClick={() => {
                  const s = new Set(sel);
                  s.delete(e.entity.id);
                  setSel(s);
                }}
              >
                {e.entity.name} <X className="h-3 w-3 text-ink-2" />
              </button>
            ))
          )}
          {sel.size !== allIds.length && picked.length > 8 ? <Badge>+{picked.length - 8} more</Badge> : null}
          {sel.size === 0 ? <Badge>No agents</Badge> : null}
          {all.fw ? <Badge>{fwOn ? "Firewall included" : "Firewall left out"}</Badge> : null}
          <button type="button" className="text-[12.5px] font-medium text-brand hover:underline" onClick={reset}>
            Reset
          </button>
        </div>
      ) : null}

      {!data.reporting && now ? (
        <StatusLine tone="neutral" className="mb-4" data-testid="ai-usage-not-reporting">
          Your agents and firewall report their usage once they run the latest update.{selfHosted ? null : " Until then only the included tokens’ total below is known."}
        </StatusLine>
      ) : !data.reporting ? (
        <StatusLine tone="neutral" className="mb-4" data-testid="ai-usage-not-reporting">
          No usage was reported {inMonth}.
        </StatusLine>
      ) : null}

      {tot.all.tok === 0 && data.reporting ? (
        <Card>
          <EmptyState icon={BarChart3} title="Nothing selected" action={<Button variant="outline" size="sm" onClick={reset}>Show everything</Button>}>
            Pick at least one agent, or include the firewall, to see usage.
          </EmptyState>
        </Card>
      ) : null}

      {tot.all.tok > 0 ? (
        <>
          <StatGrid className="max-sm:grid-cols-2">
            <StatCard
              icon={Zap}
              label={now ? "Tokens this month" : "Tokens"}
              value={fmtTokens(tot.all.tok)}
              sub={`${C.ents.length ? `Agents ${fmtTokens(tot.agents.tok)}` : "No agents"}${C.fw ? ` · Firewall ${fmtTokens(tot.fw.tok)}` : ""}`}
            />
            {cost ? (
              <>
                <StatCard icon={KeyRound} label={now ? "Billed so far" : "Billed"} value={fmtUsd(tot.all.billed)} sub={nApi ? `On ${nApi} pay-per-use ${nApi === 1 ? "key" : "keys"}` : "Nothing is pay per use"} />
                <StatCard icon={Sparkles} tone="allow" label="Covered by plans" value={fmtUsd(tot.all.api - tot.all.billed)} sub="Estimated at API prices" />
              </>
            ) : (
              <>
                <StatCard icon={Bot} label="Agents" value={fmtTokens(tot.agents.tok)} sub={`${C.ents.length} with usage`} />
                <StatCard icon={ShieldCheck} label="Firewall" value={fmtTokens(tot.fw.tok)} sub="Its own AI checks" />
              </>
            )}
            {now ? (
              <StatCard
                icon={TrendingUp}
                tone="ask"
                label="Forecast for the month"
                value={fmtTokens(tot.all.pTok)}
                sub={cost ? `${fmtUsd(tot.all.pBilled)} billed · ${fmtUsd(tot.all.pApi)} at API prices` : "At the last 7 days’ pace"}
              />
            ) : (
              <StatCard icon={Activity} label="Model calls" value={tot.all.calls.toLocaleString("en-US")} sub={monthLabel(data.month.key)} />
            )}
          </StatGrid>
          <div className="mt-[14px]">
            <UsageDailyChart day={data.day} monthDays={data.monthDays} views={mainViews(C)} showCost={cost} past={!now} />
          </div>
        </>
      ) : null}

      {now ? (
        <Sec id="us-forecast" icon={TrendingUp} title="Monthly need" sub="Projected from the last 7 days. It updates every day.">
          <div className="grid items-start gap-3 lg:grid-cols-[1.45fr_1fr]">
            {tot.all.tok > 0 ? <NeedCard C={C} cost={cost} /> : null}
            {/* No included AI on a self-hosted console (docs/features/self-hosted.md). */}
            {selfHosted && !data.included.on ? null : <IncludedCard data={data} suggested={topup.suggested} />}
          </div>
        </Sec>
      ) : data.included.on || data.included.past ? (
        <Sec id="us-included" icon={Sparkles} title="Included AI tokens" sub={`What the plan’s included tokens covered ${inMonth}.`}>
          <div className="grid items-start gap-3 lg:grid-cols-2">
            <PastIncludedCard data={data} />
          </div>
        </Sec>
      ) : null}

      {C.ents.length > 0 ? (
        <Sec id="us-agents" icon={Bot} title="Agents" sub="Highest spend first. Open a row for its models and keys, or Details for the full spend of one agent.">
          <AgentsTable C={C} cost={cost} month={now ? null : data.month.key} />
        </Sec>
      ) : null}
      {C.fw && C.fw.tok > 0 ? (
        <Sec id="us-firewall" icon={ShieldCheck} title="Firewall" sub="Tokens the firewall spends on its own AI checks, for the whole organization. These never count against your agents.">
          <FirewallTable fw={C.fw} cost={cost} />
        </Sec>
      ) : null}
      {C.byKey.length ? (
        <Sec id="us-keys" icon={KeyRound} title="By key" sub="Everything selected, grouped by the key or plan that paid for it.">
          <KeysTable C={C} cost={cost} forecast={now} />
          {cost ? (
          <p className="flex max-w-[86ch] items-start gap-2 text-[12.5px] text-pretty text-ink-2">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Plans and included tokens aren’t billed per token. For those, “At API prices” is an estimate of what the same usage would cost with a pay-per-use key, from each model’s list price
            per million input, cached and output tokens (prices of {data.pricesTakenAt}). Your provider’s bill is the real one.
          </p>
          ) : null}
        </Sec>
      ) : null}
    </div>
  );
}

function mainViews(C: UsageCalc): ChartView[] {
  const { ents, fw, tot } = C;
  const fwSeg = fw ? [{ id: "fw", label: "Firewall", color: FW_COLOR, rate: rate(fw) }] : [];
  const top = ents.slice(0, 5);
  const rest = ents.slice(5);
  const restAgg = { tok: rest.reduce((a, e) => a + e.tok, 0), api: rest.reduce((a, e) => a + e.api, 0) };
  const sumAt = (list: EntityUsage[], i: number) => list.reduce((a, e) => a + e.series[i], 0);
  return [
    {
      label: "By source",
      segs: [...(ents.length ? [{ id: "agents", label: ents.length === 1 ? ents[0].entity.name : "Agents", color: AGENT_COLORS[0], rate: rate(tot.agents) }] : []), ...fwSeg],
      get: (i, id) => (id === "fw" ? (fw?.series[i] ?? 0) : sumAt(ents, i)),
    },
    {
      label: "By agent",
      segs: [
        ...top.map((e, i) => ({ id: e.entity.id, label: e.entity.name, color: AGENT_COLORS[i], rate: rate(e) })),
        ...(rest.length ? [{ id: "~rest", label: `${rest.length} other agents`, color: OTHER_COLOR, rate: rate(restAgg) }] : []),
        ...fwSeg,
      ],
      get: (i, id) => (id === "fw" ? (fw?.series[i] ?? 0) : id === "~rest" ? sumAt(rest, i) : (top.find((e) => e.entity.id === id)?.series[i] ?? 0)),
    },
  ];
}

function NeedCard({ C, cost }: { C: UsageCalc; cost: boolean }) {
  const p = C.tot.all;
  return (
    <Card className="px-4 py-4 sm:px-5" data-testid="ai-usage-need">
      <div className="mb-1.5 grid grid-cols-2 gap-5 border-b border-line pb-4">
        <div>
          <div className="text-[11.5px] font-semibold tracking-[0.04em] text-ink-2 uppercase">Month-end forecast</div>
          <div className="mt-1.5 mb-[3px] text-[31px] leading-[1.1] font-semibold tracking-[-0.03em] text-ink tabular-nums">{fmtTokens(p.pTok)}</div>
          <div className="text-[12.5px] text-ink-2">
            between {fmtTokens(C.range.low)} and {fmtTokens(C.range.high)} tokens
          </div>
        </div>
        <div>
          <div className="text-[11.5px] font-semibold tracking-[0.04em] text-ink-2 uppercase">Monthly need at this pace</div>
          <div className="mt-1.5 mb-[3px] text-[31px] leading-[1.1] font-semibold tracking-[-0.03em] text-ink tabular-nums">{fmtTokens(C.monthlyNeed)}</div>
          <div className="text-[12.5px] text-ink-2">{C.basisDays ? `last ${C.basisDays === 1 ? "day" : `${C.basisDays} days`} × 30` : "today’s pace × 30"}</div>
        </div>
      </div>
      <KV
        rows={[
          C.ents.length ? [C.ents.length === 1 ? C.ents[0].entity.name : `${C.ents.length} agents`, `${fmtTokens(C.tot.agents.pTok)} tokens`] : null,
          C.fw ? ["Firewall", `${fmtTokens(C.tot.fw.pTok)} tokens`] : null,
          cost ? ["You’ll be billed about", <b key="b">{fmtUsd(p.pBilled)}</b>] : null,
          cost
            ? [
                "Without plans, at API prices",
                <span key="a" className="inline-flex items-center gap-1.5">
                  <b>{fmtUsd(p.pApi)}</b> <Badge>estimate</Badge>
                </span>,
              ]
            : null,
          cost ? ["Covered by your plans", <span key="c" className="font-semibold text-allow-fg">{fmtUsd(p.pApi - p.pBilled)}</span>] : null,
        ]}
      />
    </Card>
  );
}

export function IncludedCard({ data, suggested }: { data: AiUsageData; suggested: number | null }) {
  const inc = data.included;
  const [busy, setBusy] = useState(false);
  if (!inc.on) {
    return (
      <Card className="flex flex-col gap-3 px-4 py-4 sm:px-5" data-testid="ai-usage-included-off">
        <div className="flex items-center gap-2">
          <div className="flex-1 text-[14px] font-semibold text-ink">Included AI tokens</div>
          <KindBadge kind="incl" />
        </div>
        <p className="text-[13px] text-ink-2">{inc.available ? "The included AI tokens are off." : "Your plan includes no AI tokens, so your agents use your own keys and plans."}</p>
        <div>
          <Button asChild variant="outline" size="sm">
            <Link href="/settings/ai-models">
              <Sparkles className="h-3.5 w-3.5" /> Manage AI models
            </Link>
          </Button>
        </div>
      </Card>
    );
  }
  const total = inc.includedTokens + inc.topupTokens;
  const pct = total > 0 ? Math.min(100, (inc.usedTokens / total) * 100) : 0;
  const f = inc.forecast;
  const proj = f?.monthTokens ?? inc.usedTokens;
  const over = f ? f.shortTokens : 0;
  const runsOut = f?.runsOutAt ? new Date(f.runsOutAt).getUTCDate() : null;
  const pick = suggested ?? f?.topup ?? null;
  const canTopUp = data.canBuy && data.topupOnSale;
  return (
    <Card className="flex flex-col gap-3 px-4 py-4 sm:px-5" data-testid="ai-usage-included">
      <div className="flex items-center gap-2">
        <div className="flex-1 text-[14px] font-semibold text-ink">Included AI tokens</div>
        <KindBadge kind="incl" />
      </div>
      <UsageBar
        percent={pct}
        warnAt={80}
        left={
          <>
            <b>{fmtTokens(inc.usedTokens)}</b> of {fmtTokens(total)} used
          </>
        }
        right={f ? `forecast ${fmtTokens(proj)}` : null}
      />
      {inc.state === "exhausted" && inc.usedTokens < total ? (
        // Room again (a top-up, a bigger plan, a new month): the firewall's next check-in makes a key.
        <StatusLine tone="neutral">
          There is room again. Agents get the included tokens back at the firewall’s next check-in, usually within a few minutes. If they still can’t answer
          after that, look at AI models.
        </StatusLine>
      ) : inc.state === "exhausted" ? (
        <StatusLine tone="err">
          {inc.resetsAt ? (
            <>
              Used up. Agents on the included tokens can’t answer until{" "}
              {new Date(inc.resetsAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })}
              {canTopUp ? " or a top-up." : "."}
            </>
          ) : canTopUp ? (
            "Used up. Agents on the included tokens can’t answer until you top up AI credit or switch them to your own key."
          ) : (
            "Used up. Agents on the included tokens can’t answer until you switch them to your own key."
          )}
        </StatusLine>
      ) : !f ? (
        <StatusLine tone="neutral">A forecast appears after a day of use.</StatusLine>
      ) : over > 0 ? (
        <StatusLine tone="warn">
          {runsOut ? (
            <>
              Runs out around <b>day {runsOut}</b>.{" "}
            </>
          ) : null}
          You need about <b>{fmtTokens(over)}</b> more this month{data.canSeeCost ? <> ({fmtUsd(f.shortUsd)} of AI credit)</> : null}.
        </StatusLine>
      ) : (
        <StatusLine tone="ok">Enough for this month at the current pace.</StatusLine>
      )}
      {inc.topupLeftTokens > 0 ? <p className="text-[12.5px] text-ink-2">{fmtTokens(inc.topupLeftTokens)} of top-up credit left.{inc.resetsAt ? " It carries over to next month." : ""}</p> : null}
      {inc.otherTokens > 0 && data.reporting ? (
        <p className="text-[12.5px] text-ink-2">{fmtTokens(inc.otherTokens)} of this month’s use is memory search and other calls that are not reported one by one.</p>
      ) : null}
      <p className="m-0 text-[12.5px] text-ink-2">
        For the whole organization, whatever agents are selected.
        {over > 0 || inc.state === "exhausted" ? ` ${canTopUp ? "Top up AI credit, or move" : "Move"} agents to your own key or plan${inc.state === "exhausted" ? "." : " before then."}` : ""}
      </p>
      {canTopUp && pick ? (
        <div className={cn("flex flex-wrap items-center justify-between gap-3 rounded-[10px] border px-3.5 py-2.5", suggested ? "border-brand bg-brand-soft" : "border-line bg-bg-2")} data-testid="ai-usage-suggested">
          <span className="text-[13.5px] text-ink">
            Top up ${pick} of AI credit{f?.topupCovers === false && !suggested ? ", which covers part of it" : ""}
          </span>
          <Button
            size="sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await goToTopup(pick);
              } catch {
                setBusy(false);
              }
            }}
            data-testid="ai-usage-suggested-buy"
          >
            Top up
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {canTopUp ? <TopupButton amounts={data.topupAmounts} suggested={f?.topup ?? null} /> : null}
        <Button asChild variant="outline" size="sm">
          <Link href="/settings/ai-models">
            <Sparkles className="h-3.5 w-3.5" /> Manage AI models
          </Link>
        </Button>
      </div>
      <p className="m-0 text-[11.5px] text-ink-2">The forecast is an estimate from recent use.</p>
    </Card>
  );
}

/** An earlier month's included tokens: what was used of what the month had, from its last hourly sample. */
function PastIncludedCard({ data }: { data: AiUsageData }) {
  const past = data.included.past;
  return (
    <Card className="flex flex-col gap-3 px-4 py-4 sm:px-5" data-testid="ai-usage-included-past">
      <div className="flex items-center gap-2">
        <div className="flex-1 text-[14px] font-semibold text-ink">Included AI tokens</div>
        <KindBadge kind="incl" />
      </div>
      {past ? (
        <>
          <UsageBar
            percent={past.availableTokens > 0 ? Math.min(100, (past.usedTokens / past.availableTokens) * 100) : 0}
            warnAt={80}
            left={
              <>
                <b>{fmtTokens(past.usedTokens)}</b> of {fmtTokens(past.availableTokens)} used
              </>
            }
          />
          {data.included.otherTokens > 0 && data.reporting ? (
            <p className="m-0 text-[12.5px] text-ink-2">{fmtTokens(data.included.otherTokens)} of it was memory search and other calls that are not reported one by one.</p>
          ) : null}
          <p className="m-0 text-[12.5px] text-ink-2">For the whole organization, whatever agents are selected.</p>
        </>
      ) : (
        <p className="m-0 text-[13px] text-ink-2">The included tokens’ total for {monthLabel(data.month.key)} is no longer kept: it is kept 62 days. The tables above still count each agent’s use of them.</p>
      )}
    </Card>
  );
}

const th = "px-3 py-[11px] text-left text-[11.5px] font-medium whitespace-nowrap text-ink-2 first:pl-[18px] last:pr-[18px]";
const thNum = cn(th, "text-right");
const td = "px-3 py-[11px] text-[13px] whitespace-nowrap first:pl-[18px] last:pr-[18px]";
const tdNum = cn(td, "text-right tabular-nums");
const totalRow = "bg-bg-2 font-semibold";

function AgentsTable({ C, cost, month }: { C: UsageCalc; cost: boolean; month: string | null }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [all, setAll] = useState(false);
  const CAP = 8;
  const total = C.tot.agents.tok;
  const list = all ? C.ents : C.ents.slice(0, CAP);
  return (
    <Card className="overflow-x-auto" data-testid="ai-usage-agents">
      <table className="w-full">
        <thead>
          <tr className="border-b border-line">
            <th className={th}>Agent and model</th>
            <th className={th}>Key</th>
            <th className={thNum}>Input</th>
            <th className={thNum}>Cached</th>
            <th className={thNum}>Output</th>
            <th className={thNum}>Total</th>
            <th className={th}>Share</th>
            {cost ? (
              <>
                <th className={thNum}>Billed</th>
                <th className={thNum}>At API prices</th>
              </>
            ) : null}
            <th className={th} />
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {list.map((a) => (
            <React.Fragment key={a.entity.id}>
              <tr data-testid="ai-usage-agent-row">
                <td className={td}>
                  <button
                    type="button"
                    className="inline-flex items-center gap-2 text-ink"
                    aria-expanded={!!open[a.entity.id]}
                    onClick={() => setOpen((o) => ({ ...o, [a.entity.id]: !o[a.entity.id] }))}
                  >
                    <ChevronRight className={cn("h-3.5 w-3.5 text-ink-2 transition-transform", open[a.entity.id] && "rotate-90")} />
                    <Bot className="h-[15px] w-[15px] text-ink-2" />
                    <span className="font-medium">{a.entity.name}</span>
                  </button>
                </td>
                <td className={cn(td, "text-ink-2")}>
                  {a.lines.length} {a.lines.length === 1 ? "key" : "keys"}
                </td>
                <td className={tdNum}>{fmtTokens(a.inp)}</td>
                <td className={tdNum}>{fmtTokens(a.cached)}</td>
                <td className={tdNum}>{fmtTokens(a.out)}</td>
                <td className={cn(tdNum, "font-medium text-ink")}>{fmtTokens(a.tok)}</td>
                <td className={td}>
                  <Share v={a.tok / total} />
                </td>
                {cost ? (
                  <>
                    <td className={tdNum}>{fmtUsd(a.billed)}</td>
                    <td className={tdNum}>
                      <AtApi v={a.api} unpriced={a.unpriced} />
                    </td>
                  </>
                ) : null}
                <td className={cn(td, "text-right")}>
                  {a.entity.deleted ? null : (
                    <Link href={monthHref(`/dashboard/ai-usage/${a.entity.id}`, month)} className="inline-flex items-center gap-0.5 text-[13px] font-medium text-brand hover:underline" data-testid="ai-usage-agent-details">
                      Details <ChevronRight className="h-3.5 w-3.5" />
                    </Link>
                  )}
                </td>
              </tr>
              {open[a.entity.id]
                ? a.lines.map((r) => (
                    <tr key={r.id} className="bg-bg-2/60 text-ink-2">
                      <td className={td}>
                        <span className="pl-[45px]">{modelLabel(r.model)}</span>
                      </td>
                      <td className={td}>
                        <span className="inline-flex items-center gap-2">
                          {r.key.name} <KindBadge kind={r.key.kind} />
                        </span>
                      </td>
                      <td className={tdNum}>{fmtTokens(r.inp)}</td>
                      <td className={tdNum}>{fmtTokens(r.cached)}</td>
                      <td className={tdNum}>{fmtTokens(r.out)}</td>
                      <td className={tdNum}>{fmtTokens(r.tok)}</td>
                      <td className={td}>
                        <Share v={r.tok / total} />
                      </td>
                      {cost ? (
                        <>
                          <td className={tdNum}>
                            <Billed kind={r.key.kind} v={r.billed} />
                          </td>
                          <td className={tdNum}>
                            <AtApi v={r.api} kind={r.key.kind} unpriced={r.unpriced} />
                          </td>
                        </>
                      ) : null}
                      <td className={td} />
                    </tr>
                  ))
                : null}
            </React.Fragment>
          ))}
          {C.ents.length > CAP ? (
            <tr>
              <td colSpan={10} className="px-3 py-[9px] text-center">
                <button type="button" className="text-[13px] font-medium text-brand hover:underline" onClick={() => setAll((v) => !v)}>
                  {all ? `Show the top ${CAP} only` : `Show all ${C.ents.length} agents`}
                </button>
              </td>
            </tr>
          ) : null}
          <tr className={totalRow}>
            <td className={td}>
              {C.ents.length} {C.ents.length === 1 ? "agent" : "agents"}
            </td>
            <td className={td} />
            <td className={tdNum}>{fmtTokens(C.tot.agents.inp)}</td>
            <td className={tdNum}>{fmtTokens(C.tot.agents.cached)}</td>
            <td className={tdNum}>{fmtTokens(C.tot.agents.out)}</td>
            <td className={tdNum}>{fmtTokens(total)}</td>
            <td className={td} />
            {cost ? (
              <>
                <td className={tdNum}>{fmtUsd(C.tot.agents.billed)}</td>
                <td className={tdNum}>{fmtUsd(C.tot.agents.api)}</td>
              </>
            ) : null}
            <td className={td} />
          </tr>
        </tbody>
      </table>
    </Card>
  );
}

function FirewallTable({ fw, cost }: { fw: EntityUsage; cost: boolean }) {
  return (
    <Card className="overflow-x-auto" data-testid="ai-usage-firewall">
      <table className="w-full">
        <thead>
          <tr className="border-b border-line">
            <th className={th}>What the firewall checked</th>
            <th className={th}>Model</th>
            <th className={thNum}>Checks</th>
            <th className={thNum}>Input</th>
            <th className={thNum}>Cached</th>
            <th className={thNum}>Output</th>
            <th className={thNum}>Total</th>
            <th className={th}>Share</th>
            {cost ? (
              <>
                <th className={thNum}>Cost</th>
                <th className={thNum}>Per 1,000 checks</th>
              </>
            ) : null}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {fw.lines.map((r) => (
            <tr key={r.id}>
              <td className={cn(td, "font-medium text-ink")}>{CHECK_LABEL[r.activity] ?? r.activity}</td>
              <td className={cn(td, "text-ink-2")}>{modelLabel(r.model)}</td>
              <td className={tdNum}>{r.calls.toLocaleString("en-US")}</td>
              <td className={tdNum}>{fmtTokens(r.inp)}</td>
              <td className={tdNum}>{fmtTokens(r.cached)}</td>
              <td className={tdNum}>{fmtTokens(r.out)}</td>
              <td className={tdNum}>{fmtTokens(r.tok)}</td>
              <td className={td}>
                <Share v={r.tok / fw.tok} />
              </td>
              {cost ? (
                <>
                  <td className={tdNum}>
                    <AtApi v={r.api} unpriced={r.unpriced} />
                  </td>
                  <td className={cn(tdNum, "text-ink-2")}>{r.calls && !r.unpriced ? fmtUsd((r.api / r.calls) * 1000) : "–"}</td>
                </>
              ) : null}
            </tr>
          ))}
          <tr className={totalRow}>
            <td className={td}>Firewall total</td>
            <td className={td} />
            <td className={tdNum}>{fw.calls.toLocaleString("en-US")}</td>
            <td className={tdNum}>{fmtTokens(fw.inp)}</td>
            <td className={tdNum}>{fmtTokens(fw.cached)}</td>
            <td className={tdNum}>{fmtTokens(fw.out)}</td>
            <td className={tdNum}>{fmtTokens(fw.tok)}</td>
            <td className={td} />
            {cost ? (
              <>
                <td className={tdNum}>
                  <AtApi v={fw.api} unpriced={fw.unpriced} />
                </td>
                <td className={tdNum}>{fw.calls && !fw.unpriced ? fmtUsd((fw.api / fw.calls) * 1000) : "–"}</td>
              </>
            ) : null}
          </tr>
        </tbody>
      </table>
    </Card>
  );
}

function KeysTable({ C, cost, forecast }: { C: UsageCalc; cost: boolean; forecast: boolean }) {
  const total = C.tot.all.tok;
  return (
    <Card className="overflow-x-auto" data-testid="ai-usage-keys">
      <table className="w-full">
        <thead>
          <tr className="border-b border-line">
            <th className={th}>Key</th>
            <th className={th}>Used by</th>
            <th className={thNum}>Tokens</th>
            <th className={th}>Share</th>
            {cost ? (
              <>
                <th className={thNum}>Billed</th>
                <th className={thNum}>At API prices</th>
              </>
            ) : null}
            {forecast ? <th className={thNum}>Forecast for the month</th> : null}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {C.byKey.map((k) => (
            <tr key={k.key.id} data-testid="ai-usage-key-row">
              <td className={td}>
                <div className="font-medium text-ink">{k.key.name}</div>
                <div className="mt-0.5 inline-flex items-center gap-2">
                  {k.key.mask ? <span className="font-mono text-[12px] text-ink-2">{k.key.mask}</span> : null}
                  <KindBadge kind={k.key.kind} />
                </div>
              </td>
              <td className={td}>
                <div className="flex flex-wrap gap-1">
                  {k.agents.length > 3 ? <Badge>{k.agents.length} agents</Badge> : k.agents.map((u) => <Badge key={u}>{u}</Badge>)}
                  {k.firewall ? <Badge>Firewall</Badge> : null}
                </div>
              </td>
              <td className={cn(tdNum, "font-medium text-ink")}>{fmtTokens(k.tok)}</td>
              <td className={td}>
                <Share v={k.tok / total} />
              </td>
              {cost ? (
                <>
                  <td className={tdNum}>
                    <Billed kind={k.key.kind} v={k.billed} />
                  </td>
                  <td className={tdNum}>
                    <AtApi v={k.api} kind={k.key.kind} unpriced={k.unpriced} />
                  </td>
                </>
              ) : null}
              {forecast ? (
                <td className={tdNum}>
                  <div>{fmtTokens(k.pTok)}</div>
                  {cost ? <div className="text-[12px] text-ink-2">{k.key.kind === "api" ? fmtUsd(k.pBilled) : `worth ${fmtUsd(k.pApi)}`}</div> : null}
                </td>
              ) : null}
            </tr>
          ))}
          <tr className={totalRow}>
            <td className={td}>All keys</td>
            <td className={td} />
            <td className={tdNum}>{fmtTokens(total)}</td>
            <td className={td} />
            {cost ? (
              <>
                <td className={tdNum}>{fmtUsd(C.tot.all.billed)}</td>
                <td className={tdNum}>{fmtUsd(C.tot.all.api)}</td>
              </>
            ) : null}
            {forecast ? <td className={tdNum}>{fmtTokens(C.tot.all.pTok)}</td> : null}
          </tr>
        </tbody>
      </table>
    </Card>
  );
}

export { th, thNum, td, tdNum, totalRow };
