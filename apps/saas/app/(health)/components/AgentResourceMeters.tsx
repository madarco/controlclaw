"use client";

import { useEffect, useState } from "react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { GrowStorageDialog } from "@/app/(agents)/components/GrowStorageDialog";
import { diskDetail, memoryDetail, meterTone, nextReadMs } from "../lib/health-rules";
import type { AgentResourcesView } from "../lib/health.schema";
import { publishResources } from "../lib/resources-store";

const FILL = { ok: "bg-brand", warn: "bg-ask", err: "bg-block" } as const;
const FIGURE = { ok: "text-ink", warn: "text-ask-fg", err: "text-block-fg" } as const;

const PULSE = "inline-block animate-pulse rounded bg-bg-2";

/** `pending`: the same cell with its figure and detail still loading, so nothing moves when they arrive. */
function Meter({ id, label, usedPct, detail, pending, action }: { id: "cpu" | "memory" | "disk"; label: string; usedPct: number | null; detail: string | null; pending?: boolean; action?: React.ReactNode }) {
  const tone = usedPct === null ? "ok" : meterTone(id, usedPct);
  const shown = usedPct === null ? null : Math.round(usedPct);
  return (
    <div className="min-w-0 px-4 py-[13px]" data-testid={`meter-${id}`} data-tone={usedPct === null ? "none" : tone}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[13px] font-semibold text-ink">{label}</span>
        <span className={cn("text-[15px] font-semibold tabular-nums", usedPct === null ? "text-ink-2" : FIGURE[tone])} data-testid={`meter-${id}-pct`}>
          {pending ? <span className={cn(PULSE, "w-9")}>&nbsp;</span> : shown === null ? "–" : `${shown}%`}
        </span>
      </div>
      <div
        className={cn("mt-2 h-[6px] overflow-hidden rounded-full bg-bg-2", pending && "animate-pulse")}
        role="meter"
        aria-label={`${label} in use`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={shown ?? undefined}
        aria-valuetext={pending ? "Loading" : shown === null ? "Not known" : `${shown}%`}
      >
        {usedPct === null ? null : <div className={cn("h-full min-w-[4px] rounded-full transition-[width] duration-500", FILL[tone])} style={{ width: `${Math.min(100, Math.max(0, usedPct))}%` }} />}
      </div>
      <div className="mt-[7px] flex min-h-[18px] flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[12.5px] text-ink-2">
        <span data-testid={`meter-${id}-detail`}>{pending ? <span className={cn(PULSE, "w-24")}>&nbsp;</span> : (detail ?? "\u00a0")}</span>
        {pending ? null : action}
      </div>
    </div>
  );
}

const NOTE: Record<"off" | "unreachable" | "old" | "error", string> = {
  off: "CPU, memory and disk use show here while the agent is on.",
  unreachable: "The agent didn’t answer, so its CPU, memory and disk use are unknown. ControlClaw keeps asking, less often while it stays silent.",
  old: "Update this agent to see its CPU, memory and disk use.",
  error: "Couldn’t read this agent’s CPU, memory and disk use. ControlClaw keeps asking, less often while this lasts.",
};

const GRID = "grid divide-y divide-line sm:grid-cols-3 sm:divide-x sm:divide-y-0";

/** The meters themselves, without fetching. Rendered by `AgentResourceMeters` and by the demo page. */
export function ResourceMeters({ view, error, className, onAddStorage }: { view: AgentResourcesView | null; error?: boolean; className?: string; /** Shows "Add storage" under the disk meter (owners and admins, on an agent with storage of its own). */ onAddStorage?: () => void }) {
  if (!view && !error) {
    return (
      <Card className={cn(GRID, className)} data-testid="agent-resources-loading">
        <Meter id="cpu" label="CPU" usedPct={null} detail={null} pending />
        <Meter id="memory" label="Memory" usedPct={null} detail={null} pending />
        <Meter id="disk" label="Disk" usedPct={null} detail={null} pending />
      </Card>
    );
  }
  if (!view || view.state !== "ok") {
    const state = view?.state ?? "error";
    // The three cells are still laid out, unseen, so the card is as tall as it is with numbers
    // and the page under it does not move when the agent comes back.
    return (
      <Card className={cn("relative", className)} data-testid="agent-resources-note">
        <div className={cn(GRID, "invisible")} aria-hidden>
          <Meter id="cpu" label="CPU" usedPct={null} detail={null} />
          <Meter id="memory" label="Memory" usedPct={null} detail={null} />
          <Meter id="disk" label="Disk" usedPct={null} detail={null} />
        </div>
        <div className="absolute inset-0 flex items-center px-4 text-[13px] text-ink-2">
          <span className="max-w-[68ch]" data-state={state}>
            {NOTE[state]}
          </span>
        </div>
      </Card>
    );
  }
  const { cpu, memory, disk } = view;
  const cores = cpu.cores === null ? null : `${cpu.cores} vCPU`;
  return (
    <Card className={cn(GRID, className)} data-testid="agent-resources">
      <Meter id="cpu" label="CPU" usedPct={cpu.usedPct} detail={cpu.wait === "update" ? "Update this agent to see CPU use" : cpu.wait === "measuring" ? "Measuring, ready in a few seconds" : cpu.wait === "unavailable" ? "CPU use isn’t available" : cpu.usedPct === null ? "Not reported" : cores} />
      <Meter id="memory" label="Memory" usedPct={memory?.usedPct ?? null} detail={memory ? memoryDetail(memory) : "Not reported"} />
      <Meter
        id="disk"
        label="Disk"
        usedPct={disk?.usedPct ?? null}
        detail={disk ? diskDetail(disk) : "Not reported"}
        action={
          onAddStorage ? (
            <button type="button" onClick={onAddStorage} className="whitespace-nowrap font-medium text-brand-ink underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none" data-testid="meter-add-storage">
              Add storage
            </button>
          ) : null
        }
      />
    </Card>
  );
}

/**
 * CPU, memory and disk on an agent's Home tab (docs/features/health-check.md). Read from the agent
 * after the tab opens and every 20 s while the page is visible, less often while the agent gives no
 * numbers (`nextReadMs`); nothing is asked while the agent's server is off. It is only mounted on
 * the Home tab, so another tab stops it.
 */
export function AgentResourceMeters({ vmId, on, className, addStorage, reload = 0 }: { vmId: string; on: boolean; className?: string; /** Offer "Add storage": an owner or admin, on an agent with storage of its own. */ addStorage?: boolean; /** Bumped by a page that grew the disk itself (the agent page's Machine section): read again at once. */ reload?: number }) {
  const [view, setView] = useState<AgentResourcesView | null>(null);
  const [error, setError] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  // Counts grows, so the meters are read again at once after one.
  const [grown, setGrown] = useState(0);

  useEffect(() => {
    if (!on) return;
    let gone = false;
    let asking = false;
    let failed = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      if (asking) return;
      clearTimeout(timer);
      // Hidden: nothing is asked; coming back to the page asks at once.
      if (document.visibilityState !== "visible") return;
      asking = true;
      try {
        const next = await orpc.health.resources({ vmId });
        if (gone) return;
        // The stat cards above show the same reading (AgentHomeStats).
        publishResources(vmId, next);
        if (next.state === "unreachable") {
          // The last numbers stay up through one read the agent did not answer (a busy agent can
          // miss the 4 s), then give way to the note.
          const first = ++failed === 1;
          setView((last) => (first && last?.state === "ok" ? last : next));
        } else {
          // An agent too old to answer will not start to between two reads either.
          failed = next.state === "old" ? failed + 1 : 0;
          setView(next);
        }
        setError(false);
      } catch {
        if (gone) return;
        if (++failed > 1) {
          setView(null);
          publishResources(vmId, { state: "unreachable" });
        }
        setError(true);
      } finally {
        asking = false;
        if (!gone) timer = setTimeout(() => void ask(), nextReadMs(failed));
      }
    };
    void ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", ask);
      setView(null);
      setError(false);
    };
  }, [vmId, on, grown, reload]);

  if (!on) return <ResourceMeters view={{ state: "off" }} className={className} />;
  return (
    <>
      <ResourceMeters view={view} error={error && !view} className={className} onAddStorage={addStorage ? () => setStorageOpen(true) : undefined} />
      {addStorage ? <GrowStorageDialog vmId={vmId} open={storageOpen} onOpenChange={setStorageOpen} onGrown={() => setGrown((n) => n + 1)} /> : null}
    </>
  );
}
