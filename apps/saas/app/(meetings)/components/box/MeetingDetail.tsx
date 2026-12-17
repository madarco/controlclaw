"use client";

import { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowLeft, Check, CheckCircle2, Copy, ExternalLink, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { dayLabel, clockTime, formatDuration, SpeakerAvatar, speakerTone } from "@/app/(agents)/components/box-kit/box-kit";
import { sessionPath } from "@controlclaw/meetings/archive";
import type { MeetingDetail, MeetingFollowUp, MeetingTask, MeetingTaskFollowUp } from "@controlclaw/meetings/archive";
import { actionItems, findLines, notesSections, percentages, speakerShares } from "../../lib/meetings-view";
import { clockSeconds, LIVE, MODE_LABEL, ModePill, Panel, Pill, StatePill, type PillTone } from "./meeting-bits";

const SUB_HEAD = "mb-2 text-[11.5px] font-semibold tracking-[0.06em] text-ink-2 uppercase";

/** Markdown the agent's model wrote: no raw HTML, links open in a new tab. */
function Md({ children }: { children: string }) {
  return (
    <div className="text-[13.5px] leading-[1.6] text-ink [overflow-wrap:anywhere] [&_a]:text-brand [&_a]:underline [&_code]:rounded [&_code]:bg-bg-2 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[12.5px] [&_h1]:mt-3 [&_h1]:font-semibold [&_h2]:mt-3 [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:font-semibold [&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1.5 [&_table]:my-2 [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_td]:border-line [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-line [&_th]:px-2 [&_th]:py-1 [&_ul]:list-disc [&_ul]:pl-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> }}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

/** The notes: Summary, Decisions and Action items as sections, each body as Markdown; action items with who. */
function Notes({ text, agentName }: { text: string; agentName: string }) {
  return (
    <div className="flex flex-col gap-4">
      {notesSections(text).map((s, i) => {
        const items = s.heading === "Action items" ? actionItems(s.body) : null;
        return (
          <div key={i}>
            {s.heading && <h3 className={SUB_HEAD}>{s.heading}</h3>}
            {items ? (
              <ul className="flex flex-col gap-2">
                {items.map((a, j) => (
                  <li key={j} className="flex items-start gap-2 text-[13.5px] leading-[1.5] text-ink">
                    <SpeakerAvatar name={a.who} isAgent={a.who === agentName} size={22} />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <b className="font-semibold">{a.who}</b> {a.what}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              s.body && <Md>{s.body}</Md>
            )}
          </div>
        );
      })}
    </div>
  );
}

function notesPlaceholder(m: MeetingDetail): string {
  if (m.mode === "bidi" && !m.transcript.length) return "Bidi conversation. Nothing was captioned or said to the agent.";
  if (LIVE.includes(m.state)) return "The agent writes the notes when this meeting ends.";
  if (m.error) return "No notes for this meeting. See the error above.";
  if (m.notesRetryAt) return `Writing the notes failed. The agent tries again at ${clockSeconds(m.notesRetryAt)}.`;
  if (m.transcript.length) return "Writing notes with this agent’s model…";
  return "No captions were captured.";
}

const FOLLOW_UP: Record<MeetingFollowUp["state"], [string, PillTone]> = { running: ["Working", "allow"], done: ["Done", "allow"], failed: ["Failed", "block"], skipped: ["Skipped", "neutral"] };

/** What the agent did after the meeting, and what people asked it that waits for the owner, as cards. */
function FollowUp({ followUp, busy, agentName, onAnswer }: { followUp: MeetingFollowUp; busy: boolean; agentName: string; onAnswer: (action: "approve" | "dismiss", requestId: string) => void }) {
  const requests = followUp.requests ?? [];
  const done = followUp.done ?? [];
  const [label, tone] = FOLLOW_UP[followUp.state];
  return (
    <Panel
      title="After the meeting"
      testId="meeting-follow-up"
      aside={
        <Pill tone={tone}>
          {followUp.state === "running" && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-allow" />}
          {followUp.state === "done" && <Check className="h-3 w-3" aria-hidden />}
          {label}
          {followUp.endedAt && ` ${clockTime(Date.parse(followUp.endedAt))}`}
        </Pill>
      }
    >
      <div className="flex flex-col gap-3 px-4 py-3.5">
        {followUp.state === "running" && <p className="text-[13px] text-ink-2">The agent is following your meeting instructions.</p>}
        {followUp.error && <p className="rounded-[10px] bg-block-soft px-3 py-2 text-[12.5px] text-block-fg">{followUp.error}</p>}
        {followUp.ordersChanged && <p className="rounded-[10px] bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg">Someone changed the meeting instructions outside the Meetings page before this ran.</p>}
        {followUp.summary && <p className="text-[13.5px] leading-[1.6] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{followUp.summary}</p>}
        {done.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {done.map((d, i) => (
              <li key={i} className="flex items-start gap-2 text-[13.5px] leading-[1.5] text-ink">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-allow-fg" aria-hidden />
                <span className="min-w-0 [overflow-wrap:anywhere]">{d}</span>
              </li>
            ))}
          </ul>
        )}
        {requests.length > 0 && (
          <div>
            <h3 className={cn(SUB_HEAD, "mt-1")}>Asked in the meeting</h3>
            <ul className="flex flex-col gap-2">
              {requests.map((r) => {
                const waiting = r.state === "waiting";
                return (
                  <li key={r.id} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[10px] border px-3 py-2.5", waiting ? "border-ask-border bg-ask-soft/50" : "border-line")} data-testid="meeting-request">
                    <SpeakerAvatar name={r.from} isAgent={r.from === agentName} size={28} />
                    <div className="min-w-0 flex-1 basis-[200px]">
                      <p className="text-[13.5px] leading-[1.5] font-medium text-ink [overflow-wrap:anywhere]">{r.text}</p>
                      <p className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">{r.from} · guests choose their own names</p>
                    </div>
                    {waiting ? (
                      <div className="flex shrink-0 gap-2">
                        <Button size="sm" variant="outline-surface" disabled={busy} onClick={() => onAnswer("dismiss", r.id)}>Dismiss</Button>
                        <Button size="sm" variant="brand" disabled={busy} onClick={() => onAnswer("approve", r.id)}>Approve</Button>
                      </div>
                    ) : (
                      <Pill tone={r.state === "approved" ? "allow" : "neutral"}>{r.state === "approved" ? "Approved" : "Dismissed"}</Pill>
                    )}
                  </li>
                );
              })}
            </ul>
            {requests.some((r) => r.state === "waiting") && <p className="mt-2 text-[12px] text-ink-2">The same requests are in Requests in your console. Approving starts the agent on that one request.</p>}
          </div>
        )}
        {followUp.state === "done" && !followUp.summary && !done.length && !requests.length && <p className="text-[13px] text-ink-2">The agent left no report.</p>}
      </div>
    </Panel>
  );
}

const TASK: Record<MeetingTaskFollowUp["state"], [string, PillTone]> = { queued: ["Waiting", "neutral"], running: ["Working", "allow"], done: ["Done", "neutral"], failed: ["Failed", "block"], left: ["Left for you", "neutral"] };

/**
 * A session in the agent's OpenClaw dashboard: the Control UI on this agent's own domain, behind the
 * same sign-in as this page. The link goes through /__cc/meetings/session, which also pairs this
 * browser with the dashboard on the way. The full key shows on hover.
 */
function SessionLink({ sessionKey, label }: { sessionKey: string; label: string }) {
  if (!sessionPath(sessionKey)) return <code className="font-mono text-[11.5px]">{sessionKey}</code>;
  return (
    <a href={`/__cc/meetings/session?key=${encodeURIComponent(sessionKey)}`} target="_blank" rel="noopener" title={sessionKey} className="text-brand underline-offset-2 hover:underline" data-testid="meeting-session-link">
      {label}
      <ExternalLink className="ml-1 inline h-3 w-3 align-[-1px]" aria-hidden />
    </a>
  );
}

/** The OpenClaw sessions of the meeting's voice lookups (Bidi), one per voice session. */
function LookupSessions({ sessions }: { sessions: NonNullable<MeetingDetail["lookupSessions"]> }) {
  return (
    <Panel title="What the agent looked up" testId="meeting-lookup-sessions">
      <div className="px-4 py-3">
        <p className="text-[12px] text-ink-2">Each lookup the meeting voice asked of the agent, as a session in the OpenClaw dashboard.</p>
        <ul className="mt-2 flex flex-col gap-1 text-[13px]">
          {sessions.map((s, i) => (
            <li key={s.key}><SessionLink sessionKey={s.key} label={sessions.length > 1 ? `Lookups, voice session ${i + 1}` : "Lookups during this meeting"} /></li>
          ))}
        </ul>
      </div>
    </Panel>
  );
}

/**
 * Requests the agent took on during the meeting with Full agent on: each is its own session in the
 * OpenClaw dashboard, with the follow-ups asked about it (run in the same session) under it.
 */
function Tasks({ tasks }: { tasks: MeetingTask[] }) {
  return (
    <Panel title="Done for people in the meeting" testId="meeting-tasks">
      <div className="px-4 py-3">
        <p className="mb-1 text-[12px] text-ink-2">Full agent was on, so the agent did these with all its tools. Guests choose their own names in a meeting.</p>
        <ul className="flex flex-col">
          {tasks.map((t) => (
            <li key={t.n} className="flex flex-wrap items-start gap-x-3 gap-y-1.5 border-t border-line py-2.5 first:border-t-0" data-testid="meeting-task">
              <div className="min-w-0 flex-1 basis-[240px]">
                <p className="text-[13.5px] leading-[1.5] text-ink [overflow-wrap:anywhere]">{t.text}</p>
                {t.result && <p className="text-[13px] leading-[1.5] text-ink-2 [overflow-wrap:anywhere]">{t.result}</p>}
                <p className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">
                  Asked by {t.from || "someone"} at {clockSeconds(t.startedAt)}. <SessionLink sessionKey={t.session} label="Open its session in the OpenClaw dashboard" />
                </p>
                {(t.followUps ?? []).length > 0 && (
                  <ol className="mt-2 flex flex-col gap-2 border-l-2 border-line pl-3" data-testid="meeting-task-followups">
                    {t.followUps!.map((u) => (
                      <li key={u.k} className="flex flex-wrap items-start gap-x-3 gap-y-1" data-testid="meeting-task-followup">
                        <div className="min-w-0 flex-1 basis-[200px]">
                          <p className="text-[13px] leading-[1.5] text-ink [overflow-wrap:anywhere]">{u.text}</p>
                          {u.result && <p className="text-[12.5px] leading-[1.5] text-ink-2 [overflow-wrap:anywhere]">{u.result}</p>}
                          <p className="text-[12px] text-ink-2 [overflow-wrap:anywhere]">Follow-up asked by {u.from || "someone"} at {clockSeconds(u.startedAt)}, in the same session.</p>
                        </div>
                        <Pill tone={TASK[u.state][1]}>{TASK[u.state][0]}</Pill>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
              <Pill tone={TASK[t.state][1]}>{TASK[t.state][0]}</Pill>
            </li>
          ))}
        </ul>
      </div>
    </Panel>
  );
}

/** Each speaker's share of what was said (by characters), as a bar and a list. */
function WhoTalked({ meeting, agentName }: { meeting: MeetingDetail; agentName: string }) {
  const shares = useMemo(() => speakerShares(meeting.transcript), [meeting.transcript]);
  if (!shares.length) return null;
  const pct = percentages(shares.map((s) => s.share));
  return (
    <Panel>
      <div className="px-4 py-3.5">
        <h2 className={SUB_HEAD}>Who talked</h2>
        <div className="mb-3 flex h-2 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={`Share of the meeting each person talked: ${shares.map((s, i) => `${s.name} ${pct[i]}%`).join(", ")}`}>
          {shares.map((s) => (
            <span key={s.name} className={cn("h-full ring-1 ring-ink/10 ring-inset", speakerTone(s.name, s.name === agentName))} style={{ flex: s.share }} />
          ))}
        </div>
        <ul className="flex flex-col gap-2">
          {shares.map((s, i) => (
            <li key={s.name} className="flex items-center gap-2 text-[13px] text-ink">
              <SpeakerAvatar name={s.name} isAgent={s.name === agentName} size={22} />
              <span className="min-w-0 flex-1 truncate">{s.name}</span>
              <b className="font-semibold tabular-nums">{pct[i]}%</b>
            </li>
          ))}
        </ul>
        <p className="mt-2.5 text-[11.5px] text-ink-2">By the words in the transcript.</p>
      </div>
    </Panel>
  );
}

function Transcript({ meeting, live, agentName }: { meeting: MeetingDetail; live: boolean; agentName: string }) {
  const [q, setQ] = useState("");
  const rows = useMemo(() => findLines(meeting.transcript, q), [meeting.transcript, q]);
  const n = meeting.transcript.length;
  return (
    <Panel
      title="Transcript"
      aside={
        <>
          <span className="text-[12.5px] text-ink-2 tabular-nums">{q.trim() ? `${rows.length} of ${n}` : `${n} line${n === 1 ? "" : "s"}`}</span>
          <span className="flex-1" />
          {n > 0 && (
            <label className="flex h-8 w-full items-center gap-2 rounded-lg border border-line bg-surface px-2.5 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/30 sm:w-[240px]">
              <Search className="h-3.5 w-3.5 shrink-0 text-ink-2" aria-hidden />
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find in transcript" aria-label="Find in transcript" className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-ink-2" />
            </label>
          )}
        </>
      }
    >
      <div className="px-4 py-3">
        {meeting.transcriptNote && <p className="mb-2 text-[12.5px] text-ink-2">{meeting.transcriptNote}</p>}
        {n === 0 ? (
          <p className="py-4 text-[13px] text-ink-2">{live ? "Captions show here as people speak." : "No captions were captured."}</p>
        ) : rows.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-ink-2">No line has “{q.trim()}”.</p>
        ) : (
          <ol className="flex flex-col">
            {rows.map((c, i) => {
              const same = i > 0 && rows[i - 1].speaker === c.speaker;
              return (
                <li key={`${c.at}-${i}`} className={cn("grid grid-cols-[58px_28px_minmax(0,1fr)] gap-x-2.5 sm:grid-cols-[70px_28px_minmax(0,1fr)]", same ? "pt-1" : "pt-3")}>
                  <span className="pt-0.5 font-mono text-[11.5px] text-ink-2 tabular-nums">{clockSeconds(c.at)}</span>
                  {same ? <span /> : <SpeakerAvatar name={c.speaker} isAgent={c.speaker === agentName} />}
                  <div className="min-w-0">
                    {!same && <div className="text-[12.5px] font-semibold text-ink">{c.speaker}</div>}
                    <p className="text-[13.5px] leading-[1.55] text-ink [overflow-wrap:anywhere]">{c.text}</p>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </Panel>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 p-3.5">
      <dt className="text-[12px] text-ink-2">{label}</dt>
      <dd className="mt-0.5 text-[15px] font-semibold text-ink tabular-nums [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** One saved meeting: notes, what the agent did after, requests, the transcript, and who talked. */
export function MeetingDetailPage({ meeting, busy, agentName, onBack, onDelete, onAnswer }: { meeting: MeetingDetail; busy: boolean; agentName: string; onBack: () => void; onDelete: () => void; onAnswer: (action: "approve" | "dismiss", requestId: string) => void }) {
  const live = LIVE.includes(meeting.state);
  const voice = meeting.voiceSeconds;
  const [copied, setCopied] = useState(false);
  const started = Date.parse(meeting.startedAt);
  return (
    <div className="flex flex-col gap-4">
      <button type="button" onClick={onBack} className="inline-flex w-fit items-center gap-1 rounded text-[13px] font-medium text-brand hover:underline focus-visible:ring-2 focus-visible:ring-brand focus-visible:outline-none">
        <ArrowLeft className="h-[14px] w-[14px]" aria-hidden /> All meetings
      </button>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-[280px]">
          <h1 className="text-[24px] font-semibold tracking-[-0.02em] text-ink">Google Meet</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-ink-2">
            <span>
              {dayLabel(started)}, {clockTime(started)}
            </span>
            {meeting.meetingCode && (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono">{meeting.meetingCode}</span>
              </>
            )}
            <span aria-hidden>·</span>
            <ModePill mode={meeting.mode} />
            {(live || meeting.state === "failed") && <StatePill state={meeting.state} />}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {meeting.notes && (
            <Button
              size="sm"
              variant="outline-surface"
              onClick={() => {
                void navigator.clipboard?.writeText(meeting.notes!).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                });
              }}
            >
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? "Copied" : "Copy notes"}
            </Button>
          )}
          {!live && <Button size="sm" variant="outline-surface" disabled={busy} onClick={onDelete}><Trash2 aria-hidden />Delete</Button>}
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_268px] lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          {meeting.error && <p className="rounded-[10px] bg-block-soft px-3 py-2 text-[12.5px] text-block-fg">{meeting.error}</p>}
          {(meeting.gaps ?? []).map((g, i) => (
            <p key={i} className="rounded-[10px] bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg">
              Mode changed from {MODE_LABEL[g.from]} to {MODE_LABEL[g.to]}. Nothing was captured from {clockSeconds(g.startedAt)} to {g.endedAt ? clockSeconds(g.endedAt) : "the rejoin"}.
            </p>
          ))}
          <Panel>
            <div className="px-4 py-4">{meeting.notes ? <Notes text={meeting.notes} agentName={agentName} /> : <><h2 className={SUB_HEAD}>Notes and action items</h2><p className="text-[13px] text-ink-2">{notesPlaceholder(meeting)}</p></>}</div>
          </Panel>
          {(meeting.tasks ?? []).length > 0 && <Tasks tasks={meeting.tasks!} />}
          {(meeting.lookupSessions ?? []).length > 0 && <LookupSessions sessions={meeting.lookupSessions!} />}
          {meeting.followUp && <FollowUp followUp={meeting.followUp} busy={busy} agentName={agentName} onAnswer={onAnswer} />}
          <Transcript meeting={meeting} live={live} agentName={agentName} />
        </div>
        <aside className="flex min-w-0 flex-col gap-4 lg:sticky lg:top-4">
          <Panel>
            <dl className="grid grid-cols-2 [&>*:nth-child(2n)]:border-l [&>*:nth-child(n+3)]:border-t [&>*]:border-line">
              <Fact label="Duration">{live ? "In progress" : meeting.summary.durationSeconds === null ? "—" : formatDuration(meeting.summary.durationSeconds)}</Fact>
              <Fact label="Ended">{meeting.endedAt ? clockTime(Date.parse(meeting.endedAt)) : "—"}</Fact>
              <Fact label="Lines">{meeting.transcript.length}</Fact>
              <Fact label="Voice minutes">
                {voice == null ? "—" : formatDuration(voice)}
                {voice != null && meeting.voiceSessions && meeting.voiceSessions > 1 ? <span className="block text-[11.5px] font-normal text-ink-2">in {meeting.voiceSessions} conversations</span> : null}
              </Fact>
            </dl>
          </Panel>
          <WhoTalked meeting={meeting} agentName={agentName} />
        </aside>
      </div>
    </div>
  );
}
