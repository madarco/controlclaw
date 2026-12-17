"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Card, Segmented } from "@/app/(dashboard)/components/console-ui";
import { fmtTokens, fmtUsd } from "../lib/usage-calc";

/**
 * Tokens (or their cost at API prices) per day of the month, stacked, with the forecast to the end
 * of the month hatched. Columns are plain divs, like the console's other bar charts. The colours are
 * the categorical `--series-*` tokens, given in a fixed order by the caller.
 */

export type ChartSeg = { id: string; label: string; color: string; /** Dollars per token at API prices. */ rate: number };
export type ChartView = { label: string; segs: ChartSeg[]; get: (dayIndex: number, segId: string) => number };

const hatch = (c: string) => `repeating-linear-gradient(135deg, color-mix(in oklch, ${c} 60%, transparent) 0 2px, color-mix(in oklch, ${c} 20%, transparent) 2px 5px)`;

/** `past`: an earlier month, complete, with no today and no forecast. */
export function UsageDailyChart({
  title = "Daily usage",
  day,
  monthDays,
  views,
  showCost,
  past = false,
}: {
  title?: string;
  day: number;
  monthDays: number;
  views: ChartView[];
  showCost: boolean;
  past?: boolean;
}) {
  const [vi, setVi] = useState(0);
  const [metric, setMetric] = useState<"tokens" | "cost">("tokens");
  const [hov, setHov] = useState<number | null>(null);
  const view = views[Math.min(vi, views.length - 1)];
  const cost = metric === "cost" && showCost;
  const val = (i: number, s: ChartSeg) => view.get(i, s.id) * (cost ? s.rate : 1);
  const sum = (i: number) => view.segs.reduce((t, s) => t + val(i, s), 0);
  const fmt = cost ? fmtUsd : fmtTokens;
  const days = Array.from({ length: monthDays }, (_, i) => i);
  const top = Math.max(...days.map(sum), 0) || 1;
  const max = top * 1.12;
  const stack = [...view.segs].reverse();
  return (
    <Card className="px-4 pt-4 pb-3 sm:px-5" data-testid="ai-usage-chart">
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 basis-[16rem]">
          <div className="text-[14px] font-semibold text-ink">{title}</div>
          <div className="mt-1.5 flex min-h-[19px] flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] text-ink-2 tabular-nums">
            {hov !== null ? (
              <>
                <b className="font-semibold text-ink">
                  Day {hov + 1}
                  {hov + 1 > day ? " · forecast" : ""}
                </b>
                {view.segs.map((s) => (
                  <span key={s.id}>
                    {s.label} {fmt(val(hov, s))}
                  </span>
                ))}
                <span>Total {fmt(sum(hov))}</span>
              </>
            ) : (
              <>
                {view.segs.map((s) => (
                  <span key={s.id} className="inline-flex items-center gap-[7px]">
                    <i className="block h-2.5 w-2.5 rounded-[3px]" style={{ background: s.color }} />
                    {s.label}
                  </span>
                ))}
                {past ? null : (
                  <span className="inline-flex items-center gap-[7px]">
                    <i className="block h-2.5 w-2.5 rounded-[3px]" style={{ background: hatch("var(--brand)") }} />
                    Forecast to month end
                  </span>
                )}
              </>
            )}
          </div>
        </div>
        {views.length > 1 ? <Segmented size="sm" value={String(vi)} options={views.map((v, i) => ({ value: String(i), label: v.label }))} onChange={(v) => setVi(Number(v))} data-testid="ai-usage-chart-view" /> : null}
        {showCost ? (
          <Segmented
            size="sm"
            value={metric}
            options={[
              { value: "tokens", label: "Tokens" },
              { value: "cost", label: "Cost at API prices" },
            ]}
            onChange={setMetric}
            data-testid="ai-usage-chart-metric"
          />
        ) : null}
      </div>
      <div className="pl-11" role="img" aria-label={`Daily ${cost ? "cost" : "tokens"} split into ${view.segs.map((s) => s.label).join(", ")}, days 1 to ${day}${past ? "" : `, with a forecast to day ${monthDays}`}`}>
        <div className="relative h-[210px]">
          {[1, 0.75, 0.5, 0.25].map((g) => (
            <div key={g} className="absolute inset-x-0 border-t border-dashed border-line" style={{ bottom: `${(g / 1.12) * 100}%` }}>
              <span className="absolute top-[-8px] right-[calc(100%+8px)] text-[11px] whitespace-nowrap text-ink-2 tabular-nums">{fmt(top * g)}</span>
            </div>
          ))}
          <div className="absolute inset-0 flex items-stretch border-b border-line-2" onMouseLeave={() => setHov(null)}>
            {days.map((i) => {
              const fc = i + 1 > day;
              return (
                <div
                  key={i}
                  className={cn("flex min-w-0 flex-1 flex-col justify-end gap-px px-[1px] sm:px-[3px]", hov === i && "bg-bg-2", i + 1 === day + 1 && "border-l border-dashed border-line-2")}
                  onMouseEnter={() => setHov(i)}
                >
                  {stack.map((s, j) => {
                    const h = (val(i, s) / max) * 100;
                    return h > 0 ? (
                      <div key={s.id} className={cn("min-h-px rounded-[2px]", j === 0 && "rounded-t-[3px]")} style={{ height: `${h}%`, background: fc ? hatch(s.color) : s.color }} />
                    ) : null;
                  })}
                </div>
              );
            })}
          </div>
        </div>
        <div className="mt-1.5 flex">
          {days.map((i) => (
            <span key={i} className="relative h-[30px] flex-1 text-center text-[11px] text-ink-2 tabular-nums">
              {i === 0 || (i + 1) % 5 === 0 ? i + 1 : ""}
              {i + 1 === day && !past ? <em className="absolute top-[15px] left-1/2 -translate-x-1/2 font-semibold not-italic text-ink">today</em> : null}
            </span>
          ))}
        </div>
      </div>
    </Card>
  );
}
