"use client";

import { useState } from "react";
import { Bar, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { kindColour, kindLabel } from "../../lib/brain-kinds";

/** Pages changed per day, stacked by kind, and the facts saved each day as a dashed line. */
export default function LatelyChart({ chart, kinds, days }: { chart: Record<string, number | string>[]; kinds: string[]; days: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const i = hover ?? chart.length - 1;
  const row = chart[i];
  const pages = row ? kinds.reduce((s, k) => s + (row[k] as number), 0) : 0;
  const back = chart.length - 1 - i;
  const maxPages = Math.max(1, ...chart.map((r) => kinds.reduce((s, k) => s + (r[k] as number), 0)));
  const maxFacts = Math.max(1, ...chart.map((r) => r.facts as number));
  return (
    <Card className="min-w-0 overflow-hidden" data-testid="brain-lately-chart">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3.5 py-3 text-[13.5px]">
        <h2 className="font-semibold text-ink">What changed</h2>
        <span className="flex-1" />
        {row ? (
          <span className="text-[12.5px] text-ink-2 tabular-nums" aria-live="polite">
            {back === 0 ? "Today" : back === 1 ? "Yesterday" : `${back} days ago`} · <b className="font-semibold text-ink">{pages}</b> {pages === 1 ? "page" : "pages"} · {row.facts as number}{" "}
            {row.facts === 1 ? "fact" : "facts"}
          </span>
        ) : null}
      </div>
      <div className="px-3.5 pt-3 pb-2.5">
        <div className="h-[150px] w-full cursor-crosshair" role="img" aria-label={`Pages changed by kind and facts saved, per day, over the last ${days} days`}>
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={chart}
              margin={{ top: 6, right: 0, bottom: 0, left: 0 }}
              barCategoryGap="28%"
              onMouseMove={(s) => {
                const idx = s?.activeTooltipIndex;
                setHover(idx == null ? null : Number(idx));
              }}
              onMouseLeave={() => setHover(null)}
            >
              <XAxis dataKey="day" hide />
              <YAxis yAxisId="pages" hide domain={[0, maxPages * 1.08]} />
              <YAxis yAxisId="facts" hide domain={[0, maxFacts * 1.15]} />
              <Tooltip content={() => null} cursor={{ fill: "var(--ink)", fillOpacity: 0.05 }} />
              {kinds.map((k, n) => (
                <Bar key={k} yAxisId="pages" dataKey={k} stackId="pages" fill={kindColour(k)} isAnimationActive={false} radius={n === kinds.length - 1 ? [2, 2, 0, 0] : 0} />
              ))}
              <Line yAxisId="facts" dataKey="facts" type="monotone" stroke="var(--ink)" strokeOpacity={0.55} strokeWidth={1.5} strokeDasharray="4 3" dot={false} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] text-ink-2">
          <span>{days} days ago</span>
          <span className="flex flex-wrap justify-center gap-x-2.5 gap-y-1">
            {kinds.map((k) => (
              <span key={k} className="inline-flex items-center gap-1">
                <i aria-hidden="true" className="h-2 w-2 rounded-[2px]" style={{ background: kindColour(k) }} />
                {kindLabel(k)}
              </span>
            ))}
            <span className="inline-flex items-center gap-1">
              <i aria-hidden="true" className="w-3 border-t-[1.5px] border-dashed border-ink opacity-60" />
              Facts
            </span>
          </span>
          <span className="font-semibold text-ink">Today</span>
        </div>
      </div>
    </Card>
  );
}
