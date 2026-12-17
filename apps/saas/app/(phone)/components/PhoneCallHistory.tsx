"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowDownLeft, ArrowLeft, ArrowUpRight, ChevronRight, RefreshCw, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { BoxPageHead, DayHeading, StatGrid, StatTile, clockTime, dayLabel, formatDuration, groupByDay } from "@/app/(agents)/components/box-kit/box-kit";
import { PHONE_MODE_LABEL, type PhoneCallDetail, type PhoneCallSummary, type PhoneHistoryResponse } from "@controlclaw/phone/history";
import {
  SLOW_FIRST_ANSWER_MS,
  bareModel,
  callStats,
  endText,
  errorWords,
  fallbackWords,
  latencyText,
  voiceModelName,
} from "../lib/phone-history-view";

/** Where calls come from: the box's own routes, or fixtures on the demo page. */
export interface PhoneHistorySource {
  list: () => Promise<PhoneHistoryResponse>;
  detail: (id: string) => Promise<PhoneCallDetail>;
  remove: (target: { id: string } | { all: true }) => Promise<{ deleted: number }>;
}

const SUB = "Phone calls and their transcripts, kept on this agent. Numbers show their last four digits.";

const MODE_TONE = {
  realtime: "bg-allow-soft text-allow-fg",
  classic: "bg-bg-2 text-ink-2",
  fallback: "bg-ask-soft text-ask-fg",
} as const;

const btn =
  "inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface px-3 text-[13.5px] font-medium text-ink shadow-xs outline-none hover:bg-bg-2 focus-visible:ring-2 focus-visible:ring-brand/50 disabled:opacity-50";

/** "14:14:05" in the browser's time zone: turns on a call are seconds apart. */
function secondsTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function other(call: PhoneCallSummary): string {
  return call.direction === "inbound" ? call.from : call.to;
}

function DirectionMark({ call, large }: { call: PhoneCallSummary; large?: boolean }) {
  const inbound = call.direction === "inbound";
  const Icon = inbound ? ArrowDownLeft : ArrowUpRight;
  return (
    <span
      title={inbound ? "Incoming" : "Outgoing"}
      className={cn(
        "grid shrink-0 place-items-center rounded-full",
        large ? "h-[38px] w-[38px]" : "h-8 w-8",
        inbound ? "bg-brand-soft text-brand-ink" : "bg-allow-soft text-allow-fg",
      )}
    >
      <Icon className={large ? "h-[18px] w-[18px]" : "h-[15px] w-[15px]"} aria-hidden />
      <span className="sr-only">{inbound ? "Incoming" : "Outgoing"}</span>
    </span>
  );
}

function ModePill({ call, className }: { call: PhoneCallSummary; className?: string }) {
  return (
    <span className={cn("inline-flex h-[22px] items-center rounded-full px-2.5 text-[11.5px] font-semibold whitespace-nowrap", MODE_TONE[call.mode], className)}>
      {PHONE_MODE_LABEL[call.mode]}
    </span>
  );
}

function LiveBadge() {
  return (
    <span className="inline-flex h-[20px] items-center gap-1 rounded-full bg-block-soft px-2 text-[11px] font-semibold text-block-fg">
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-block" aria-hidden />
      Live
    </span>
  );
}

function DeleteButton({ label, onConfirm, busy, small }: { label: string; onConfirm: () => void; busy: boolean; small?: boolean }) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button type="button" onClick={() => setAsking(true)} className={cn(btn, small && "h-8 px-2.5 text-[13px]")}>
        <Trash2 className="h-[14px] w-[14px]" aria-hidden />
        {label}
      </button>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-[13px]" role="group" aria-label={label}>
      <span className="text-ink-2">Delete for good?</span>
      <Button type="button" variant="destructive" size="sm" disabled={busy} onClick={onConfirm}>
        Delete
      </Button>
      <button type="button" onClick={() => setAsking(false)} className={cn(btn, "h-8 px-3 text-[13px]")}>
        Cancel
      </button>
    </span>
  );
}

function Stats({ calls, now }: { calls: PhoneCallSummary[]; now: number }) {
  const s = callStats(calls, now);
  const share = s.realtimeTried === 0 ? null : Math.round((s.realtimeOk / s.realtimeTried) * 100);
  return (
    <StatGrid cols={4} className="mb-4">
      <StatTile label="Calls" value={s.calls} sub="last 7 days" />
      <StatTile label="Talk time" value={formatDuration(s.talkSeconds)} sub="last 7 days" />
      <StatTile label="First answer" value={latencyText(s.typicalFirstMs)} sub={s.typicalFirstMs === null ? "nothing measured" : "typical"} />
      <StatTile
        label="Realtime voice"
        value={share === null ? "—" : `${share}%`}
        tone={share === null ? undefined : s.fellBack > 0 ? "ask" : "allow"}
        sub={share === null ? "no realtime calls" : s.fellBack > 0 ? `${s.fellBack} fell back to classic` : "no fallbacks"}
      />
    </StatGrid>
  );
}

function CallRow({ call, onOpen }: { call: PhoneCallSummary; onOpen: () => void }) {
  const problems = errorWords(call.errors);
  const slow = call.firstResponseMs !== null && call.firstResponseMs > SLOW_FIRST_ANSWER_MS;
  return (
    <li className="border-b border-line last:border-b-0">
      <button
        type="button"
        onClick={onOpen}
        className="grid w-full grid-cols-[34px_minmax(0,1fr)_64px_16px] items-center gap-3 px-4 py-[11px] text-left outline-none hover:bg-bg-2 focus-visible:bg-bg-2 focus-visible:ring-2 focus-visible:ring-brand/50 focus-visible:ring-inset sm:grid-cols-[34px_minmax(0,1fr)_auto_86px_70px_16px] sm:gap-3.5"
      >
        <DirectionMark call={call} />
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-2.5 text-[13.5px] font-semibold whitespace-nowrap text-ink">
            <span className="tabular-nums">{other(call)}</span>
            <span className="truncate text-[12.5px] font-medium text-ink-2">
              {call.direction === "inbound" ? "called" : "was called"} · {clockTime(call.startedAt)}
            </span>
            {call.active && <LiveBadge />}
          </span>
          {call.fallback ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] text-ask-fg">
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
              <span className="truncate">{fallbackWords(call.fallback)}</span>
            </span>
          ) : problems.length > 0 ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] text-block-fg">
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />
              <span className="truncate">{problems[0]}</span>
            </span>
          ) : (
            <span className="mt-0.5 block truncate text-[12.5px] text-ink-2">
              {call.turns} caller turn{call.turns === 1 ? "" : "s"} · {endText(call)}
            </span>
          )}
        </span>
        <ModePill call={call} className="hidden sm:inline-flex" />
        <span className="hidden text-right sm:grid">
          <span className="text-[11px] text-ink-2">First answer</span>
          <span className={cn("text-[13.5px] font-semibold tabular-nums", slow ? "text-ask-fg" : "text-ink")}>{latencyText(call.firstResponseMs)}</span>
        </span>
        <span className="grid text-right">
          <span className="text-[11px] text-ink-2">Length</span>
          <span className="text-[13.5px] font-semibold text-ink tabular-nums">{call.durationSeconds === null ? "live" : formatDuration(call.durationSeconds)}</span>
        </span>
        <ChevronRight className="h-[15px] w-[15px] text-ink-2" aria-hidden />
      </button>
    </li>
  );
}

function Bubble({ entry, agentName }: { entry: PhoneCallDetail["transcript"][number]; agentName: string }) {
  const agent = entry.speaker === "agent";
  return (
    <li
      className={cn(
        "max-w-[min(520px,85%)] rounded-2xl px-[13px] py-[9px] text-[14px] leading-[1.45]",
        agent ? "self-end rounded-br-[5px] bg-brand text-white dark:bg-brand-soft dark:text-brand-soft-fg" : "self-start rounded-bl-[5px] bg-bg-2 text-ink",
      )}
    >
      <span className={cn("mb-0.5 block text-[11px] font-semibold", agent ? "text-white/85 dark:text-brand-soft-fg/85" : "text-ink-2")}>
        {agent ? agentName : "Caller"} · <span className="tabular-nums">{secondsTime(entry.at)}</span>
      </span>
      <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{entry.text}</p>
    </li>
  );
}

function Technical({ call }: { call: PhoneCallDetail }) {
  const rows: [string, string][] = [
    ["Call", call.id],
    ["From", call.from],
    ["To", call.to],
    ["State", call.state],
    ["End reason", call.endReason ?? "—"],
    ["Mode", call.mode],
  ];
  if (call.fallback) rows.push(["Fallback", call.fallback.detail ? `${call.fallback.reason} (${call.fallback.detail})` : call.fallback.reason]);
  rows.push(["Voice", [call.provider, call.model].filter(Boolean).join(" · ") || "—"]);
  if (call.replyModel) rows.push(["Classic replies", call.replyModel]);
  if (call.errors.length > 0) rows.push(["Errors", call.errors.join(" · ")]);
  return (
    <details className="mt-3 text-[12.5px] text-ink-2">
      <summary className="w-fit cursor-pointer rounded outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-brand/50">Technical details</summary>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-lg border border-line bg-surface p-3 font-mono text-[12px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-ink-2">{k}</dt>
            <dd className="text-ink [overflow-wrap:anywhere]">{v}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function CallDetail({
  call,
  agentName,
  now,
  onBack,
  onDelete,
  canDelete,
  busy,
  error,
}: {
  call: PhoneCallDetail;
  agentName: string;
  now: number;
  onBack: () => void;
  onDelete: () => void;
  canDelete: boolean;
  busy: boolean;
  error: string | null;
}) {
  const problems = errorWords(call.errors);
  const voice = call.mode === "classic" ? "Classic" : (voiceModelName(call.model) ?? "Realtime");
  const replies = call.mode === "classic" ? bareModel(call.model) : bareModel(call.replyModel);
  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        className="mb-3 inline-flex items-center gap-1 rounded text-[13.5px] font-medium text-brand outline-none hover:underline focus-visible:ring-2 focus-visible:ring-brand/50"
      >
        <ArrowLeft className="h-[14px] w-[14px]" aria-hidden /> All calls
      </button>
      <div className="mb-5 flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-[260px]">
          <h1 className="flex items-center gap-3 text-[24px] font-semibold tracking-[-0.02em] text-ink">
            <DirectionMark call={call} large />
            <span className="tabular-nums">{other(call)}</span>
            {call.active && <LiveBadge />}
          </h1>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13.5px] text-ink-2">
            <span>
              {call.direction === "inbound" ? "Incoming" : "Outgoing"} · {dayLabel(call.startedAt, now)}, {clockTime(call.startedAt)} ·
            </span>
            <ModePill call={call} />
          </p>
        </div>
        {canDelete && !call.active && <DeleteButton label="Delete" small onConfirm={onDelete} busy={busy} />}
      </div>
      {error && <p className="mb-3 text-[13px] text-block-fg">{error}</p>}
      {call.fallback && (
        <div className="mb-3.5 flex items-start gap-2.5 rounded-xl border border-ask-border bg-ask-soft px-3.5 py-3 text-[13.5px] leading-[1.45] text-ask-fg">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <p>
            <b>{call.fallback.reason === "dropped" ? "Realtime voice stopped during the call." : "Realtime voice was not used."}</b> {fallbackWords(call.fallback)}. The call went on
            with classic speech.
          </p>
        </div>
      )}
      {problems.length > 0 && (
        <div className="mb-3.5 flex items-start gap-2.5 rounded-xl border border-block-border bg-block-soft px-3.5 py-3 text-[13.5px] leading-[1.45] text-block-fg">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <ul>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      <StatGrid cols={4} className="mb-4">
        <StatTile label="Length" value={call.durationSeconds === null ? "live" : formatDuration(call.durationSeconds)} sub={endText(call)} />
        <StatTile
          label="First answer"
          value={latencyText(call.firstResponseMs)}
          tone={call.firstResponseMs !== null && call.firstResponseMs > SLOW_FIRST_ANSWER_MS ? "ask" : undefined}
          sub="from the caller's first words"
        />
        <StatTile label="Caller turns" value={call.turns} />
        <StatTile
          label="Voice"
          value={<span className="block text-[19px] leading-[1.3] [overflow-wrap:anywhere]">{voice}</span>}
          sub={
            <>
              {replies && <span className="block truncate">replies: {replies}</span>}
              {call.voiceSeconds != null && <span className="block">voice time: {formatDuration(call.voiceSeconds)}</span>}
            </>
          }
        />
      </StatGrid>
      <section className="overflow-hidden rounded-xl border border-line bg-surface" aria-labelledby="call-transcript">
        <h2 id="call-transcript" className="border-b border-line px-4 py-3 text-[14px] font-semibold text-ink">
          Transcript
        </h2>
        {call.transcriptTruncated && <p className="px-4 pt-3 text-[12.5px] text-ink-2">Only the end of this transcript was kept.</p>}
        {call.transcript.length === 0 ? (
          <p className="px-4 py-10 text-center text-[13.5px] text-ink-2">Nothing was said on this call.</p>
        ) : (
          <ol className="flex flex-col gap-2 p-4">
            {call.transcript.map((t, i) => (
              <Bubble key={i} entry={t} agentName={agentName} />
            ))}
          </ol>
        )}
      </section>
      <Technical call={call} />
    </div>
  );
}

/**
 * The agent's Calls page: stats for the last seven days, the calls by day, and each call's detail with
 * its transcript. The history and its transcripts live on the agent box; this view reads them from there.
 */
export function PhoneCallHistory({
  source,
  canDelete,
  agentName = "Agent",
  now: fixedNow,
  openId,
}: {
  source: PhoneHistorySource;
  canDelete: boolean;
  /** Shown on the agent's bubbles in a transcript. */
  agentName?: string;
  /** A fixed "now" for demos; the browser's clock otherwise. */
  now?: number;
  /** A call to open first (demos). */
  openId?: string;
}) {
  const [data, setData] = useState<PhoneHistoryResponse | null>(null);
  const [open, setOpen] = useState<PhoneCallDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const now = fixedNow ?? Date.now();

  const load = useCallback(async () => {
    setBusy(true);
    try {
      setData(await source.list());
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [source]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!openId) return;
    source.detail(openId).then(setOpen, (e: Error) => setError(e.message));
  }, [openId, source]);

  const show = async (id: string) => {
    try {
      setOpen(await source.detail(id));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const remove = async (target: { id: string } | { all: true }) => {
    setBusy(true);
    try {
      await source.remove(target);
      setOpen(null);
      await load();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  if (open)
    return (
      <CallDetail
        call={open}
        agentName={agentName}
        now={now}
        canDelete={canDelete}
        busy={busy}
        error={error}
        onBack={() => {
          setOpen(null);
          setError(null);
        }}
        onDelete={() => void remove({ id: open.id })}
      />
    );

  const calls = data?.calls ?? [];
  return (
    <div>
      <BoxPageHead title="Calls" sub={SUB}>
        <button type="button" onClick={() => void load()} disabled={busy} aria-label="Refresh calls" className={cn(btn, "w-9 px-0")}>
          <RefreshCw className={cn("h-[15px] w-[15px]", busy && "animate-spin")} aria-hidden />
        </button>
        {canDelete && calls.some((c) => !c.active) && <DeleteButton label="Delete all" onConfirm={() => void remove({ all: true })} busy={busy} />}
      </BoxPageHead>
      {error && <p className="mb-3 rounded-xl border border-block-border bg-block-soft px-3.5 py-2.5 text-[13px] text-block-fg">{error}</p>}
      {!data && !error && <p className="py-10 text-center text-[13.5px] text-ink-2">Loading calls…</p>}
      {data && !data.available && (
        <div className="rounded-xl border border-line bg-surface px-4 py-10 text-center">
          <p className="text-[14px] font-semibold text-ink">Phone isn’t set up on this agent yet</p>
          <p className="mt-1 text-[13px] text-ink-2">Assign it a number on the Phone page in your console.</p>
        </div>
      )}
      {data && data.available && calls.length === 0 && (
        <div className="rounded-xl border border-line bg-surface px-4 py-10 text-center">
          <p className="text-[14px] font-semibold text-ink">No calls yet</p>
          <p className="mt-1 text-[13px] text-ink-2">Calls to and from this agent’s number show up here.</p>
        </div>
      )}
      {calls.length > 0 && (
        <>
          <Stats calls={calls} now={now} />
          <div className="overflow-hidden rounded-xl border border-line bg-surface">
            {groupByDay(calls, (c) => c.startedAt, now).map((g, i) => (
              <section key={g.label} aria-label={g.label}>
                <div className={cn(i === 0 && "[&>div]:border-t-0")}>
                  <DayHeading label={g.label} count={g.rows.length} />
                </div>
                <ul>
                  {g.rows.map((c) => (
                    <CallRow key={c.id} call={c} onOpen={() => void show(c.id)} />
                  ))}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
