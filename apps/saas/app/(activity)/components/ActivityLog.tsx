"use client";

import { RoutineSwitch, useShowRoutine } from "@controlclaw/console-ui/kit/RoutineSwitch";
import { AppLogo } from "@/app/(integrations)/components/AppLogo";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Ban,
  Check,
  Download,
  Globe,
  Loader2,
  Play,
  Plug,
  Brain,
  Cable,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Wrench,
} from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { cn } from "@/lib/utils";
import { PageHelpButton } from "@/app/(tour)/components/PageHelp";
import { FalseAlarmButton } from "./FalseAlarmButton";
import {
  VERDICT_LABELS,
  type ActivityRow,
  type ListActivityOutput,
  type SourceFilter,
  type Verdict,
  type VerdictFilter,
} from "../lib/activity.schema";

const PAGE_SIZE = 25;

const VERDICT_CLASSES: Record<Exclude<Verdict, null>, string> = {
  allow: "bg-allow-soft text-allow-fg",
  ask: "bg-ask-soft text-ask-fg",
  block: "bg-block-soft text-block-fg",
  // Outlined rather than filled: a failure of ours, not a refusal by the firewall.
  error: "border border-block/40 bg-transparent text-block-fg",
};

const SOURCES: Array<{ key: SourceFilter; label: string; Icon: typeof Globe }> = [
  { key: "decisions", label: "Decisions", Icon: ShieldCheck },
  { key: "network", label: "Network", Icon: Globe },
  { key: "tools", label: "Tools", Icon: Wrench },
  { key: "runs", label: "Runs", Icon: Play },
  { key: "findings", label: "Findings", Icon: Sparkles },
  { key: "connectors", label: "Integrations", Icon: Plug },
  { key: "brain", label: "Brain", Icon: Brain },
  { key: "mcp", label: "MCP", Icon: Cable },
];

const FILTER_KEYS: VerdictFilter[] = ["all", "allow", "ask", "block"];

const EMPTY_COPY: Record<SourceFilter, string> = {
  decisions: "No events match these filters.",
  network: "No network activity yet. Requests appear here once an agent behind the firewall sends one.",
  tools: "No tool calls yet. Every tool OpenClaw uses (web fetch, shell, browser, …) shows up here within seconds.",
  runs: "No runs yet. Each conversation turn the agent works on shows up here when it finishes.",
  findings: "No findings. Turn on the firewall’s AI review, and anything suspicious in your agents’ traffic shows up here.",
  connectors: "No app calls yet. Connect an app on the Integrations page and give it to an agent. Every call it makes shows up here.",
  brain: "Nothing from the brain yet. Every call a connected agent makes to it, and its nightly run, show up here.",
  mcp: "No MCP calls yet. Every tool an app like Claude calls on ControlClaw for you shows up here, without its arguments.",
};

function formatTime(iso: string) {
  // UTC HH:MM:SS — deterministic across SSR and client, matches design.
  return iso.slice(11, 19);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A finding's repeats: "Seen 3 more times, last at 11:41", with the day when it is not the row's (UTC, like the times). */
export function repeatsText(repeats: NonNullable<ActivityRow["repeats"]>, rowAt: string): string {
  const day = repeats.lastAt.slice(0, 10) === rowAt.slice(0, 10) ? "" : `${Number(repeats.lastAt.slice(8, 10))} ${MONTHS[Number(repeats.lastAt.slice(5, 7)) - 1] ?? ""} `;
  return `Seen ${repeats.count} more ${repeats.count === 1 ? "time" : "times"}, last at ${day}${repeats.lastAt.slice(11, 16)}`;
}

/** Tool and run rows show OpenClaw's status word in the verdict slot (`running`, `failed`, …). */
export function VerdictPill({ verdict, label, finding }: { verdict: Verdict; label?: string | null; finding?: boolean }) {
  if (!verdict) {
    return (
      <span className="inline-flex h-[22px] items-center gap-1 rounded-[7px] bg-bg-2 px-2 text-[11.5px] font-semibold text-ink-2">
        <Activity className="h-3 w-3" />
        {label ?? "info"}
      </span>
    );
  }
  const Icon = finding ? Sparkles : verdict === "allow" ? Check : verdict === "block" ? Ban : verdict === "error" ? AlertTriangle : label ? Loader2 : UserCheck;
  return (
    <span
      className={cn(
        "inline-flex h-[22px] items-center gap-1 rounded-[7px] px-2 text-[11.5px] font-semibold",
        VERDICT_CLASSES[verdict],
      )}
    >
      <Icon className="h-3 w-3" />
      {label ?? (verdict === "error" ? "failed" : verdict)}
    </span>
  );
}

/** What the investigation made of a finding (docs/features/ai-firewall-review.md). */
export function FindingCheckBadge({ check }: { check: NonNullable<ActivityRow["check"]> }) {
  const tone = check.tone === "bad" ? "bg-block-soft text-block-fg" : check.tone === "ok" ? "bg-allow-soft text-allow-fg" : "bg-bg-2 text-ink-2";
  return (
    <span className={cn("inline-flex h-[20px] shrink-0 items-center whitespace-nowrap rounded-[6px] px-1.5 text-[11px] font-semibold", tone)} data-testid="finding-check">
      {check.label}
    </span>
  );
}

/** Upstream HTTP status of a network row, coloured by class. Blocked rows show the block status. */
function StatusCodePill({ code }: { code: number | null | undefined }) {
  if (code == null) return null;
  const tone =
    code >= 500 ? "bg-block-soft text-block-fg" : code >= 400 ? "bg-ask-soft text-ask-fg" : "bg-bg-2 text-ink-2";
  return (
    <span className={cn("inline-flex h-[20px] items-center rounded-[6px] px-1.5 font-mono text-[11px] font-semibold", tone)}>
      {code}
    </span>
  );
}

function escapeCsv(value: string) {
  if (/[",\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

function downloadCsv(rows: ActivityRow[]) {
  const header = ["time", "verdict", "source", "message", "agent", "type", "status_code", "rule", "status"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.createdAt,
        r.verdict ?? "info",
        r.source,
        r.message,
        r.agent ?? "",
        r.type,
        r.statusCode == null ? "" : String(r.statusCode),
        r.rule ?? "",
        r.status ?? "",
      ]
        .map(escapeCsv)
        .join(","),
    );
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `activity-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

interface ActivityLogProps {
  initial: ListActivityOutput;
  /** The view `initial` was fetched for (`?tab=` on the page). */
  initialSource?: SourceFilter;
  /** Owners and admins: False alarm on a finding, and Undo. */
  canMarkFalseAlarms?: boolean;
}

export function ActivityLog({ initial, initialSource = "decisions", canMarkFalseAlarms = false }: ActivityLogProps) {
  const [data, setData] = useState<ListActivityOutput>(initial);
  const [source, setSource] = useState<SourceFilter>(initialSource);
  const [verdict, setVerdict] = useState<VerdictFilter>("all");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  // Model calls and channel polling under ControlClaw's own rules: out of the list unless asked for.
  const [routine, setRoutine] = useShowRoutine();
  // Only Network has routine rows: the switch does not refetch the other views.
  const routineHere = source === "network" ? routine : undefined;
  const reqIdRef = useRef(0);

  /*
    Keep the chosen source in view when the strip is wider than the screen. In an effect keyed on
    `source`, never in the ref: an inline ref runs on every render, this component re-renders on
    every keystroke in the search box, and `scrollIntoView` walks every scrollable ancestor — so
    the console pane would jump back to the filter bar with each character typed.
  */
  const activeSourceRef = useRef<HTMLButtonElement | null>(null);
  const firstSourceRender = useRef(true);
  useEffect(() => {
    if (firstSourceRender.current) {
      firstSourceRender.current = false;
      return;
    }
    activeSourceRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [source]);

  // Debounce search input → q, resetting page in the same render to avoid a
  // stale-offset fetch before the page-reset effect catches up.
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setPage(0);
    }, 250);
    return () => clearTimeout(t);
  }, [qInput]);

  const onSetVerdict = useCallback((v: VerdictFilter) => {
    setVerdict(v);
    setPage(0);
  }, []);

  const onSetSource = useCallback((s: SourceFilter) => {
    setSource(s);
    setPage(0);
  }, []);

  const fetchData = useCallback(async () => {
    const myReq = ++reqIdRef.current;
    setLoading(true);
    try {
      const res = await orpc.activity.listActivity({
        source,
        verdict,
        q,
        routine: routineHere,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      if (reqIdRef.current === myReq) setData(res);
    } catch (err) {
      console.error("listActivity failed", err);
    } finally {
      if (reqIdRef.current === myReq) setLoading(false);
    }
  }, [source, verdict, q, page, routineHere]);

  // Skip the very first fetch — `initial` already covers it.
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    void fetchData();
  }, [fetchData]);

  const { rows, counts, total } = data;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const showingFrom = total === 0 ? 0 : page * PAGE_SIZE + 1;
  const showingTo = page * PAGE_SIZE + rows.length;

  return (
    <>
      <div className="mb-5 flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-[24px] font-semibold tracking-[-0.015em] text-ink">Activity</h1>
          <p className="mt-1 text-[13.5px] text-ink-2">
            {source === "network"
              ? "Every outbound request your agents made through the firewall: host, method, status, and the rule that decided it."
              : source === "findings"
                ? "What the firewall’s AI review flagged in your agents’ traffic, from the minute-by-minute review and the periodic scan."
                : source === "connectors"
                  ? "Every call your agents made to a connected app or an MCP server. Your firewall makes app calls, not the agent’s box, so they have no row under Network."
                  : source === "brain"
                    ? "Every call your agents made to the brain, their shared memory: what they did, never what they saved. Also the brain’s nightly run and its cost."
                  : source === "mcp"
                    ? "Every console tool an app called for you over MCP: who, which app, which tool and how it ended. Never the arguments or the answer."
                  : "Search and export every decision the firewall made, with its time."}
          </p>
        </div>
        <PageHelpButton className="mt-1 h-[34px] w-[34px]" />
        <button
          type="button"
          onClick={() => downloadCsv(rows)}
          disabled={rows.length === 0}
          data-tour="export-csv"
          className="mt-1 inline-flex h-[34px] items-center gap-1.5 rounded-[10px] border border-line bg-surface px-3 text-[13px] font-semibold text-ink hover:bg-bg-2 disabled:opacity-50"
        >
          <Download className="h-[14px] w-[14px]" />
          Export CSV
        </button>
      </div>

      <div className="flex flex-col gap-[18px]">
        <div className="rounded-[14px] border border-line bg-surface" data-tour="activity-filters">
          <div className="flex flex-wrap items-center gap-2.5 px-4 py-3">
            <div className="relative w-[320px] max-w-full">
              <Search className="pointer-events-none absolute left-[11px] top-1/2 h-[14px] w-[14px] -translate-y-1/2 text-ink-2" />
              <input
                type="search"
                aria-label="Search activity"
                value={qInput}
                onChange={(e) => setQInput(e.target.value)}
                placeholder={source === "network" ? "Search hosts, paths, rules, agents…" : "Search messages, sources, agents…"}
                className="h-[34px] w-full rounded-[10px] border border-line bg-surface pl-[34px] pr-3 text-[13px] text-ink placeholder:text-ink-2 focus:border-line-2 focus:outline-none"
              />
            </div>
            {source === "network" ? (
              <RoutineSwitch
                on={routine}
                hidden={data.routine ?? 0}
                onChange={(v) => {
                  setRoutine(v);
                  setPage(0);
                }}
              />
            ) : null}
            <div className="flex-1" />
            <div className="-mx-1 flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[9px] border border-line bg-surface p-0.5 px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {SOURCES.map(({ key, label, Icon }) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onSetSource(key)}
                  className={cn(
                    "inline-flex h-[30px] shrink-0 items-center gap-1.5 rounded-[7px] px-3 text-[12.5px] font-medium whitespace-nowrap",
                    source === key ? "bg-bg-2 font-semibold text-ink" : "text-ink-2 hover:text-ink",
                  )}
                  ref={source === key ? activeSourceRef : undefined}
                >
                  <Icon className="h-[13px] w-[13px]" />
                  {label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-0.5 rounded-[9px] border border-line bg-surface p-0.5">
              {FILTER_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => onSetVerdict(key)}
                  className={cn(
                    "inline-flex h-[30px] items-center gap-1.5 rounded-[7px] px-3 text-[12.5px] font-medium whitespace-nowrap",
                    verdict === key ? "bg-bg-2 font-semibold text-ink" : "text-ink-2 hover:text-ink",
                  )}
                >
                  {VERDICT_LABELS[source][key]}
                  <span className="text-[11px] text-ink-2">{counts[key]}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void fetchData()}
              disabled={loading}
              aria-label="Refresh"
              className="inline-flex h-[30px] w-[30px] items-center justify-center rounded-[8px] border border-line bg-surface text-ink-2 hover:text-ink disabled:opacity-50"
            >
              <RefreshCw className={cn("h-[15px] w-[15px]", loading && "animate-spin")} />
            </button>
          </div>
        </div>

        <div className="rounded-[14px] border border-line bg-surface">
          {rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-4 py-14 text-center text-[13px] text-ink-2">
              <div className="mb-3 grid h-12 w-12 place-items-center rounded-[14px] bg-bg-2 text-ink-2">
                <Activity className="h-5 w-5" />
              </div>
              {EMPTY_COPY[source]}
            </div>
          ) : (
            <div className="flex flex-col">
              {rows.map((row) => (
                /*
                  Two shapes. On a desktop it is one line: time, verdict, message, agent. On a
                  phone the message goes to a second line and wraps — truncating it there left
                  rows reading "agent → …", which is every row saying nothing (T-73).
                */
                <div
                  key={row.id}
                  className="grid grid-cols-[auto_auto_1fr] items-center gap-x-3 gap-y-1 border-b border-line px-4 py-3 text-[13.5px] last:border-b-0 hover:bg-bg/40 sm:grid-cols-[auto_auto_1fr_auto] sm:px-5"
                >
                  <span className="whitespace-nowrap font-mono text-[11.5px] text-ink-2">
                    {formatTime(row.createdAt)}
                  </span>
                  <VerdictPill verdict={row.verdict} label={row.status} finding={row.type === "finding"} />
                  <span className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap text-[11.5px] text-ink-2 sm:order-last">
                    <span className="h-1.5 w-1.5 rounded-full bg-brand" />
                    <span className="truncate">{row.agent ?? "—"}</span>
                  </span>
                  <span className="col-span-3 flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1 text-ink-2 sm:col-span-1 sm:flex-nowrap sm:items-center">
                    {row.app ? <AppLogo name={row.app.name} home={row.app.home ?? undefined} size={18} className="mt-0.5 sm:mt-0" /> : null}
                    <span className="min-w-0 basis-full break-words sm:basis-auto sm:truncate" title={row.title ?? (row.type === "finding" ? row.message : row.type === "connector" && row.rule ? `Rule: ${row.rule}` : undefined)}>
                      <span className="text-ink-2/80">{row.source} →</span>{" "}
                      <span
                        className={cn(
                          "text-ink",
                          (row.type === "egress" || row.type === "tool") && "font-mono text-[12.5px] break-all",
                        )}
                      >
                        {row.message}
                      </span>
                    </span>
                    {row.type === "egress" && <StatusCodePill code={row.statusCode} />}
                    {row.check ? <FindingCheckBadge check={row.check} /> : null}
                    {row.repeats ? (
                      <span className="shrink-0 whitespace-nowrap text-[12px] text-ink-2" data-testid="finding-repeats">
                        {repeatsText(row.repeats, row.createdAt)}
                      </span>
                    ) : null}
                    {row.link ? (
                      <Link href={row.link.href} className="shrink-0 whitespace-nowrap text-[12.5px] font-medium text-brand underline underline-offset-2" data-testid="activity-row-link">
                        {row.link.label}
                      </Link>
                    ) : null}
                    {row.review ? (
                      <button
                        type="button"
                        onClick={() => {
                          const review = row.review!;
                          void openInNewTab(() => orpc.egress.openAiReviewHistory(review), "Couldn’t open the review. Try again.");
                        }}
                        className="shrink-0 whitespace-nowrap text-[12.5px] font-medium text-brand hover:underline"
                        data-testid={`activity-see-review-${row.id}`}
                      >
                        See the review
                      </button>
                    ) : null}
                    {row.falseAlarm ? (
                      <FalseAlarmButton falseAlarm={row.falseAlarm} agent={row.agent} canManage={canMarkFalseAlarms} onChanged={() => void fetchData()} />
                    ) : null}
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between border-t border-line px-4 py-3 text-[12.5px] text-ink-2">
            <span>
              {total === 0
                ? source === "network"
                  ? "No requests"
                  : "No events"
                : `Showing ${showingFrom}–${showingTo} of ${total} ${source === "network" ? "requests" : "events"}`}
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={page === 0 || loading}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="px-1.5 py-1 text-ink-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                Previous
              </button>
              <span>
                Page {Math.min(page + 1, pageCount)} of {pageCount}
              </span>
              <button
                type="button"
                disabled={page + 1 >= pageCount || loading}
                onClick={() => setPage((p) => p + 1)}
                className="px-1.5 py-1 text-ink-2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
