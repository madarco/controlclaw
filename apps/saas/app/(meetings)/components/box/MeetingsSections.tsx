"use client";

import { forwardRef, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, CircleStop, ExternalLink, FileText, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { clockTime, DayHeading, formatDuration, groupByDay, SpeakerAvatar, StatGrid, StatTile } from "@/app/(agents)/components/box-kit/box-kit";
import type { ArchivedMeeting, MeetingOrders, MeetingsBoxState, MeetingSigninState, MeetingsListResponse } from "@controlclaw/meetings/archive";
import type { MeetingMode, MeetingsSchedule, ScheduledMeeting } from "@controlclaw/meetings";
import { wakeHint, type WeekStats } from "../../lib/meetings-view";
import { LIVE, ModePill, Panel, Pill, POLL_MS, StatePill, type PillTone } from "./meeting-bits";
import type { MeetingsSource } from "./MeetingsBoxPage";

/** The meeting the agent is in now: how long, the last lines said, and Open, Switch mode, Leave. */
export function LiveCard({ meeting, state, busy, now, agentName, onOpen, onLeave, onSwitch }: { meeting: ArchivedMeeting; state: MeetingsBoxState; busy: boolean; now: number; agentName: string; onOpen: () => void; onLeave: () => void; onSwitch: () => void }) {
  const mode: MeetingMode = meeting.mode ?? "transcript";
  const minutes = Math.max(0, Math.floor((now - Date.parse(meeting.startedAt)) / 60_000));
  const last = meeting.transcript.slice(-3);
  return (
    <Panel tone="live" testId="meetings-live">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-3 bg-block-soft/40 px-4 py-3.5">
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-block-soft px-2.5 py-1 text-[12px] font-semibold text-block-fg">
          <span className="h-2 w-2 animate-pulse rounded-full bg-block" aria-hidden />
          Live
        </span>
        <div className="min-w-0 flex-1 basis-[220px]">
          <div className="text-[14px] font-semibold text-ink [overflow-wrap:anywhere]">
            In a meeting now{meeting.meetingCode && <> · <span className="font-mono">{meeting.meetingCode}</span></>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12.5px] text-ink-2">
            <span>{minutes} min</span>
            <span aria-hidden>·</span>
            <ModePill mode={mode} />
            {meeting.state !== "active" && <StatePill state={meeting.state} />}
            <span aria-hidden>·</span>
            <span>
              {meeting.transcript.length} line{meeting.transcript.length === 1 ? "" : "s"} so far
            </span>
            {mode === "bidi" && <span className="basis-full">{wakeHint(state.wake, true)}</span>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline-surface" onClick={onOpen}>Open transcript</Button>
          {state.supportedModes.length > 1 && <Button size="sm" variant="outline-surface" disabled={busy} onClick={onSwitch}>Switch mode</Button>}
          <Button size="sm" variant="destructive" disabled={busy} onClick={onLeave}><CircleStop aria-hidden />Leave</Button>
        </div>
      </div>
      {meeting.error && <p className="border-t border-line px-4 py-2 text-[12.5px] text-block-fg">{meeting.error}</p>}
      <div className="flex flex-col gap-2 border-t border-line px-4 py-3" aria-live="polite" aria-label="Last lines said">
        {last.length === 0 ? (
          <p className="text-[12.5px] text-ink-2">{mode === "bidi" ? "Lines appear here when someone talks to the agent." : "Captions appear here as people speak."}</p>
        ) : (
          last.map((c, i) => (
            <div key={`${c.at}-${i}`} className="flex min-w-0 items-center gap-2 text-[13px]">
              <SpeakerAvatar name={c.speaker} isAgent={c.speaker === agentName} size={22} />
              <b className="shrink-0 font-semibold text-ink">{c.speaker}</b>
              <span className="min-w-0 truncate text-ink-2">{c.text}</span>
            </div>
          ))
        )}
      </div>
    </Panel>
  );
}

/** This week's numbers, from the newest page of saved meetings. */
export function WeekCard({ stats }: { stats: WeekStats | null }) {
  const n = stats ? `${stats.meetings}${stats.more ? "+" : ""}` : "—";
  return (
    <StatGrid cols={2} className="sm:grid-cols-2 sm:[&>*:nth-child(n+3)]:border-t sm:[&>*:nth-child(odd)]:border-l-0">
      <StatTile label="This week" value={n} sub={stats?.meetings === 1 ? "meeting" : "meetings"} />
      <StatTile label="In meetings" value={stats ? formatDuration(stats.seconds) : "—"} sub="this week" />
      <StatTile label="Notes written" value={stats ? stats.notes : "—"} sub={stats ? `of ${n}` : undefined} />
      <StatTile
        label="Requests"
        value={stats?.requests ?? "—"}
        sub={stats?.requests == null ? "update the agent to count them" : "wait for you"}
        tone={stats?.requests ? "ask" : undefined}
      />
    </StatGrid>
  );
}

const SCHEDULE: Record<ScheduledMeeting["state"], [string, PillTone]> = { scheduled: ["Will join", "allow"], cancelled: ["Cancelled", "neutral"], joined: ["Joined", "allow"], skipped: ["Skipped", "ask"] };

function startsAt(m: ScheduledMeeting): { day: string; time: string; end: string } {
  const start = new Date(m.start);
  const today = new Date();
  const same = start.toDateString() === today.toDateString();
  return {
    day: same ? "Today" : start.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }),
    time: clockTime(start.getTime()),
    end: clockTime(Date.parse(m.end)),
  };
}

/** What the agent will join by itself: from invites mailed to it and from the calendar. */
export function ComingUp({ schedule, busy, onChange, onOpen }: { schedule: MeetingsSchedule; busy: boolean; onChange: (action: "cancel" | "restore", id: string) => void; onOpen: (id: string) => void }) {
  return (
    <Panel title="Coming up" aside={<span className="text-[12.5px] text-ink-2">Joined by itself in {schedule.mode === "bidi" ? "Bidi" : "Transcript"}</span>} testId="meetings-upcoming">
      {schedule.entries.length === 0 ? (
        <p className="px-4 py-8 text-center text-[13px] text-ink-2">Nothing scheduled. Invites emailed to this agent and calendar events with a Google Meet link show here.</p>
      ) : (
        <ul>
          {schedule.entries.map((m) => {
            const off = m.state === "cancelled" || m.state === "skipped";
            const [label, tone] = m.state === "scheduled" && m.note ? (["Won’t join", "ask"] as const) : SCHEDULE[m.state];
            const at = startsAt(m);
            return (
              <li key={m.id} className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3 last:border-b-0 sm:grid-cols-[72px_minmax(0,1fr)_auto]">
                <div className="text-[12px] leading-tight whitespace-nowrap text-ink-2">
                  {at.day}
                  <b className="block text-[14px] font-semibold text-ink tabular-nums">{at.time}</b>
                </div>
                <div className="min-w-0">
                  <div className={cn("line-clamp-2 text-[13.5px] font-medium [overflow-wrap:anywhere]", off ? "text-ink-2" : "text-ink")}>{m.title || "Google Meet"}</div>
                  <p className="truncate text-[12px] text-ink-2" title={m.organizer}>
                    Until {at.end} · {m.source === "email" ? "Invite from" : "Calendar event by"} {m.organizer}
                  </p>
                  {m.note && <p className="text-[12px] text-ask-fg">{m.note}.</p>}
                </div>
                <div className="col-start-2 flex items-center gap-2 sm:col-start-auto sm:justify-end">
                  <Pill tone={tone}>{label}</Pill>
                  {m.state === "scheduled" && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onChange("cancel", m.id)}>Cancel</Button>}
                  {m.state === "cancelled" && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onChange("restore", m.id)}>Restore</Button>}
                  {m.state === "joined" && m.meetingId && <Button size="sm" variant="ghost" onClick={() => onOpen(m.meetingId!)}>Open</Button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

/**
 * The owner's instructions for what the agent does after a meeting: a section of ControlClaw's instructions
 * on the agent, outside its workspace. Read here; changed on the agent's Meetings tab in the console, with the firewall's code
 * (console-v3 unit 11). "Changed outside the console" compares them with the hash of the last save.
 * Folded by default; the page's Instructions button opens it.
 */
export const OrdersCard = forwardRef<HTMLElement, { source: MeetingsSource; enabled: boolean; consoleUrl: string | null; open: boolean; onOpenChange: (open: boolean) => void }>(function OrdersCard(
  { source, enabled, consoleUrl, open, onOpenChange },
  ref,
) {
  const [orders, setOrders] = useState<MeetingOrders | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    source
      .orders()
      .then((o) => {
        if (!live) return;
        setOrders(o);
        if (o.changedOutside || (o.waiting && enabled)) onOpenChange(true);
      })
      .catch((e) => {
        if (!live) return;
        setError((e as Error).message);
        onOpenChange(true);
      });
    return () => {
      live = false;
    };
    // `enabled` only decides whether the card opens on the first load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);
  // An agent that has not started has no workspace yet: look again until it is there.
  const waiting = orders?.waiting === true;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      source.orders().then(setOrders).catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [source, waiting]);
  return (
    <section ref={ref} className="scroll-mt-4 overflow-hidden rounded-xl border border-line bg-surface" data-testid="meeting-orders">
      <button type="button" aria-expanded={open} onClick={() => onOpenChange(!open)} className="flex w-full flex-wrap items-center gap-2.5 px-4 py-3 text-left hover:bg-bg focus-visible:ring-2 focus-visible:ring-brand focus-visible:outline-none focus-visible:ring-inset">
        <FileText className="h-4 w-4 text-ink-2" aria-hidden />
        <h2 className="text-[14px] font-semibold text-ink">After a meeting</h2>
        <Pill tone={enabled ? "allow" : "neutral"}>{enabled ? "On" : "Off"}</Pill>
        {(orders?.changedOutside || error) && <Pill tone="ask">Check them</Pill>}
        <span className="min-w-0 flex-1 basis-[200px] truncate text-[12.5px] text-ink-2">{enabled ? "The agent follows your meeting instructions." : "The agent only saves notes."}</span>
        <span className="inline-flex shrink-0 items-center gap-1 text-[12.5px] font-medium text-ink">
          {open ? "Hide instructions" : "Meeting instructions"}
          <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} aria-hidden />
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-3 border-t border-line px-4 py-3">
          <p className="max-w-[80ch] text-[12.5px] leading-relaxed text-ink-2">
            {enabled ? "When a meeting’s notes are saved, the agent follows these instructions." : "Off. Turn on “Follow instructions” on this agent’s Meetings tab in your console."} They are changed there, with a confirmation
            code from your firewall.{" "}
            {consoleUrl && (
              <a href={consoleUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-ink underline underline-offset-2" data-testid="meeting-orders-console">
                Change them in the console<ExternalLink className="h-3 w-3" aria-hidden />
              </a>
            )}
          </p>
          {orders?.waiting && (
            <p className="rounded-[10px] bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg" data-testid="meeting-orders-waiting">
              This agent hasn’t started yet, so it has no instructions file. The example instructions show here a few seconds after it starts.
            </p>
          )}
          {orders?.changedOutside && (
            <p className="rounded-[10px] bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg">
              These instructions were changed outside the console, by the agent or in Files. Read them; saving them in the console confirms them.
            </p>
          )}
          {error && <p role="alert" className="text-[12.5px] text-block-fg">{error}</p>}
          {orders &&
            !orders.waiting &&
            (orders.text.trim() ? (
              <pre className="max-h-[320px] overflow-auto rounded-[10px] bg-bg-2 px-3 py-2.5 font-mono text-[12.5px] leading-[1.55] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]" data-testid="meeting-orders-text">
                {orders.text}
              </pre>
            ) : (
              <p className="text-[12.5px] text-ink-2">No instructions: the agent only saves notes.</p>
            ))}
          {!orders && !error && <p className="text-[12.5px] text-ink-2">Loading…</p>}
          <p className="max-w-[80ch] text-[12px] leading-relaxed text-ink-2">
            Kept on this agent in ControlClaw’s instructions, outside its working folder. What is said in a meeting isn’t an instruction, but a crafted sentence can still mislead a model. Your firewall’s rules stay the
            hard limit on what the agent can reach.
          </p>
        </div>
      )}
    </section>
  );
});

/**
 * Google sign-in for meetings (docs/features/meetings.md). The owner signs in once in a window on
 * the agent's screen; the session stays on this agent and the agent then joins as that account.
 */
export function SigninCard({ signin, busy, locked, error, screenHref, onStep }: { signin: MeetingSigninState; busy: boolean; locked: boolean; error: string | null; screenHref: string; onStep: (step: "start" | "finish" | "clear") => void }) {
  const { account, status } = signin;
  const who = <span className="font-medium break-all text-ink">{account}</span>;
  return (
    <Panel
      title="Google sign-in"
      aside={
        <>
          {status === "ready" && <Pill tone="allow">Signed in</Pill>}
          {status === "expired" && <Pill tone="ask">Sign-in needed</Pill>}
          <span className="flex-1" />
          {status === "none" && <Button size="sm" variant="brand" disabled={busy || locked} onClick={() => onStep("start")}>Sign in</Button>}
          {status === "expired" && <Button size="sm" variant="brand" disabled={busy || locked} onClick={() => onStep("start")}>Sign in again</Button>}
          {(status === "ready" || status === "expired") && <Button size="sm" variant="outline-surface" disabled={busy || locked} onClick={() => onStep("clear")}>Sign out</Button>}
        </>
      }
    >
      <div className="flex flex-col gap-2.5 px-4 py-3 text-[12.5px] leading-relaxed text-ink-2">
        {status === "none" && <p className="max-w-[80ch]">The agent can join signed in as {who}: under that account’s name, and without the waiting room in meetings the account is invited to. Without it the agent joins as a guest.</p>}
        {status === "pending" && (
          <>
            <ol className="flex max-w-[80ch] list-decimal flex-col gap-1 pl-5">
              <li>Open the agent’s screen. A Google sign-in window is open there.</li>
              <li>Sign in as {who}.</li>
              <li>Come back here and press Done.</li>
            </ol>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline-surface" asChild><a href={screenHref} target="_blank" rel="noreferrer">Open the agent’s screen</a></Button>
              <Button size="sm" variant="brand" disabled={busy} onClick={() => onStep("finish")}>{busy ? "Checking…" : "Done"}</Button>
              <Button size="sm" variant="outline-surface" disabled={busy} onClick={() => onStep("clear")}>Cancel</Button>
            </div>
            <p>The window closes by itself after 15 minutes. The agent can’t use its browser while it is open.</p>
          </>
        )}
        {status === "ready" && <p className="max-w-[80ch]">The agent joins meetings as {who}.</p>}
        {status === "expired" && <p className="max-w-[80ch]">Google ended the sign-in for {who}. The agent joins as a guest until you sign in again.</p>}
        {error && <p role="alert" className="text-block-fg">{error}</p>}
        {signin.connected === false && status !== "pending" && (
          <p className="max-w-[80ch] rounded-[10px] bg-ask-soft px-3 py-2 text-ask-fg">Reconnect the Google account under Integrations. Until then, the agent can’t use Gmail, Calendar or Drive. Meetings still work, and this sign-in stays.</p>
        )}
        {status !== "pending" && (
          <details className="max-w-[80ch] text-[12px]">
            <summary className="cursor-pointer font-medium text-ink">What signing in gives the agent</summary>
            <p className="mt-1.5">
              You type the password and any 2-step code on the agent’s screen, which the agent itself could watch. After that, this agent keeps a Google session, like a sign-in in its browser. The agent can then act as this
              account on Google’s sites. Use an account made for the agent, not your own. Sign out removes the session from this agent. To end it at Google too, sign this device out in the account’s{" "}
              <a className="underline" href="https://myaccount.google.com/device-activity" target="_blank" rel="noreferrer">devices list</a>.
            </p>
          </details>
        )}
      </div>
    </Panel>
  );
}

function NotesState({ notes }: { notes: "ready" | "pending" | "none" }) {
  if (notes === "ready") return <span className="inline-flex items-center gap-1 text-[12.5px] font-medium text-allow-fg"><FileText className="h-3.5 w-3.5" aria-hidden />Notes</span>;
  if (notes === "pending") return <span className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-2"><span className="h-3 w-3 animate-spin rounded-full border-2 border-line-2 border-t-brand" aria-hidden />Writing notes</span>;
  return <span className="text-[12.5px] text-ink-2">No notes</span>;
}

function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const last = Math.max(1, Math.ceil(total / pageSize));
  if (last <= 1) return null;
  return (
    <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-2.5">
      <span className="text-[12.5px] text-ink-2">Page {page} of {last}</span>
      <div className="flex gap-2">
        <Button size="sm" variant="outline-surface" disabled={page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft aria-hidden />Newer</Button>
        <Button size="sm" variant="outline-surface" disabled={page >= last} onClick={() => onPage(page + 1)}>Older<ChevronRight aria-hidden /></Button>
      </div>
    </div>
  );
}

/** Saved meetings, a day at a time, with Delete all and the pager. */
export function SavedMeetings({ list, total, deletionPending, busy, basePath, now, onOpen, onPage, onDeleteAll }: { list: MeetingsListResponse | null; total: number | null; deletionPending: boolean; busy: boolean; basePath: string; now: number; onOpen: (id: string) => void; onPage: (p: number) => void; onDeleteAll: () => void }) {
  return (
    <Panel
      title="Saved meetings"
      aside={
        <>
          <span className="text-[12.5px] text-ink-2 tabular-nums">{total ?? ""}</span>
          <span className="flex-1" />
          {total !== null && (total > 0 || deletionPending) && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onDeleteAll}>
              <Trash2 aria-hidden />
              {deletionPending ? "Retry deletion" : "Delete all"}
            </Button>
          )}
        </>
      }
    >
      {!list ? (
        <p className="px-4 py-10 text-center text-[13px] text-ink-2">Loading…</p>
      ) : list.total === 0 ? (
        <p className="px-4 py-10 text-center text-[13px] text-ink-2">No meetings yet. Transcripts and notes show here after the agent joins one.</p>
      ) : (
        <>
          {groupByDay(list.meetings, (m) => Date.parse(m.startedAt), now).map((g, gi) => (
            <div key={g.label} className={cn(gi === 0 && "[&>div:first-child]:border-t-0")}>
              <DayHeading label={g.label} count={g.rows.length} />
              <ul>
                {g.rows.map((m) => {
                  const live = LIVE.includes(m.state);
                  return (
                    <li key={m.id} className="border-b border-line last:border-b-0">
                      <a
                        href={`${basePath}/${m.id}`}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                          e.preventDefault();
                          onOpen(m.id);
                        }}
                        className="grid grid-cols-[64px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-4 py-3 hover:bg-bg focus-visible:bg-bg focus-visible:ring-2 focus-visible:ring-brand focus-visible:outline-none focus-visible:ring-inset md:grid-cols-[64px_minmax(0,1fr)_150px_92px_112px_16px] md:gap-x-4"
                      >
                        <span className="text-[13px] font-medium whitespace-nowrap text-ink tabular-nums">{clockTime(Date.parse(m.startedAt))}</span>
                        <span className="min-w-0">
                          <span className="flex flex-wrap items-center gap-2 text-[13.5px] font-medium text-ink">
                            Google Meet
                            {(live || m.failed) && <StatePill state={m.failed ? "failed" : m.state} />}
                          </span>
                          <span className="mt-0.5 block truncate text-[12px] text-ink-2">
                            {m.meetingCode && <span className="font-mono">{m.meetingCode}</span>}
                            {m.meetingCode && m.captions > 0 && " · "}
                            {m.captions > 0 && `${m.captions} line${m.captions === 1 ? "" : "s"}`}
                            {(m.requestsWaiting ?? 0) > 0 && (
                              <>
                                {" · "}
                                <span className="font-medium text-ask-fg">
                                  {m.requestsWaiting} request{m.requestsWaiting === 1 ? "" : "s"} waiting
                                </span>
                              </>
                            )}
                          </span>
                        </span>
                        <ChevronRight className="h-4 w-4 text-ink-2 md:hidden" aria-hidden />
                        <span className="col-span-3 col-start-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 md:contents">
                          <span className="flex items-center gap-2 md:justify-end">
                            <span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-bg-2 md:block" aria-hidden>
                              <span className="block h-full rounded-full bg-brand/60" style={{ width: `${Math.min(100, (m.durationSeconds ?? 0) / 36)}%` }} />
                            </span>
                            <span className="text-[12.5px] text-ink-2 tabular-nums">{m.durationSeconds === null ? (live ? "Now" : "—") : formatDuration(m.durationSeconds)}</span>
                          </span>
                          <span><ModePill mode={m.mode} /></span>
                          <NotesState notes={m.notes} />
                        </span>
                        <ChevronRight className="hidden h-4 w-4 text-ink-2 md:block" aria-hidden />
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          <Pager page={list.page} pageSize={list.pageSize} total={list.total} onPage={onPage} />
        </>
      )}
    </Panel>
  );
}
