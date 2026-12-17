"use client";

import { cn } from "@/lib/utils";
import { SparkStatCard } from "@/app/(dashboard)/components/charts";
import type { EgressCounts } from "@/app/(activity)/lib/stats";
import { formatBytes } from "../lib/health-rules";
import type { AgentResourcesView } from "../lib/health.schema";
import type { ResourceSeries } from "../lib/metrics";
import { CpuHistoryCard, hasHistory, liveOf, MemoryHistoryCard } from "./ResourceHistoryCards";

/**
 * The card row on an agent's Home tab (docs/plans/agent-stats.md, steps 1 and 2): Requests today and
 * Blocked today with their change against yesterday and their 24 hours, then CPU and Memory. For an
 * agent that sends samples, CPU and Memory have their own 24-hour line (`ResourceHistoryCards`); for
 * one that does not (older software), they show the live figure only.
 */
export function StatCards({
  counts,
  resources,
  history = null,
  className,
}: {
  counts: EgressCounts | null;
  resources: AgentResourcesView | null;
  /** The agent's last 24 hours of samples (`health.resourceHistory`); null while loading or for none. */
  history?: ResourceSeries | null;
  className?: string;
}) {
  const hours = counts?.hourly.map((h) => h.hour);
  return (
    <div className={cn("grid grid-cols-2 gap-3 lg:grid-cols-4", className)} data-testid="agent-stat-cards">
      {counts ? (
        <>
          <SparkStatCard className={WIDE} label="Requests today" series={counts.hourly.map((h) => h.total)} hours={hours} today={counts.today.total} yesterday={counts.yesterday.total} data-testid="stat-requests" />
          <SparkStatCard className={WIDE} label="Blocked today" series={counts.hourly.map((h) => h.blocked)} hours={hours} today={counts.today.blocked} yesterday={counts.yesterday.blocked} upIsBad tone="block" chart="bars" data-testid="stat-blocked" />
        </>
      ) : (
        <>
          <PendingCard className={WIDE} label="Requests today" />
          <PendingCard className={WIDE} label="Blocked today" />
        </>
      )}
      {hasHistory(history) ? (
        <>
          <CpuHistoryCard series={history} live={liveOf(resources)} />
          <MemoryHistoryCard series={history} live={liveOf(resources)} />
        </>
      ) : (
        <>
          <LiveCard id="cpu" label="CPU" {...cpuFigure(resources)} />
          <LiveCard id="memory" label="Memory" {...memoryFigure(resources)} />
        </>
      )}
    </div>
  );
}

type Figure = { value: string | null; detail: string | null; pending?: boolean };

function cpuFigure(r: AgentResourcesView | null): Figure {
  if (!r) return { value: null, detail: null, pending: true };
  if (r.state !== "ok") return { value: null, detail: OFF[r.state] };
  const { cpu } = r;
  const cores = cpu.cores === null ? null : `${cpu.cores} vCPU`;
  if (cpu.usedPct === null) return { value: null, detail: cpu.wait === "measuring" ? "Measuring" : cpu.wait === "update" ? "Update to see it" : "Not reported" };
  return { value: `${Math.round(cpu.usedPct)}%`, detail: cores ? `Now · ${cores}` : "Now" };
}

/** In GB, as drawn: the share in use times the memory the agent has. */
function memoryFigure(r: AgentResourcesView | null): Figure {
  if (!r) return { value: null, detail: null, pending: true };
  if (r.state !== "ok") return { value: null, detail: OFF[r.state] };
  const m = r.memory;
  if (!m) return { value: null, detail: "Not reported" };
  if (m.totalBytes === null) return { value: `${Math.round(m.usedPct)}%`, detail: "Now" };
  // The meter's own units, so the card and the meter under it say the same.
  return { value: formatBytes((m.totalBytes * m.usedPct) / 100), detail: `Now · of ${formatBytes(m.totalBytes)}` };
}

const OFF: Record<"off" | "unreachable" | "old", string> = {
  off: "Agent is off",
  unreachable: "Not answering",
  old: "Update to see it",
};

/** On a phone the two counts take a row each, so their labels are not cut by the change badge. */
const WIDE = "max-sm:col-span-2";
const SHELL = "flex h-[140px] flex-col overflow-hidden rounded-[14px] border border-line bg-surface px-4 pt-3.5";
const PULSE = "inline-block animate-pulse rounded bg-bg-2";

function PendingCard({ label, className }: { label: string; className?: string }) {
  return (
    <div className={cn(SHELL, className)} aria-busy="true">
      <span className="truncate text-[12.5px] text-ink-2">{label}</span>
      <span className={cn(PULSE, "mt-1.5 h-7 w-20")} />
      <span className={cn(PULSE, "mt-auto mb-4 h-8 w-full")} />
    </div>
  );
}

function LiveCard({ id, label, value, detail, pending }: { id: string; label: string } & Figure) {
  return (
    <div className={SHELL} data-testid={`stat-${id}`}>
      <span className="truncate text-[12.5px] text-ink-2">{label}</span>
      <div className="mt-0.5 min-h-[34px] text-[26px] font-semibold tracking-[-0.02em] whitespace-nowrap tabular-nums text-ink" aria-live="polite">
        {pending ? <span className={cn(PULSE, "h-7 w-16 align-middle")} /> : (value ?? "–")}
      </div>
      <div className="mt-auto mb-4 truncate text-[12.5px] text-ink-2">{pending ? <span className={cn(PULSE, "h-4 w-24")} /> : (detail ?? " ")}</div>
    </div>
  );
}
