"use client";

import { useCallback, useEffect, useId, useState } from "react";
import Link from "next/link";
import { Activity, ChevronRight, Gavel, Globe, History, Loader2, MessageSquare, MessageSquareText, Search, Send, Settings, Sparkles, Stethoscope, Users, Wrench } from "lucide-react";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { SafeMarkdown } from "@/components/SafeMarkdown";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { findingHref } from "../lib/derive";
import { doctorActive, doctorHandoffQuestion, howMeta, investigationRunning, investigationTurn, questionTurns, sessionRunning, stepIcon, surePercent, type StepIcon } from "../lib/finding-view";
import { QUESTION_MAX, type FindingSession, type SessionItem, type SessionTurn } from "@/app/(mitm)/lib/log-review-session";

/**
 * A finding's investigation session on its page (docs/plans/finding-investigation-chat.md): "How it
 * got there" (the investigation's steps, folded), and "Ask about this finding" (follow-ups, answered by
 * the investigation or handed to Doctor). Everything but a person's question was written by a model
 * from traffic and web pages: text only, and Markdown rendered without HTML.
 */

const VERDICT_WORDS: Record<string, string> = { confirmed: "Confirmed", dismissed: "Dismissed" };

/** The session, polled while a turn runs; `onSettled` when a running turn ends (the page reloads the verdict). */
export function useFindingSession(findingId: string, initial: FindingSession, live: boolean, onSettled?: () => void) {
  const [session, setSession] = useState(initial);
  // A refresh of the page brings a newer session.
  useEffect(() => setSession(initial), [initial]);
  const running = sessionRunning(session);
  const refresh = useCallback(async () => setSession(await orpc.activity.getFindingSession({ id: findingId })), [findingId]);
  useEffect(() => {
    if (!live || !running) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), 3000);
    return () => clearInterval(timer);
  }, [live, running, refresh]);
  const [wasRunning, setWasRunning] = useState(running);
  useEffect(() => {
    if (wasRunning && !running) onSettled?.();
    setWasRunning(running);
  }, [running, wasRunning, onSettled]);
  return { session, refresh };
}

const STEP_ICONS: Record<StepIcon, typeof Globe> = { globe: Globe, setup: Settings, requests: Activity, agents: Users, history: History, tool: Wrench };

/** One tool call: a grey line with an icon; pressing it shows what came back. */
function ToolLine({ item }: { item: Extract<SessionItem, { type: "tool" }> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const Icon = STEP_ICONS[stepIcon(item.name)];
  const arg = item.input === "{}" ? "" : item.input;
  return (
    <div data-testid="session-tool">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={id}
        className="group -ml-1.5 flex w-[calc(100%+6px)] min-w-0 items-center gap-2 rounded-[7px] px-1.5 py-1 text-left text-[12.5px] text-ink-2 hover:bg-bg-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
      >
        <Icon className="h-[13px] w-[13px] shrink-0" />
        <span className="min-w-0 truncate">
          {item.label}
          {arg ? <span className="ml-1.5 font-mono text-[11.5px] text-ink">{arg}</span> : null}
        </span>
        <ChevronRight className={cn("ml-auto h-3 w-3 shrink-0 opacity-0 transition-transform group-hover:opacity-100", open && "rotate-90 opacity-100")} />
      </button>
      {open ? (
        <pre id={id} className="mb-2 ml-6 mt-1 max-h-[260px] overflow-auto whitespace-pre-wrap break-all rounded-[8px] bg-bg-2 px-3 py-2 font-mono text-[11.5px] leading-[1.65] text-ink">
          {item.output ?? "No result."}
        </pre>
      ) : null}
    </div>
  );
}

/** A web search: the query and the number of results; the sources on click. */
function SearchLine({ item }: { item: Extract<SessionItem, { type: "search" }> }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div data-testid="session-search">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={id}
        className="group -ml-1.5 flex w-[calc(100%+6px)] min-w-0 items-center gap-2 rounded-[7px] px-1.5 py-1 text-left text-[12.5px] text-ink-2 hover:bg-bg-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
      >
        <Search className="h-[13px] w-[13px] shrink-0" />
        <span className="min-w-0 truncate">
          Searched the web{item.query ? <span className="text-ink"> “{item.query}”</span> : null} · {item.sources.length} {item.sources.length === 1 ? "result" : "results"}
        </span>
        <ChevronRight className={cn("ml-auto h-3 w-3 shrink-0 opacity-0 transition-transform group-hover:opacity-100", open && "rotate-90 opacity-100")} />
      </button>
      {open ? (
        <ul id={id} className="mb-2 ml-6 mt-0.5 flex flex-col gap-1.5 text-[12.5px]">
          {item.sources.length ? (
            item.sources.map((s, i) => (
              <li key={i} className="min-w-0 break-words">
                <a href={s.url} target="_blank" rel="noopener noreferrer nofollow" className="font-medium text-brand-ink hover:underline">
                  {s.title ?? s.url}
                </a>
                {s.title ? <span className="block truncate text-[11.5px] text-ink-2">{s.url}</span> : null}
              </li>
            ))
          ) : (
            <li className="text-ink-2">No sources came back.</li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

function VerdictLine({ item }: { item: Extract<SessionItem, { type: "verdict" }> }) {
  const sure = surePercent(item.confidence);
  return (
    <div className="flex items-center gap-2 px-0 py-1 text-[12.5px] text-ink-2" data-testid="session-verdict">
      <Gavel className="h-[13px] w-[13px] shrink-0" />
      <span>
        Gave its verdict: <b className="font-semibold text-ink">{VERDICT_WORDS[item.verdict] ?? item.verdict}</b>
        {sure != null ? `, ${sure}% sure` : ""}
      </span>
    </div>
  );
}

function Step({ item }: { item: SessionItem }) {
  if (item.type === "text") return <p className="my-1 whitespace-pre-wrap break-words text-[13px] leading-[1.55] text-ink">{item.text}</p>;
  if (item.type === "tool") return <ToolLine item={item} />;
  if (item.type === "search") return <SearchLine item={item} />;
  return <VerdictLine item={item} />;
}

/** "How it got there": the investigation's steps, folded unless it is still running. */
export function FindingHow({ session }: { session: FindingSession }) {
  const turn = investigationTurn(session);
  const running = investigationRunning(session);
  const [open, setOpen] = useState(running);
  // It opens by itself when a run starts, and stays as the person left it after.
  const [wasRunning, setWasRunning] = useState(running);
  if (running !== wasRunning) {
    setWasRunning(running);
    if (running) setOpen(true);
  }
  const id = useId();
  const items = turn?.items ?? [];
  return (
    <section className="rounded-[14px] border border-line bg-surface" data-testid="finding-session">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={id}
        className="flex w-full items-center gap-2.5 px-4 py-3 text-left text-[13.5px] font-semibold text-ink focus-visible:outline-2 focus-visible:outline-brand sm:px-5"
        data-testid="finding-how-toggle"
      >
        <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-ink-2 transition-transform", open && "rotate-90")} />
        How it got there
        <span className="text-[12.5px] font-normal text-ink-2">{turn ? howMeta(items, running) : running ? "Starting" : ""}</span>
      </button>
      {open ? (
        <div id={id} className="flex flex-col gap-px px-4 pb-3 sm:pl-[42px] sm:pr-5">
          {session.reusedFrom ? (
            <p className="mb-1 text-[12.5px] text-ink-2">
              This finding took the verdict of an earlier one.{" "}
              <Link href={findingHref(session.reusedFrom.id)} className="font-medium text-brand-ink hover:underline" data-testid="session-reused-link">
                Read that investigation
              </Link>
              .
            </p>
          ) : null}
          {items.map((item, i) => (
            <Step key={i} item={item} />
          ))}
          {running ? (
            <p className="flex items-center gap-2 py-1 text-[12.5px] text-ink-2" data-testid="session-running">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {turn ? "Investigating. This takes about a minute." : "Waiting for the investigation to start."}
            </p>
          ) : null}
          {turn?.status === "failed" ? <p className="text-[12.5px] text-block-fg">{turn.error ?? "It failed."}</p> : null}
          {!turn && !running && !session.reusedFrom ? <p className="text-[12.5px] text-ink-2">This investigation ran before its steps were kept, so there are none to show.</p> : null}
        </div>
      ) : null}
    </section>
  );
}

function Meta({ turn }: { turn: SessionTurn }) {
  const text = [turn.model, turn.steps ? `${turn.steps} ${turn.steps === 1 ? "step" : "steps"}` : null, turn.tokens != null ? `${turn.tokens.toLocaleString("en-US")} tokens` : null].filter(Boolean).join(" · ");
  return text ? <p className="mt-1.5 text-[11.5px] text-ink-2">{text}</p> : null;
}

/** One follow-up: the question, and the answer as Markdown with its tool calls folded above it. */
function FollowUp({ turn, onDoctor }: { turn: SessionTurn; onDoctor: (() => void) | null }) {
  const steps = turn.items.filter((i) => i.type === "tool" || i.type === "search");
  const answer = turn.items
    .filter((i): i is Extract<SessionItem, { type: "text" }> => i.type === "text")
    .map((i) => i.text)
    .join("\n\n");
  return (
    <li className="flex flex-col gap-3" data-testid="session-turn-question">
      <div className="ml-auto max-w-[92%] rounded-[12px_12px_4px_12px] bg-bg-2 px-3 py-2 text-[13.5px] leading-[1.5] text-ink sm:max-w-[80%]" data-testid="session-question">
        <div className="mb-0.5 text-[11.5px] text-ink-2" data-testid="session-asker">
          {turn.asker === "agent" ? `The agent asked · approved by ${turn.askedBy}` : turn.askedBy}
        </div>
        <p className="whitespace-pre-wrap break-words">{turn.question}</p>
      </div>
      <div className="flex gap-2.5">
        <span className="mt-0.5 grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full bg-brand-soft text-brand-ink">
          <Sparkles className="h-[13px] w-[13px]" />
        </span>
        <div className="min-w-0 flex-1">
          {steps.length ? (
            <div className="mb-1">
              {steps.map((item, i) => (
                <Step key={i} item={item} />
              ))}
            </div>
          ) : null}
          {answer ? <SafeMarkdown text={answer} data-testid="session-answer" /> : null}
          {turn.status === "running" ? (
            <p className="flex items-center gap-2 pt-1 text-[13px] text-ink-2" data-testid="session-running">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Answering. This takes a minute or two.
            </p>
          ) : null}
          {turn.status === "failed" ? <p className="text-[12.5px] text-block-fg">{turn.error ?? "It failed."}</p> : null}
          {turn.status === "done" && onDoctor ? (
            <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[9px] bg-bg-2 px-3 py-2 text-[12.5px] text-ink" data-testid="session-handoff">
              <Stethoscope className="h-3.5 w-3.5 shrink-0" />
              <span>Doctor can check this on the agent.</span>
              <button type="button" onClick={onDoctor} className="font-medium text-brand-ink hover:underline">
                Ask Doctor to find the process
              </button>
            </div>
          ) : null}
          {turn.status !== "running" ? <Meta turn={turn} /> : null}
        </div>
      </div>
    </li>
  );
}

type Answerer = "quick" | "doctor";

function AnswererOption({ value, title, sub, Icon, iconClass }: { value: Answerer; title: string; sub: string; Icon: typeof Globe; iconClass: string }) {
  return (
    <RadioGroupPrimitive.Item
      value={value}
      className="flex min-w-0 items-start gap-2.5 rounded-[11px] border border-line bg-surface px-3 py-2.5 text-left text-ink hover:bg-bg-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand data-[state=checked]:border-brand-border data-[state=checked]:bg-brand-soft data-[state=checked]:shadow-[0_0_0_1px_var(--color-brand-border)]"
      data-testid={`session-answerer-${value}`}
    >
      <span className={cn("grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[8px]", iconClass)}>
        <Icon className="h-3.5 w-3.5" />
      </span>
      <span className="min-w-0">
        <b className="block text-[13px] font-semibold">{title}</b>
        <small className="mt-0.5 block text-[12px] leading-[1.45] text-ink-2">{sub}</small>
      </span>
    </RadioGroupPrimitive.Item>
  );
}

/**
 * "Ask about this finding": the follow-ups, and a composer that first picks who answers: a quick
 * answer from the investigation (`askFinding`), or Doctor on the agent (the Ask Doctor dialog).
 */
export function FindingAsk({
  findingId,
  agent,
  hosts,
  session,
  live,
  onAsked,
  onDoctor,
  onOpenDoctor,
}: {
  findingId: string;
  agent: { id: string; name: string | null } | null;
  /** The finding's hosts, for the question "Ask Doctor to find the process" fills in. */
  hosts: readonly string[];
  session: FindingSession;
  live: boolean;
  onAsked: () => Promise<void>;
  /** Opens the Ask Doctor dialog with this question. */
  onDoctor: (question: string) => void;
  /** Opens the firewall's chat of the Doctor session running from this finding. */
  onOpenDoctor: () => void;
}) {
  const hasInvestigation = !!investigationTurn(session);
  const canDoctor = !!agent && !session.doctorBlocked;
  const [to, setTo] = useState<Answerer>(hasInvestigation ? "quick" : "doctor");
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const questions = questionTurns(session);
  const handoff = (q: string) => (canDoctor && !doctorActive(session) ? () => onDoctor(q) : null);
  const name = agent?.name ?? "the agent";

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (to === "doctor") {
      onDoctor(question.trim());
      return;
    }
    if (!question.trim() || !live) return;
    setBusy(true);
    setError(null);
    try {
      await orpc.activity.askFinding({ id: findingId, question });
      setQuestion("");
      await onAsked();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The question could not be sent. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const quickBlocked = !hasInvestigation ? "There is no investigation to ask." : session.askBlocked;
  return (
    <section className="rounded-[14px] border border-line bg-surface" data-testid="session-ask-card">
      <h2 className="flex items-center gap-2 border-b border-line px-4 py-3 text-[13.5px] font-semibold text-ink sm:px-5">
        <MessageSquare className="h-[15px] w-[15px] text-ink-2" />
        Ask about this finding
      </h2>
      {questions.length ? (
        <ol className="flex flex-col gap-4 px-4 pb-1 pt-3.5 sm:px-5">
          {questions.map((t) => (
            <FollowUp key={t.id} turn={t} onDoctor={handoff(doctorHandoffQuestion(agent?.name ?? null, hosts))} />
          ))}
        </ol>
      ) : null}
      <form onSubmit={send} className={cn("mx-4 mb-4 sm:mx-5", questions.length ? "mt-3 border-t border-line pt-3.5" : "mt-3.5")} data-testid="session-ask">
        {agent ? (
          <RadioGroupPrimitive.Root value={to} onValueChange={(v) => setTo(v as Answerer)} aria-label="Who answers" className="mb-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <AnswererOption value="quick" title="Quick answer" sub="From what the investigation already read: the traffic, the registries, the web. About a minute." Icon={MessageSquareText} iconClass="bg-brand-soft text-brand-ink" />
            <AnswererOption value="doctor" title={`Doctor on ${name}`} sub="Looks inside the agent with root access: which process, which file, why. Needs your code and uses your AI key." Icon={Stethoscope} iconClass="bg-ink text-surface" />
          </RadioGroupPrimitive.Root>
        ) : null}
        {to === "doctor" && doctorActive(session) ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[9px] bg-allow-soft px-3 py-2.5 text-[13px] text-ink" data-testid="session-doctor-state">
            <span className="h-2 w-2 shrink-0 rounded-full bg-allow" aria-hidden />
            {session.doctor?.state === "proposed" ? "A Doctor session from this finding is waiting for your code." : "Doctor is already working on this finding."}
            <button type="button" className="font-medium text-brand-ink hover:underline" onClick={onOpenDoctor}>
              Open the chat
            </button>
          </div>
        ) : to === "doctor" && session.doctorBlocked ? (
          <p className="text-[12.5px] text-ink-2" data-testid="session-doctor-blocked">
            {session.doctorBlocked}
          </p>
        ) : (
          <>
            <label htmlFor="finding-question" className="sr-only">
              {to === "quick" ? "Your question" : "What should Doctor find out?"}
            </label>
            <Textarea
              id="finding-question"
              value={question}
              maxLength={QUESTION_MAX}
              rows={2}
              disabled={(to === "quick" && !!quickBlocked) || busy}
              placeholder={to === "quick" ? "Which service on the agent could send these requests?" : "What should Doctor find out? (Optional: it starts with this finding and the investigation.)"}
              onChange={(e) => setQuestion(e.target.value)}
              className="text-[13.5px]"
            />
            <div className="mt-2 flex flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
              <span className="text-[12px] text-ink-2">
                {to === "quick"
                  ? (quickBlocked ?? `${session.questionsLeft} ${session.questionsLeft === 1 ? "question" : "questions"} left on this finding.`)
                  : "Doctor can read anything on the agent. It asks before changing anything."}
              </span>
              {to === "quick" ? (
                <Button type="submit" size="sm" disabled={!!quickBlocked || busy || !question.trim()} data-testid="session-ask-submit">
                  {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  Ask
                </Button>
              ) : (
                <Button type="submit" size="sm" variant="outline" disabled={!canDoctor} data-testid="session-doctor-start">
                  <Stethoscope className="h-3.5 w-3.5" />
                  Continue with Doctor
                </Button>
              )}
            </div>
          </>
        )}
        {error ? (
          <p role="alert" className="mt-2 text-[12.5px] text-block-fg">
            {error}
          </p>
        ) : null}
      </form>
    </section>
  );
}
