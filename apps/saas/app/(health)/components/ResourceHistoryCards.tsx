"use client";

import { useEffect, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import { SparkStatCard } from "@/app/(dashboard)/components/charts";
import { formatBytes } from "../lib/health-rules";
import type { AgentResourcesView } from "../lib/health.schema";
import { memGb, type ResourceSeries } from "../lib/metrics";

/**
 * The CPU and Memory cards on an agent's Home tab with their last 24 hours (docs/plans/agent-stats.md,
 * step 2), from the agent's own minute samples in 15-minute points. The number is the newest sample
 * while it is fresh (under 3 minutes, on the server's clock); otherwise the meters' live reading,
 * and the line has a gap at its end. `StatCards` shows these for an agent that has sent samples and
 * its live-only cards for one that has not (an older agent).
 */

/** What the agent says now: the meters' reading (`useLatestResources`), when they have one. */
export type LiveResources = { cpuPct: number | null; memPct: number | null; memTotalBytes: number | null };

export function liveOf(view: AgentResourcesView | null): LiveResources | null {
  if (!view || view.state !== "ok") return null;
  return { cpuPct: view.cpu.usedPct, memPct: view.memory?.usedPct ?? null, memTotalBytes: view.memory?.totalBytes ?? null };
}

const HISTORY_MS = 60_000;

/** Reads the history when the tab opens and every minute while the page is visible. */
export function useResourceHistory(vmId: string): ResourceSeries | null {
  const [series, setSeries] = useState<ResourceSeries | null>(null);
  useEffect(() => {
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // One read at a time: coming back to the page while a read is out must not start a second loop.
    let asking = false;
    const ask = async () => {
      if (asking) return;
      clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      asking = true;
      try {
        const next = await orpc.health.resourceHistory({ vmId });
        if (!gone) setSeries(next);
      } catch {
        // Asked again on the next minute.
      } finally {
        asking = false;
        if (!gone) timer = setTimeout(() => void ask(), HISTORY_MS);
      }
    };
    void ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", ask);
    };
  }, [vmId]);
  return series;
}

/** Whether the agent sent any sample in the 24 hours: then the cards have a line to draw. */
export function hasHistory(series: ResourceSeries | null): series is ResourceSeries {
  return !!series?.latest;
}

/** The value a card shows now: the newest sample while fresh, else the live reading. */
function current(series: ResourceSeries, live: LiveResources | null, pick: "cpuPct" | "memPct"): number | null {
  const latest = series.latest;
  if (latest?.fresh && latest[pick] !== null) return latest[pick];
  return live?.[pick] ?? null;
}

export function CpuHistoryCard({ series, live, className }: { series: ResourceSeries; live: LiveResources | null; className?: string }) {
  const value = current(series, live, "cpuPct");
  return (
    <SparkStatCard
      label="CPU"
      value={value === null ? "–" : `${Math.round(value)}%`}
      unit="%"
      series={series.cpu}
      hours={series.slots}
      tone="brand"
      className={className}
      data-testid="stat-cpu"
    />
  );
}

export function MemoryHistoryCard({ series, live, className }: { series: ResourceSeries; live: LiveResources | null; className?: string }) {
  const value = current(series, live, "memPct");
  const total = live?.memTotalBytes ?? null;
  // In GB, as drawn, once the agent's total is known; in percent until then.
  const line = total ? series.mem.map((p) => (p === null ? null : memGb(p, total))) : series.mem;
  // The headline in the meter's own units, so the card and the meter under it say the same.
  const shown = value === null ? "–" : total ? formatBytes((total * value) / 100) : `${Math.round(value)}%`;
  return (
    <SparkStatCard
      label="Memory"
      value={shown}
      unit={total ? " GB" : "%"}
      format={total ? (n) => n.toFixed(1) : undefined}
      series={line}
      hours={series.slots}
      tone="allow"
      className={className}
      data-testid="stat-memory"
    />
  );
}
