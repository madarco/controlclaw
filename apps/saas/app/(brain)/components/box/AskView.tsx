"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Brain, Copy, Loader2, Search, User } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { kindOfSlug } from "../../lib/brain-kinds";
import { formatCost, plainWikilinks } from "../../lib/brain-markdown";
import { BrainMarkdown } from "./BrainMarkdown";
import { VIEW_TITLE } from "./ViewHead";
import type { Answer, BrainApi } from "./brain-api";
import { KindAvatar, kindStyle, pageHref } from "./kind-bits";

const MARKDOWN =
  "max-w-[70ch] text-[15px] leading-[1.6] text-ink [&_code]:font-mono [&_code]:text-[12.5px] [&_li]:my-1 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_p]:text-pretty [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5";

/** Questions any brain can take: nothing here assumes what the pages hold. */
const SUGGESTIONS = ["What changed this week?", "Who did we meet lately, and why?", "What is still open or undecided?"];

type Asked = { id: number; question: string; answer?: Answer; error?: string; seconds?: number };

/** The model's own name without its provider: `openai:gpt-5.6-luna` → `gpt-5.6-luna`. */
const modelName = (m: string | null) => (m ? (m.split(":").pop() ?? m) : null);

/**
 * Ask: a question, answered from the brain's pages by GBrain, with the pages it used (title, kind,
 * opening words), how long it took and what it cost. It spends the organization's included AI, so
 * it is refused while the organization is stopped or that AI is used up. Answers stay in this tab.
 */
export function AskView({ api }: { api: BrainApi }) {
  const [state, setState] = useState<{ ready: boolean; reason?: string } | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Asked[]>([]);
  const ids = useRef(0);

  useEffect(() => {
    api
      .askState()
      .then(setState)
      .catch(() => setState({ ready: true }));
    api
      .kinds()
      .then((k) => setTotal(k.total))
      .catch(() => setTotal(null));
  }, [api]);

  const ask = async (text?: string) => {
    const q = (text ?? question).trim();
    if (!q || asking || state?.ready === false) return;
    setAsking(q);
    setQuestion("");
    const started = performance.now();
    const id = ++ids.current;
    try {
      const answer = await api.ask(q);
      setAnswers((a) => [{ id, question: q, answer, seconds: (performance.now() - started) / 1000 }, ...a]);
    } catch (e) {
      setAnswers((a) => [{ id, question: q, error: e instanceof Error ? e.message : "The brain could not answer." }, ...a]);
      // The question stays to try again.
      setQuestion((now) => now || q);
    } finally {
      setAsking(null);
    }
  };

  const refused = state && !state.ready;
  return (
    <div>
      <div className="flex flex-col items-center bg-[radial-gradient(50%_70%_at_50%_0%,var(--brand-soft),transparent)] pt-5 pb-2 text-center">
        <span
          aria-hidden="true"
          className="mb-3.5 grid h-[54px] w-[54px] place-items-center rounded-[16px] bg-[linear-gradient(135deg,var(--brand-2),var(--brand-ink))] text-white shadow-[0_10px_30px_color-mix(in_oklch,var(--brand)_35%,transparent),0_0_0_6px_var(--brand-soft)]"
        >
          <Brain className="h-[26px] w-[26px]" />
        </span>
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">{VIEW_TITLE.ask.title}</h1>
        <p className="mx-auto mt-1 max-w-[52ch] text-[13.5px] text-pretty text-ink-2">
          {total ? `It answers from ${total.toLocaleString("en-US")} ${total === 1 ? "page" : "pages"} your agents saved, and shows which ones it used.` : VIEW_TITLE.ask.sub}
        </p>
        {refused ? (
          <p className="mt-4 w-full rounded-xl border border-ask-border bg-ask-soft px-4 py-3 text-left text-[13.5px] text-ink" data-testid="brain-ask-refused" role="status">
            {state.reason}
          </p>
        ) : null}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask();
          }}
          className="mt-5 flex w-full items-start gap-2.5 rounded-[16px] border border-line bg-surface py-2 pr-2 pl-4 text-ink-2 shadow-[0_8px_30px_rgb(13_17_23/0.08)] focus-within:border-brand focus-within:ring-4 focus-within:ring-brand/15"
        >
          <Search className="mt-3 h-[18px] w-[18px] shrink-0" aria-hidden="true" />
          <label htmlFor="brain-ask-q" className="sr-only">
            Your question
          </label>
          <textarea
            id="brain-ask-q"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              // Enter asks; Shift+Enter is a new line. Cmd/Ctrl+Enter still asks.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask();
              }
            }}
            maxLength={2000}
            rows={1}
            placeholder="What did we agree with Acme last month?"
            className="field-sizing-content max-h-40 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-[16px] text-ink outline-none placeholder:text-ink-2"
            data-testid="brain-ask-question"
          />
          <Button type="submit" disabled={!!asking || !question.trim() || refused === true} className="h-11 shrink-0 px-4" data-testid="brain-ask-submit">
            {asking ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {asking ? "Thinking…" : "Ask"}
          </Button>
        </form>
        <p className="mt-2 text-[12px] text-ink-2">Each answer uses your plan&rsquo;s included AI. Most cost a cent or two.</p>
        {answers.length === 0 && !asking && !refused ? (
          <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
            <span className="text-[12.5px] text-ink-2">Try</span>
            {SUGGESTIONS.map((s) => (
              <button key={s} type="button" onClick={() => void ask(s)} className="rounded-full border border-line bg-bg px-3 py-1 text-[12.5px] text-ink hover:border-brand-border hover:bg-brand-soft">
                {s}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <ol className="mt-7 flex flex-col gap-6" aria-label="Answers" aria-live="polite">
        {asking ? (
          <li>
            <QuestionLine text={asking} />
            <Card className="overflow-hidden">
              <div className="flex items-center gap-2 px-4 pt-3 text-[13px]">
                <BrainMark />
                <b className="font-semibold text-ink">Reading the pages…</b>
              </div>
              <div className="grid gap-2 px-4 pt-3 pb-4" aria-hidden="true">
                <span className="h-3 animate-pulse rounded bg-bg-2" />
                <span className="h-3 animate-pulse rounded bg-bg-2" />
                <span className="h-3 w-3/5 animate-pulse rounded bg-bg-2" />
              </div>
            </Card>
          </li>
        ) : null}
        {answers.map((a) => (
          <li key={a.id} data-testid="brain-ask-answer">
            <QuestionLine text={a.question} />
            {a.error ? (
              <Card className="px-4 py-3.5 text-[13.5px] text-block">
                <p role="alert">{a.error}</p>
              </Card>
            ) : a.answer ? (
              <AnswerCard answer={a.answer} seconds={a.seconds ?? null} />
            ) : null}
          </li>
        ))}
      </ol>
    </div>
  );
}

function BrainMark() {
  return (
    <span aria-hidden="true" className="grid h-6 w-6 place-items-center rounded-[7px] bg-brand text-white">
      <Brain className="h-[15px] w-[15px]" />
    </span>
  );
}

function QuestionLine({ text }: { text: string }) {
  return (
    <p className="mb-2.5 flex items-start gap-2.5 text-[15px] font-semibold break-words text-ink">
      <span aria-hidden="true" className="mt-px grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full bg-brand-soft text-brand-ink">
        <User className="h-3.5 w-3.5" />
      </span>
      <span className="sr-only">You asked: </span>
      <span className="min-w-0">{text}</span>
    </p>
  );
}

function AnswerCard({ answer, seconds }: { answer: Answer; seconds: number | null }) {
  const fallback = answer.status === "extractive_fallback";
  const cost = formatCost(answer.costUsd);
  const costLine = cost ? `this answer cost ${cost} of included AI` : "the cost of this answer is not known";
  // A fallback was not written by the model GBrain names, so the model is left out.
  const meta = [fallback ? null : modelName(answer.model), seconds !== null ? `${seconds.toFixed(1)} s` : null].filter(Boolean);
  // A sentence when it leads, the model's own spelling when that does.
  const line = meta.length ? `${meta.join(" · ")} · ${costLine}` : costLine.charAt(0).toUpperCase() + costLine.slice(1);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(answer.answer);
      toast.success("Answer copied.");
    } catch {
      toast.error("The answer could not be copied.");
    }
  };
  return (
    <Card className="overflow-hidden">
      <div className="flex items-center gap-2 px-4 pt-3 text-[13px]">
        <BrainMark />
        <b className="font-semibold text-ink">Answer</b>
        <span className="flex-1" />
        {answer.sources.length ? (
          <span className="text-[12px] text-ink-2">
            from {answer.sources.length} {answer.sources.length === 1 ? "page" : "pages"}
          </span>
        ) : null}
      </div>
      {fallback ? (
        <p className="mx-4 mt-3 flex items-center gap-2 rounded-[10px] bg-ask-soft px-3 py-2.5 text-[13px] text-ask-fg">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          The model did not answer, so these are the closest passages from the pages.
        </p>
      ) : null}
      <div className={`px-4 pt-1 pb-3 ${MARKDOWN}`}>
        {/* No rehype-raw: the answer is a model's text over pages agents wrote. */}
        <BrainMarkdown>{answer.answer}</BrainMarkdown>
      </div>
      {answer.sources.length ? (
        <div className="px-4 pb-3.5">
          <h3 className="mb-2 text-[11.5px] font-semibold tracking-[0.05em] text-ink-2 uppercase">From these pages</h3>
          <ol className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2">
            {answer.sources.map((s, i) => {
              const kind = s.type ?? kindOfSlug(s.slug);
              const title = s.title || s.slug;
              return (
                <li key={s.slug} className="min-w-0">
                  <a
                    href={pageHref(s.slug)}
                    style={kindStyle(kind)}
                    className="relative flex h-full min-w-0 gap-2.5 rounded-[11px] border border-line bg-surface py-2.5 pr-3 pl-3 after:absolute after:inset-y-2.5 after:left-0 after:w-[3px] after:rounded-r-[3px] after:bg-[var(--c)] hover:border-[var(--c)] hover:bg-[color-mix(in_oklch,var(--c)_6%,var(--surface))]"
                  >
                    <span className="grid h-5 w-5 shrink-0 place-items-center rounded-[6px] bg-bg text-[11px] font-semibold text-ink-2">{i + 1}</span>
                    <span className="min-w-0">
                      <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-semibold text-ink">
                        <KindAvatar kind={kind} title={title} size={20} />
                        <span className="truncate">{title}</span>
                      </span>
                      {s.excerpt ? (
                        <span className="mt-1 line-clamp-2 text-[12px] leading-snug text-ink-2">{plainWikilinks(s.excerpt)}</span>
                      ) : s.title ? (
                        <span className="mt-1 block truncate font-mono text-[11px] text-ink-2">{s.slug}</span>
                      ) : null}
                    </span>
                  </a>
                </li>
              );
            })}
          </ol>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-line bg-bg py-1.5 pr-2 pl-4 text-[12px] text-ink-2">
        <span data-testid="brain-ask-cost" className="min-w-0 flex-1">
          {line}
        </span>
        <Button variant="ghost" size="sm" onClick={() => void copy()}>
          <Copy className="h-3.5 w-3.5" /> Copy
        </Button>
      </div>
    </Card>
  );
}
