"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { RUN_KINDS, type RunKind } from "@/app/(activity)/lib/sessions";
import type { AgentTimeline, TimelineBar } from "../lib/agent-stats";

/**
 * The Last 12 hours timeline on an agent's Home tab (docs/plans/agent-stats.md, step 3): one bar
 * per thing the agent did, coloured by kind, with how busy it was and how many tasks it finished.
 * Positioned `div`s in a track, not a chart library. A bar says its kind and how long it took, and
 * for a run somebody asked for, the first line of what they asked (step 4).
 */

export const KIND_LABEL: Record<RunKind, string> = { chat: "Chat", web: "Browsing", meeting: "Meeting", email: "Email", call: "Call", scheduled: "Scheduled" };
// Scheduled runs (heartbeats, scheduled jobs) are the agent's own, so they are drawn faint and grey.
const KIND_BG: Record<RunKind, string> = { chat: "bg-kind-chat", web: "bg-kind-web", meeting: "bg-kind-meeting", email: "bg-kind-email", call: "bg-kind-call", scheduled: "bg-ink-2/35" };

/** Ticks this many hours before now, as drawn. The window's start is the first. */
const TICKS_H = [12, 9, 6, 3];
/** A bar narrower than this share of the track is drawn this wide, so a ten-second chat still shows. */
const MIN_WIDTH_PCT = 0.8;

export function SessionTimeline({ timeline, className }: { timeline: AgentTimeline | null; className?: string }) {
  // By the bar's start and kind, not its place in the list: the minute's refresh can add or drop bars.
  const [hover, setHover] = useState<string | null>(null);
  const from = timeline ? new Date(timeline.from).getTime() : 0;
  const to = timeline ? new Date(timeline.to).getTime() : 1;
  const span = Math.max(1, to - from);
  const hours = span / 3_600_000;
  const pct = (t: number) => ((t - from) / span) * 100;
  const shown = hover !== null ? timeline?.bars.find((b) => barKey(b) === hover) : undefined;
  return (
    <Card className={cn("p-5", className)} data-testid="agent-timeline">
      <div className="mb-3.5 flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold tracking-[-0.01em] text-ink">Last 12 hours</div>
          <p className="mt-0.5 min-h-[20px] text-[13px] text-ink-2" aria-live="polite">
            {timeline ? (
              <>
                Busy {Math.round(timeline.busy * 100)}% of the time
                {shown ? (
                  <>
                    {" · "}
                    <b className="font-semibold text-ink" data-testid="timeline-hover">
                      {barLabel(shown)}
                    </b>
                  </>
                ) : null}
              </>
            ) : (
              <span className="inline-block h-4 w-40 animate-pulse rounded bg-bg-2" />
            )}
          </p>
        </div>
        <div className="flex flex-col">
          <b className="text-[18px] font-semibold tracking-[-0.02em] tabular-nums text-ink" data-testid="timeline-tasks">
            {timeline ? timeline.tasksDone : "–"}
          </b>
          <span className="text-[11.5px] text-ink-2">tasks done</span>
        </div>
      </div>

      <div
        className="relative h-[30px] rounded-[8px] bg-[repeating-linear-gradient(90deg,var(--muted)_0_6px,var(--muted-2)_6px_7px)]"
        onMouseLeave={() => setHover(null)}
        data-testid="timeline-track"
      >
        {TICKS_H.map((h) => (
          <i key={h} className="absolute top-0 bottom-0 w-px bg-line-2" style={{ left: `${(1 - h / hours) * 100}%` }} />
        ))}
        {/* Scheduled runs first, so the things somebody asked for are drawn over them. */}
        {timeline?.bars.filter((b) => b.kind === "scheduled").concat(timeline.bars.filter((b) => b.kind !== "scheduled")).map((b, i) => {
          const left = Math.max(0, pct(new Date(b.start).getTime()));
          const right = Math.min(100, pct(new Date(b.end).getTime()));
          const width = Math.max(MIN_WIDTH_PCT, right - left);
          return (
            <span
              key={`${barKey(b)}-${i}`}
              tabIndex={0}
              role="img"
              aria-label={b.title ? `${KIND_LABEL[b.kind]}: ${barLabel(b)}` : barLabel(b)}
              title={b.title ? `${KIND_LABEL[b.kind]}: ${barLabel(b)}` : barLabel(b)}
              data-kind={b.kind}
              data-testid="timeline-bar"
              onMouseEnter={() => setHover(barKey(b))}
              onFocus={() => setHover(barKey(b))}
              onBlur={() => setHover(null)}
              onClick={() => setHover(barKey(b))}
              className={cn(
                "absolute top-1 bottom-1 rounded-[5px] opacity-85 outline-none transition-[opacity,transform] duration-150 focus-visible:ring-2 focus-visible:ring-ink",
                KIND_BG[b.kind],
                b.kind === "scheduled" && "top-[9px] bottom-[9px]",
                hover === barKey(b) && "scale-y-[1.18] opacity-100",
                b.running && "animate-live-blink",
              )}
              style={{ left: `${Math.min(left, 100 - width)}%`, width: `${width}%` }}
            />
          );
        })}
        {timeline && timeline.bars.length === 0 ? (
          <span className="absolute inset-0 flex items-center justify-center text-[12px] text-ink-2" data-testid="timeline-empty">
            No activity in the last 12 hours
          </span>
        ) : null}
        <span className="absolute -top-1 -right-px -bottom-1 w-0.5 rounded-sm bg-ink" aria-hidden="true" />
      </div>

      <div className="relative mt-1 h-[18px] text-[11px] tabular-nums text-ink-2" aria-hidden="true">
        {timeline
          ? TICKS_H.map((h, i) => (
              <span
                key={h}
                className={cn("absolute whitespace-nowrap", i === 0 ? "translate-x-0" : "-translate-x-1/2", i === 2 && "max-sm:hidden")}
                style={{ left: `${(1 - h / hours) * 100}%` }}
              >
                {clock(to - h * 3_600_000)}
              </span>
            ))
          : null}
        <span className="absolute left-full -translate-x-full font-semibold whitespace-nowrap text-ink">Now</span>
      </div>

      <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1.5 text-[12px] text-ink-2" data-testid="timeline-legend">
        {RUN_KINDS.map((k) => (
          <span key={k} className="flex items-center gap-1.5">
            <i className={cn("h-[9px] w-[9px] rounded-[3px]", KIND_BG[k])} />
            {KIND_LABEL[k]}
          </span>
        ))}
      </div>
    </Card>
  );
}

const barKey = (b: TimelineBar) => `${b.kind}@${b.start}`;

/**
 * "Find flights to Lisbon · 14 min, 10:02 to 10:16" for a run with a title, "Browsing · 14 min,
 * 10:02 to 10:16" without one, "… · 3 min so far, since 10:02" for one still going.
 */
export function barLabel(b: TimelineBar): string {
  const start = new Date(b.start).getTime();
  const end = new Date(b.end).getTime();
  const took = duration(end - start);
  const what = b.title || KIND_LABEL[b.kind];
  if (b.running) return `${what} · ${took} so far, since ${clock(start)}`;
  return `${what} · ${took}, ${clock(start)} to ${clock(end)}`;
}

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** "14:05" in the reader's own time. */
function clock(t: number): string {
  return new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}
