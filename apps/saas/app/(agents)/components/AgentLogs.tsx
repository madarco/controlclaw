"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowUp, Eraser, Pause, Play, Power, RefreshCw, Search, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { BoxPageBody, BoxPageHead, clockTime, dayLabel } from "./box-kit/box-kit";
import {
  BUCKET_MS,
  LEVEL_FILTERS,
  MAX_BUFFERED_LINES,
  filterLines,
  lineKey,
  lineLevel,
  logHistogram,
  newestFirst,
  serviceLabel,
  subsystemSlot,
  type LevelFilter,
  type LineLevel,
  type LogHistogram,
  type LogSource,
  type LogStreamEvent,
  type VmLogLine,
  type VmServiceState,
} from "../lib/agent-logs";

const SNAPSHOT_LINES = 300;
// Reconnects replay the box's 50-line backlog; keys of the last lines catch the overlap.
const DEDUPE_WINDOW = 500;

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

const PILL_TONE = {
  allow: "bg-allow-soft text-allow-fg",
  ask: "bg-ask-soft text-ask-fg",
  block: "bg-block-soft text-block-fg",
  muted: "bg-bg-2 text-ink-2",
} as const;

/** The row's left border and light tint, by the level it is shown with. */
const ROW_TONE: Record<LineLevel, string> = {
  error: "border-l-block bg-block-soft/50",
  warn: "border-l-ask bg-ask-soft/50",
  info: "border-l-transparent",
  debug: "border-l-transparent",
};

const BADGE_TONE: Record<LineLevel, string> = {
  error: "font-semibold text-block-fg",
  warn: "font-semibold text-ask-fg",
  info: "text-ink-2",
  debug: "text-ink-2",
};

/** Subsystem colours, picked by name. Each reads at 4.5:1 or better on the surface, light and dark. */
const SUBSYSTEM_TONES = [
  "text-[oklch(0.5_0.12_250)] dark:text-[oklch(0.8_0.09_250)]",
  "text-[oklch(0.48_0.09_180)] dark:text-[oklch(0.8_0.08_180)]",
  "text-[oklch(0.5_0.13_310)] dark:text-[oklch(0.8_0.09_310)]",
  "text-[oklch(0.5_0.1_70)] dark:text-[oklch(0.82_0.1_80)]",
  "text-[oklch(0.48_0.11_145)] dark:text-[oklch(0.8_0.1_145)]",
  "text-[oklch(0.52_0.13_25)] dark:text-[oklch(0.8_0.09_25)]",
] as const;

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(11, 23) || iso;
  return d.toLocaleTimeString(undefined, { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" }) +
    "." + String(d.getMilliseconds()).padStart(3, "0");
}

/** "05:01 today", "22:40 yesterday", "Sunday 22 Nov, 05:01". */
function formatSince(iso: string | null, now: number): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const day = dayLabel(t, now);
  return day === "Today" || day === "Yesterday" ? `${clockTime(t)} ${day.toLowerCase()}` : `${day}, ${clockTime(t)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function bucketText(b: LogHistogram["buckets"][number]): string {
  const range = `${clockTime(b.start)}–${clockTime(b.start + BUCKET_MS)}`;
  if (!b.covered) return `${range}: before the oldest line on this page`;
  return `${range}: ${plural(b.info, "line", "lines")}, ${plural(b.warn, "warning", "warnings")}, ${plural(b.error, "error", "errors")}`;
}

/** Lines per five minutes over the hour, stacked by level. */
function LogChart({ hist }: { hist: LogHistogram }) {
  const max = Math.max(1, ...hist.buckets.map((b) => b.info + b.warn + b.error));
  const lines = hist.buckets.reduce((n, b) => n + b.info + b.warn + b.error, 0);
  const from = clockTime(hist.end - hist.buckets.length * BUCKET_MS);
  const label =
    `Log lines per 5 minutes, ${hist.partialFrom ? clockTime(hist.partialFrom) : from} to ${clockTime(hist.end)}: ` +
    `${plural(lines, "line", "lines")}, including ${plural(hist.warnings, "warning", "warnings")} and ${plural(hist.errors, "error", "errors")}.`;
  return (
    <div role="img" aria-label={label} data-testid="agent-logs-chart" className="flex h-[38px] min-w-0 items-end gap-[3px]">
      {hist.buckets.map((b) => {
        const total = b.info + b.warn + b.error;
        return (
          <div
            key={b.start}
            title={bucketText(b)}
            className={cn(
              "flex min-h-[3px] flex-1 flex-col overflow-hidden rounded-[3px]",
              !b.covered && "h-full border border-dashed border-line",
            )}
            style={b.covered ? { height: `${(total / max) * 100}%` } : undefined}
          >
            {b.error > 0 ? <i className="block bg-block" style={{ flex: b.error * 4 }} /> : null}
            {b.warn > 0 ? <i className="block bg-ask" style={{ flex: b.warn * 3 }} /> : null}
            {b.covered ? <i className={cn("block", total ? "bg-brand/35" : "bg-line")} style={{ flex: b.info || 1 }} /> : null}
          </div>
        );
      })}
    </div>
  );
}

function LevelBadge({ line }: { line: VmLogLine }) {
  const lv = lineLevel(line);
  const unit = line.level === "unit";
  const Icon = lv === "error" ? XCircle : lv === "warn" ? AlertTriangle : unit ? Power : null;
  return (
    <span className={cn("inline-flex items-center gap-1 self-start whitespace-nowrap text-[11px] leading-[19px]", BADGE_TONE[lv], unit && lv === "info" && "text-brand-ink")}>
      {Icon ? <Icon aria-hidden="true" className="h-[11px] w-[11px] shrink-0" /> : null}
      {lv}
    </span>
  );
}

interface AgentLogsProps {
  /** Where the lines come from: the box's own page, or the demo's generated lines. */
  source: LogSource;
  /** Start with this search or level filter (the demo's no-match state). */
  initialQuery?: string;
  initialLevel?: LevelFilter;
}

/**
 * The log viewer itself. It knows nothing about where the lines come from, so the same component
 * runs on the box's own Logs page (`app/(agents)/box/logs-main.tsx`) and in the demo.
 */
export function AgentLogs({ source: src, initialQuery = "", initialLevel = "all" }: AgentLogsProps) {
  const [lines, setLines] = useState<VmLogLine[]>([]);
  const [service, setService] = useState<VmServiceState | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState<"connecting" | "live" | "reconnecting">("connecting");
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(0);
  const [level, setLevel] = useState<LevelFilter>(initialLevel);
  const [qInput, setQInput] = useState(initialQuery);
  const [q, setQ] = useState(initialQuery.trim().toLowerCase());
  const [sinceRestart, setSinceRestart] = useState(false);
  // The newest line is at the top; the list follows it while the reader is there.
  const [atTop, setAtTop] = useState(true);
  const [now, setNow] = useState(() => Date.now());

  const seen = useRef<Set<string>>(new Set());
  const pending = useRef<VmLogLine[]>([]);
  const pausedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** The first line shown at the last render, and where it was. */
  const anchor = useRef<{ key: string; top: number } | null>(null);

  const append = useCallback((incoming: VmLogLine[]) => {
    const fresh: VmLogLine[] = [];
    for (const line of incoming) {
      const key = lineKey(line);
      if (seen.current.has(key)) continue;
      seen.current.add(key);
      fresh.push(line);
    }
    if (fresh.length === 0) return;
    setLines((prev) => {
      const next = prev.concat(fresh);
      if (next.length <= MAX_BUFFERED_LINES) return next;
      const trimmed = next.slice(next.length - MAX_BUFFERED_LINES);
      seen.current = new Set(trimmed.slice(-DEDUPE_WINDOW).map(lineKey));
      return trimmed;
    });
  }, []);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await src.snapshot(SNAPSHOT_LINES);
      setService(res.service);
      setWarning(res.warning ?? null);
      append(res.lines);
    } catch (e) {
      // The box page's source words its own errors (session expired, error code); keep those.
      setError(e instanceof Error && e.message ? e.message : "Couldn’t load the log. The agent may be starting up or paused. Refresh to try again.");
    } finally {
      setLoading(false);
    }
  }, [src, append]);

  useEffect(() => {
    pausedRef.current = paused;
    if (!paused && pending.current.length) {
      const buffered = pending.current;
      pending.current = [];
      setHeld(0);
      append(buffered);
    }
  }, [paused, append]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  useEffect(() => {
    const close = src.stream((event: LogStreamEvent) => {
      if (event.type === "line") {
        if (pausedRef.current) {
          pending.current.push(event.line);
          setHeld(pending.current.length);
        } else append([event.line]);
        return;
      }
      if (event.type === "service") {
        setService((prev) => {
          // A state change (stopped, crashed, back up) is explained by journal lines that only
          // the snapshot carries; refetch it. Dedupe keeps the list free of repeats.
          if (prev && prev.active !== event.service.active) void loadSnapshot();
          return event.service;
        });
        setLive("live");
        return;
      }
      setLive("reconnecting");
    });
    return close;
  }, [src, append, loadSnapshot]);

  useEffect(() => {
    const t = setTimeout(() => setQ(qInput.trim().toLowerCase()), 250);
    return () => clearTimeout(t);
  }, [qInput]);

  // The chart's hour ends now: move it along while the page is open.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const sinceTs = sinceRestart && service?.since ? Date.parse(service.since) : null;
  const visible = useMemo(() => newestFirst(filterLines(lines, { level, q, sinceTs })), [lines, level, q, sinceTs]);
  // Row keys that stay with their line when new ones go in above it (an index would not): the
  // line's own key, numbered from the oldest when the same one appears twice.
  const rowKeys = useMemo(() => {
    const seenKeys = new Map<string, number>();
    const keys: string[] = new Array(visible.length);
    for (let i = visible.length - 1; i >= 0; i--) {
      const k = lineKey(visible[i]);
      const n = seenKeys.get(k) ?? 0;
      seenKeys.set(k, n + 1);
      keys[i] = `${k}#${n}`;
    }
    return keys;
  }, [visible]);
  // Recomputed with each new line, so it stays current between the 30-second ticks.
  const hist = useMemo(() => logHistogram(lines, Math.max(now, Date.now())), [lines, now]);

  // New lines go in at the top. At the top, stay there and they show. Scrolled down to read, keep
  // the lines being read where they are: the line that was first moves down by the height of the
  // lines put above it, and the list moves with it. The browser's own scroll anchoring is off on
  // the list, so it does not move it a second time.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prev = anchor.current;
    const first = el.querySelector<HTMLElement>("[data-testid=agent-logs-line]");
    if (atTop) el.scrollTop = 0;
    else if (prev) {
      const same = [...el.querySelectorAll<HTMLElement>("[data-testid=agent-logs-line]")].find((row) => row.dataset.key === prev.key);
      if (same && same.offsetTop > prev.top) el.scrollTop += same.offsetTop - prev.top;
    }
    anchor.current = first ? { key: first.dataset.key ?? "", top: first.offsetTop } : null;
  }, [visible, atTop]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setAtTop(el.scrollTop < 40);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = 0;
    setAtTop(true);
  };

  const clear = () => {
    setLines([]);
    seen.current = new Set();
    pending.current = [];
    setHeld(0);
  };

  const showEverything = () => {
    setQInput("");
    setQ("");
    setLevel("all");
    setSinceRestart(false);
  };

  const meta = serviceLabel(service);
  const since = formatSince(service?.since ?? null, now);
  const stopped = service !== null && service.active !== "active";
  const windowNote =
    hist.partialFrom !== null
      ? `since ${clockTime(hist.partialFrom)}`
      : hist.end < now - 60_000
        ? `in the hour before ${clockTime(hist.end)}`
        : "in the last hour";
  const levelName = LEVEL_FILTERS.find((f) => f.key === level)?.label.toLowerCase();
  const noMatchText =
    `No line matches${q ? ` “${qInput.trim()}”` : ""}` +
    `${level !== "all" ? ` in ${levelName}` : ""}${sinceTs !== null ? " since the restart" : ""}.`;
  const liveLabel = paused ? "Paused" : live === "live" ? "Live" : live === "reconnecting" ? "Reconnecting" : "Connecting";

  return (
    <div className="flex flex-col gap-3.5" data-testid="agent-logs">
      <section aria-label="OpenClaw service" className="rounded-xl border border-line bg-surface">
        <div className="grid items-center gap-x-5 gap-y-3 px-4 py-3 md:grid-cols-[auto_minmax(0,1fr)_auto]">
          <div className="grid min-w-0 gap-1">
            <span
              className={cn("inline-flex w-fit items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12.5px] font-medium", PILL_TONE[meta.tone])}
              data-testid="agent-logs-service"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
              OpenClaw {meta.label.toLowerCase()}
            </span>
            {service ? (
              <span className="text-[12.5px] text-ink-2">
                {since ? (service.active === "active" ? `since ${since}` : `last started ${since}`) : null}
                {service.restarts > 0 ? ` · ${plural(service.restarts, "restart", "restarts")}` : null}
                {stopped && service.exitStatus !== null && service.exitStatus !== 0 ? ` · exit ${service.exitStatus}` : null}
              </span>
            ) : null}
          </div>
          <LogChart hist={hist} />
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setLevel(level === "error" ? "all" : "error")}
              aria-pressed={level === "error"}
              data-testid="agent-logs-count-error"
              className={cn(
                "inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 text-[12.5px] text-ink",
                level === "error" ? "border-block-border bg-block-soft" : "border-line bg-surface hover:bg-bg-2",
                FOCUS,
              )}
            >
              <XCircle aria-hidden="true" className="h-[14px] w-[14px] text-block-fg" />
              <b className="font-semibold tabular-nums">{hist.errors}</b>
              {hist.errors === 1 ? "error" : "errors"}
            </button>
            <button
              type="button"
              onClick={() => setLevel(level === "warn" ? "all" : "warn")}
              aria-pressed={level === "warn"}
              data-testid="agent-logs-count-warn"
              className={cn(
                "inline-flex h-[30px] items-center gap-1.5 rounded-full border px-3 text-[12.5px] text-ink",
                level === "warn" ? "border-ask-border bg-ask-soft" : "border-line bg-surface hover:bg-bg-2",
                FOCUS,
              )}
            >
              <AlertTriangle aria-hidden="true" className="h-[14px] w-[14px] text-ask-fg" />
              <b className="font-semibold tabular-nums">{hist.warnings}</b>
              {hist.warnings === 1 ? "warning" : "warnings"}
            </button>
            <span className="text-[12px] text-ink-2">{windowNote}</span>
          </div>
        </div>
        {stopped ? (
          <div className="border-t border-line px-4 py-2.5 text-[12.5px] text-ink-2">
            OpenClaw isn’t running on this agent. These are the last lines it wrote, and the service journal. To see new
            lines as they come in, start OpenClaw from the agent’s settings in the console.
          </div>
        ) : null}
        {warning ? <div className="border-t border-line px-4 py-2.5 text-[12.5px] text-ask-fg">{warning}</div> : null}
      </section>

      <section aria-label="Log lines" className="overflow-hidden rounded-xl border border-line bg-surface">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2.5">
          <label className="relative w-[300px] max-w-full min-w-0 flex-auto sm:flex-none">
            <span className="sr-only">Search the log</span>
            <Search aria-hidden="true" className="pointer-events-none absolute left-[11px] top-1/2 h-[14px] w-[14px] -translate-y-1/2 text-ink-2" />
            <input
              type="search"
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              placeholder="Search messages and subsystems"
              data-testid="agent-logs-search"
              className="h-[34px] w-full rounded-[10px] border border-line bg-surface pl-[34px] pr-3 text-[13px] text-ink placeholder:text-ink-2 focus:border-line-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40"
            />
          </label>
          <div role="group" aria-label="Level" className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[9px] border border-line bg-surface p-0.5">
            {LEVEL_FILTERS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                onClick={() => setLevel(key)}
                aria-pressed={level === key}
                data-testid={`agent-logs-level-${key}`}
                className={cn(
                  "inline-flex h-[30px] shrink-0 items-center rounded-[7px] px-3 text-[12.5px] font-medium whitespace-nowrap",
                  level === key ? "bg-bg-2 font-semibold text-ink" : "text-ink-2 hover:text-ink",
                  FOCUS,
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setSinceRestart((v) => !v)}
              disabled={!service?.since}
              aria-pressed={sinceRestart}
              data-testid="agent-logs-since-restart"
              className={cn(
                "inline-flex h-[30px] items-center rounded-[8px] px-3 text-[12.5px] font-medium whitespace-nowrap disabled:opacity-50",
                sinceRestart ? "bg-bg-2 text-ink" : "text-ink-2 hover:bg-bg-2 hover:text-ink",
                FOCUS,
              )}
            >
              Since restart
            </button>
            <button
              type="button"
              onClick={() => setPaused((v) => !v)}
              aria-label={paused ? "Resume the live log" : "Pause the live log"}
              data-testid="agent-logs-pause"
              className={cn(
                "inline-flex h-[30px] items-center gap-1.5 rounded-[8px] border border-line px-3 text-[12.5px] font-medium",
                paused ? "bg-bg-2 text-ink" : "bg-surface text-ink hover:bg-bg-2",
                FOCUS,
              )}
            >
              {paused ? <Play aria-hidden="true" className="h-[13px] w-[13px]" /> : <Pause aria-hidden="true" className="h-[13px] w-[13px]" />}
              {paused ? "Resume" : "Pause"}
            </button>
            <button
              type="button"
              onClick={clear}
              aria-label="Clear the lines on screen"
              title="Clear the lines on screen"
              className={cn("inline-flex h-[30px] w-[30px] items-center justify-center rounded-[8px] border border-line bg-surface text-ink-2 hover:text-ink", FOCUS)}
            >
              <Eraser aria-hidden="true" className="h-[15px] w-[15px]" />
            </button>
            <button
              type="button"
              onClick={() => void loadSnapshot()}
              disabled={loading}
              aria-label="Reload the log"
              title="Reload the log"
              className={cn("inline-flex h-[30px] w-[30px] items-center justify-center rounded-[8px] border border-line bg-surface text-ink-2 hover:text-ink disabled:opacity-50", FOCUS)}
            >
              <RefreshCw aria-hidden="true" className={cn("h-[15px] w-[15px]", loading && "animate-spin")} />
            </button>
            <span
              role="status"
              data-testid="agent-logs-live"
              className={cn(
                "inline-flex h-[26px] items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap",
                paused ? "bg-bg-2 text-ink-2" : live === "live" ? "bg-allow-soft text-allow-fg" : live === "reconnecting" ? "bg-ask-soft text-ask-fg" : "bg-bg-2 text-ink-2",
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full bg-current", !paused && live === "live" && "motion-safe:animate-pulse")} />
              {liveLabel}
              {paused && held > 0 ? ` · ${held} new` : null}
            </span>
          </div>
        </div>

        <div className="relative">
          <div
            ref={scrollRef}
            onScroll={onScroll}
            role="log"
            aria-label="OpenClaw log"
            tabIndex={0}
            className={cn("h-[calc(100dvh-420px)] min-h-[340px] overflow-auto py-1.5 font-mono text-[12px] leading-[1.6] [overflow-anchor:none]", FOCUS, "focus-visible:-outline-offset-2")}
          >
            {error ? (
              <div className="px-4 py-12 text-center font-sans text-[13px] text-ink-2">{error}</div>
            ) : visible.length === 0 ? (
              <div className="px-4 py-12 text-center font-sans text-[13px] text-ink-2" data-testid="agent-logs-empty">
                {loading ? (
                  "Loading the log…"
                ) : lines.length === 0 ? (
                  "No log lines yet."
                ) : (
                  <>
                    {noMatchText}{" "}
                    <button type="button" onClick={showEverything} className={cn("font-medium text-brand-ink underline-offset-2 hover:underline", FOCUS)}>
                      Show everything
                    </button>
                  </>
                )}
              </div>
            ) : (
              visible.map((line, i) => {
                const lv = lineLevel(line);
                const unit = line.level === "unit";
                return (
                  <div
                    key={rowKeys[i]}
                    data-testid="agent-logs-line"
                    data-key={lineKey(line)}
                    data-level={lv}
                    className={cn(
                      // A grid, so no part can run into another: on a phone the time, level and
                      // subsystem share the first row and the message has the whole second row; from
                      // `sm` up the message gets the last column. No column is a fixed box its text
                      // can spill out of: the level grows past 58px if it must, the subsystem wraps on a phone and is cut from `sm` up.
                      "grid grid-cols-[auto_auto_minmax(0,1fr)] gap-x-3 border-l-[3px] py-[3px] pr-4 pl-3 hover:bg-bg-2",
                      "sm:grid-cols-[auto_minmax(58px,auto)_minmax(0,170px)_minmax(0,1fr)]",
                      ROW_TONE[lv],
                      unit && lv === "info" && "border-l-brand",
                    )}
                  >
                    <span className="whitespace-nowrap text-ink-2 tabular-nums">{formatTime(line.time)}</span>
                    <LevelBadge line={line} />
                    <span
                      title={line.subsystem}
                      className={cn(
                        "min-w-0 [overflow-wrap:anywhere] sm:truncate",
                        unit ? "text-brand-ink" : line.subsystem ? SUBSYSTEM_TONES[subsystemSlot(line.subsystem, SUBSYSTEM_TONES.length)] : "",
                      )}
                    >
                      {line.subsystem}
                    </span>
                    <span className="col-span-full min-w-0 whitespace-pre-wrap text-ink [overflow-wrap:anywhere] sm:col-span-1">{line.message}</span>
                  </div>
                );
              })
            )}
          </div>
          {!atTop && visible.length > 0 ? (
            <button
              type="button"
              onClick={jumpToLatest}
              data-testid="agent-logs-jump"
              className={cn("absolute top-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-[12px] font-medium text-ink shadow-sm hover:bg-bg-2", FOCUS)}
            >
              <ArrowUp aria-hidden="true" className="h-[13px] w-[13px]" />
              Jump to latest
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/** The whole Logs page as the agent serves it: title, line, and the viewer. */
export function AgentLogsBoxPage(props: AgentLogsProps) {
  return (
    <BoxPageBody wide>
      <BoxPageHead title="Logs" sub="OpenClaw’s own log on this agent, live. Messages can hold what people wrote to the agent." />
      <AgentLogs {...props} />
    </BoxPageBody>
  );
}
