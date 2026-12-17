"use client";

import { useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Activity, ArrowLeft, Bot, CalendarDays, ChevronRight, KeyRound, Sparkles, TrendingUp, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { StatCard, StatGrid } from "@/app/(dashboard)/components/StatCard";
import { Card, Sec, StatusLine, selectClass } from "@/app/(dashboard)/components/console-ui";
import type { AiUsageData } from "../lib/ai-usage.schema";
import { allEntities, fmtTokens, fmtUsd, modelLabel, monthHref, monthLabel } from "../lib/usage-calc";
import { th, thNum, td, tdNum, totalRow } from "./AiUsageView";
import { UsageDailyChart } from "./UsageDailyChart";
import { ACTIVITY_LABEL, AtApi, Billed, KindBadge, MonthPicker, Share } from "./usage-ui";

/**
 * One agent's spend (the design's `UsAgentDetail`): by model and key, by what it was doing, and
 * its most expensive runs. `data` is that agent's cells; `orgAgentTokens` is every agent's tokens
 * in the same month, for its share. An earlier month has no forecast, and its runs may be gone.
 */

const COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-5)", "var(--series-6)"];

export function AiUsageAgentView({ data, agentId, agents, orgAgentTokens }: { data: AiUsageData; agentId: string; agents: Array<{ id: string; name: string }>; orgAgentTokens: number }) {
  const router = useRouter();
  const a = useMemo(() => allEntities(data).agents.find((e) => e.entity.id === agentId), [data, agentId]);
  const cost = data.canSeeCost;
  if (!a) return null;
  const share = orgAgentTokens > 0 ? a.tok / orgAgentTokens : 0;
  const apiKeys = a.lines.filter((r) => r.key.kind === "api").length;
  const segs = a.lines.slice(0, COLORS.length).map((r, i) => ({ id: r.id, label: modelLabel(r.model), color: COLORS[i], rate: r.tok ? r.api / r.tok : 0, part: a.tok ? r.tok / a.tok : 0 }));
  const acts = Object.entries(a.activities).sort((x, y) => y[1].tok - x[1].tok);
  const keyOf = new Map(data.keys.map((k) => [k.id, k]));
  const now = data.month.current;
  const inMonth = now ? "this month" : `in ${monthLabel(data.month.key)}`;
  const month = now ? null : data.month.key;
  // Run counts per activity only when every run of the month is still kept.
  const runsByActivity = data.month.runsKept === "all" ? data.runsByActivity : null;
  const daysUsed = a.series.slice(0, data.day).filter((t) => t > 0).length;

  return (
    <div data-testid="ai-usage-agent-page">
      <Link href={monthHref("/dashboard/ai-usage", month)} className="mb-3 inline-flex items-center gap-1 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-3.5 w-3.5" /> Usage
      </Link>
      <PageHead
        title={a.entity.name}
        serifAccent="spend"
        sub={`Where this agent’s tokens went ${inMonth}: by model and key, by what it was doing, and its most expensive runs.`}
        actions={
          <>
            <select aria-label="Agent" className={cn(selectClass, "w-auto min-w-[170px]")} value={agentId} onChange={(e) => router.push(monthHref(`/dashboard/ai-usage/${e.target.value}`, month))}>
              {agents.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
            <MonthPicker month={data.month} path={`/dashboard/ai-usage/${agentId}`} />
            <Button asChild variant="outline">
              <Link href={`/dashboard/agents/${agentId}`}>
                <Bot className="h-3.5 w-3.5" /> Open agent
              </Link>
            </Button>
          </>
        }
      />

      {a.tok === 0 ? (
        <StatusLine tone="neutral">
          {now ? "No AI usage reported for this agent this month. An agent reports it once it runs the latest update." : `No AI usage reported for this agent ${inMonth}.`}
        </StatusLine>
      ) : (
        <>
          <StatGrid className="max-sm:grid-cols-2">
            <StatCard icon={Zap} label={now ? "Tokens this month" : "Tokens"} value={fmtTokens(a.tok)} sub={`${(share * 100).toFixed(share < 0.1 ? 1 : 0)}% of all agent tokens`} />
            {cost ? (
              <>
                <StatCard icon={KeyRound} label={now ? "Billed so far" : "Billed"} value={fmtUsd(a.billed)} sub={apiKeys ? `On ${apiKeys} pay-per-use ${apiKeys === 1 ? "key" : "keys"}` : "Nothing is pay per use"} />
                <StatCard icon={Sparkles} tone="allow" label="Covered by plans" value={fmtUsd(a.api - a.billed)} sub="Estimated at API prices" />
              </>
            ) : (
              <>
                <StatCard icon={KeyRound} label="Keys and plans" value={String(new Set(a.lines.map((l) => l.key.id)).size)} sub={`${a.lines.length} models`} />
                <StatCard icon={Activity} label="Model calls" value={a.calls.toLocaleString("en-US")} sub={now ? "This month" : monthLabel(data.month.key)} />
              </>
            )}
            {now ? (
              <StatCard icon={TrendingUp} tone="ask" label="Forecast for the month" value={fmtTokens(a.pTok)} sub={cost ? `${fmtUsd(a.pBilled)} billed · ${fmtUsd(a.pApi)} at API prices` : "At the last 7 days’ pace"} />
            ) : cost ? (
              <StatCard icon={Activity} label="Model calls" value={a.calls.toLocaleString("en-US")} sub={monthLabel(data.month.key)} />
            ) : (
              <StatCard icon={CalendarDays} label="Days with use" value={String(daysUsed)} sub={`Of ${data.monthDays}`} />
            )}
          </StatGrid>

          <div className="mt-[14px]">
            <UsageDailyChart
              title={`Daily usage of ${a.entity.name}`}
              day={data.day}
              monthDays={data.monthDays}
              showCost={cost}
              past={!now}
              views={[{ label: "By model", segs, get: (i, id) => a.series[i] * (segs.find((s) => s.id === id)?.part ?? 0) }]}
            />
          </div>

          <Sec icon={KeyRound} title="By model and key" sub="Each model this agent ran and the key or plan that paid for it.">
            <Card className="overflow-x-auto" data-testid="ai-usage-agent-models">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-line">
                    <th className={th}>Model</th>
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
                    {now ? <th className={thNum}>Forecast</th> : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {a.lines.map((r) => (
                    <tr key={r.id}>
                      <td className={cn(td, "font-medium text-ink")}>{modelLabel(r.model)}</td>
                      <td className={td}>
                        <span className="inline-flex items-center gap-2">
                          {r.key.name} <KindBadge kind={r.key.kind} />
                        </span>
                      </td>
                      <td className={tdNum}>{fmtTokens(r.inp)}</td>
                      <td className={tdNum}>{fmtTokens(r.cached)}</td>
                      <td className={tdNum}>{fmtTokens(r.out)}</td>
                      <td className={cn(tdNum, "font-medium text-ink")}>{fmtTokens(r.tok)}</td>
                      <td className={td}>
                        <Share v={r.tok / a.tok} />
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
                      {now ? (
                        <td className={tdNum}>
                          <div>{fmtTokens(r.pTok)}</div>
                          {cost ? <div className="text-[12px] text-ink-2">{r.key.kind === "api" ? fmtUsd(r.pBilled) : `worth ${fmtUsd(r.pApi)}`}</div> : null}
                        </td>
                      ) : null}
                    </tr>
                  ))}
                  <tr className={totalRow}>
                    <td className={td}>{a.entity.name} total</td>
                    <td className={td} />
                    <td className={tdNum}>{fmtTokens(a.inp)}</td>
                    <td className={tdNum}>{fmtTokens(a.cached)}</td>
                    <td className={tdNum}>{fmtTokens(a.out)}</td>
                    <td className={tdNum}>{fmtTokens(a.tok)}</td>
                    <td className={td} />
                    {cost ? (
                      <>
                        <td className={tdNum}>{fmtUsd(a.billed)}</td>
                        <td className={tdNum}>{fmtUsd(a.api)}</td>
                      </>
                    ) : null}
                    {now ? <td className={tdNum}>{fmtTokens(a.pTok)}</td> : null}
                  </tr>
                </tbody>
              </table>
            </Card>
          </Sec>

          <Sec icon={Activity} title="By activity" sub="What the agent was doing when it spent the tokens.">
            <Card className="overflow-x-auto" data-testid="ai-usage-agent-activity">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-line">
                    <th className={th}>Activity</th>
                    <th className={thNum}>{runsByActivity ? "Runs" : "Model calls"}</th>
                    <th className={thNum}>Tokens</th>
                    <th className={th}>Share</th>
                    <th className={thNum}>{runsByActivity ? "Tokens per run" : "Tokens per call"}</th>
                    {cost ? (
                      <>
                        <th className={thNum}>Billed</th>
                        <th className={thNum}>At API prices</th>
                      </>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {acts.map(([name, x]) => {
                    const n = runsByActivity ? (runsByActivity[name] ?? 0) : x.calls;
                    return (
                      <tr key={name}>
                        <td className={cn(td, "font-medium text-ink")}>{ACTIVITY_LABEL[name] ?? name}</td>
                        <td className={tdNum}>{n.toLocaleString("en-US")}</td>
                        <td className={tdNum}>{fmtTokens(x.tok)}</td>
                        <td className={td}>
                          <Share v={x.tok / a.tok} />
                        </td>
                        <td className={cn(tdNum, "text-ink-2")}>{n ? fmtTokens(x.tok / n) : "–"}</td>
                        {cost ? (
                          <>
                            <td className={tdNum}>{fmtUsd(x.billed)}</td>
                            <td className={tdNum}>
                              <AtApi v={x.api} unpriced={x.unpriced} />
                            </td>
                          </>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Card>
          </Sec>

          <Sec
            icon={TrendingUp}
            title="Most expensive runs"
            sub={`The single conversations, tasks and meetings that used the most ${inMonth}.`}
            right={
              <Link href="/dashboard/activity" className="inline-flex items-center gap-0.5 text-[13px] font-medium text-brand hover:underline">
                All activity <ChevronRight className="h-3.5 w-3.5" />
              </Link>
            }
          >
            {data.month.runsKept === "part" && data.runs?.length ? (
              <StatusLine tone="neutral" className="mb-3">
                Runs are kept 35 days: those before {new Date(data.month.runsFrom ?? data.monthStart).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" })} are no
                longer here.
              </StatusLine>
            ) : null}
            {data.month.runsKept === "none" ? (
              <StatusLine tone="neutral" data-testid="ai-usage-runs-gone">
                Runs are kept 35 days, so the runs of {monthLabel(data.month.key)} are no longer kept. The tables above still have all of the month’s tokens.
              </StatusLine>
            ) : data.runs?.length ? (
              <Card className="overflow-x-auto" data-testid="ai-usage-agent-runs">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-line">
                      <th className={th}>Run</th>
                      <th className={th}>When</th>
                      <th className={th}>Model</th>
                      <th className={th}>Key</th>
                      <th className={thNum}>Tokens</th>
                      {cost ? <th className={thNum}>Cost at API prices</th> : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.runs.map((x) => {
                      const k = keyOf.get(x.key);
                      return (
                        <tr key={x.runId}>
                          <td className={cn(td, "max-w-[320px]")}>
                            <div className="truncate font-medium text-ink">{x.title ?? ACTIVITY_LABEL[x.activity] ?? (x.activity || "Run")}</div>
                            {x.title ? <div className="text-[12px] text-ink-2">{ACTIVITY_LABEL[x.activity] ?? x.activity}</div> : null}
                          </td>
                          <td className={cn(td, "text-ink-2")}>Day {new Date(x.at).getUTCDate()}</td>
                          <td className={td}>{modelLabel(x.model)}</td>
                          <td className={td}>{k ? <span className="inline-flex items-center gap-2">{k.name} <KindBadge kind={k.kind} /></span> : null}</td>
                          <td className={cn(tdNum, "font-medium text-ink")}>{fmtTokens(x.tokens)}</td>
                          {cost ? (
                            <td className={tdNum}>
                              {x.api === null ? <span className="text-ink-2">no price</span> : <AtApi v={x.api} kind={k?.kind} />}
                            </td>
                          ) : null}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </Card>
            ) : (
              <StatusLine tone="neutral">This agent’s software does not name the run each model call belongs to yet, so its runs can’t be ranked.</StatusLine>
            )}
          </Sec>
        </>
      )}
    </div>
  );
}
