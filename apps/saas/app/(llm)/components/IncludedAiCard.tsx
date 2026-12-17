"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, Sparkles, XCircle } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { formatTokens, INCLUDED_AI_WARN_PERCENT } from "../lib/included-ai";
import type { IncludedAiView } from "../lib/included-ai.schema";
import { resetDayLabel } from "@/app/(dashboard)/lib/format";

/**
 * The AI tokens that come with the plan: how much of this month's allowance is left, which models
 * they cover and what each one costs against it. Polls while the key is on its way to the firewall.
 *
 * `platformPaused` is the one state here that is not about this organisation at all: ControlClaw's
 * own gateway account has run out of credit and nobody's included tokens answer until it is back.
 * It says so plainly and says nothing about our billing (docs/ops/ai-gateway-credit.md).
 */

const POLL_MS = 4_000;

export interface IncludedAiCardProps {
  initial: IncludedAiView;
  live?: boolean;
}

export function IncludedAiCard({ initial, live = true }: IncludedAiCardProps) {
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setView(await orpc.llm.getIncluded());
    } catch (e) {
      console.error("llm.getIncluded failed", e);
    }
  }, []);

  useEffect(() => {
    if (!live || view.state !== "starting") return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [live, view.state, refresh]);

  if (!view.available && view.state === "off") return null;
  const noPlan = view.state === "disabled";
  // Our own gateway account, not this organisation's allowance: the bar and the reset date are
  // still right, so they stay, and the banner says the calls are the thing that stopped.
  //
  // Not on `exhausted`. That organisation's agents had already stopped, for its own reason and
  // with its own way out; stacking "nothing has been taken off your allowance" on top of "you
  // cannot answer until the 1st" would be two stories about the same silence.
  const paused = view.platformPaused && (view.state === "active" || view.state === "starting");

  // The plan's tokens and the top-ups are one pot (docs/features/ai-usage.md#top-ups).
  const total = view.includedTokens + view.topupTokens;
  const percent = total > 0 ? Math.min(100, Math.round((view.usedTokens / total) * 100)) : 0;
  const left = Math.max(0, total - view.usedTokens);
  const resets = view.resetsAt ? resetDayLabel(view.resetsAt) : null;

  const enable = async () => {
    setBusy(true);
    setError(null);
    try {
      await orpc.llm.enableIncluded();
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t turn on the included AI tokens. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 shadow-sm" data-testid="included-ai-card" data-tour="included-ai">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand-ink">
          <Sparkles className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-ink">Included AI tokens</div>
          <div className="mt-0.5 text-xs text-ink-2">
            {noPlan
              ? "AI usage that comes with a plan: nothing to set up, no key to paste."
              : `Your plan comes with ${formatTokens(view.includedTokens)} tokens a month. Agents can use them straight away: no key to paste, nothing extra to pay.`}
          </div>
        </div>
        {view.state === "active" || view.state === "exhausted" ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium",
              paused ? "bg-ask/10 text-ask" : view.state === "exhausted" ? "bg-block/10 text-block" : "bg-allow/10 text-allow",
            )}
            data-testid="included-ai-state"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-current" />
            {paused ? "paused" : view.state === "exhausted" ? "used up" : "on"}
          </span>
        ) : null}
      </div>

      {paused ? (
        <div className="rounded-lg border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="included-ai-paused">
          ControlClaw has paused included AI and is restoring it. Until then, agents that use it can’t answer. Your allowance isn’t affected, and your own
          provider keys still work.
        </div>
      ) : null}

      {view.state === "active" || view.state === "exhausted" ? (
        <div data-testid="included-ai-usage">
          <div className="h-2 w-full overflow-hidden rounded-full bg-bg-2">
            <div className={cn("h-full rounded-full", percent >= 100 ? "bg-block" : percent >= INCLUDED_AI_WARN_PERCENT ? "bg-ask" : "bg-brand")} style={{ width: `${Math.max(2, percent)}%` }} />
          </div>
          <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-2 text-xs text-ink-2">
            <span>
              <span className="font-medium text-ink">{formatTokens(view.usedTokens)}</span> of {formatTokens(total)} used
              {view.topupTokens > 0 ? ` (${formatTokens(view.topupTokens)} from top-ups)` : ""}
              {view.state === "exhausted" ? "" : ` · ${formatTokens(left)} left`}
            </span>
            <span>{resets ? `resets ${resets}` : "given once, to start"}</span>
          </div>
          <Link href="/dashboard/ai-usage" className="mt-1.5 inline-block text-xs font-medium text-brand hover:underline" data-testid="included-ai-usage-link">
            Usage, forecast and top-ups
          </Link>
          {view.state === "exhausted" ? (
            <div className="mt-2 rounded-lg border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg">
              {resets ? `Agents on the included tokens can’t answer until ${resets}. To keep them going, ` : "The included AI tokens are used up. To keep your agents going, "}
              <Link href="/dashboard/ai-usage" className="font-medium underline">
                top up AI credit
              </Link>{" "}
              or add your own provider key below and switch them to it.
            </div>
          ) : null}
        </div>
      ) : null}

      {(view.state === "active" || view.state === "exhausted") && view.agents === 0 ? (
        <div className="rounded-lg border border-ask-border bg-ask-soft px-3 py-2 text-[13px] text-ask-fg" data-testid="included-ai-unused">
          No agent uses these yet. To use them, open an agent from{" "}
          <Link href="/dashboard/agents" className="font-medium underline">
            Agents
          </Link>{" "}
          and pick them as its main model or fallback.
        </div>
      ) : null}

      {view.state === "starting" ? (
        <div className="flex items-center gap-2 text-[13px] text-ink-2" data-testid="included-ai-starting">
          <Loader2 className="h-4 w-4 animate-spin" /> Sending the key to your firewall…
        </div>
      ) : null}

      {noPlan ? <div className="text-[13px] text-ink-2">Your plan doesn’t include AI tokens.</div> : null}

      {(view.state === "failed" || error) && (
        <div className="flex items-start gap-2 rounded-lg border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="included-ai-error">
          <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error ?? view.lastError ?? "Couldn’t turn on the included AI tokens. Try again."}</span>
        </div>
      )}

      {noPlan ? null : (
        <>
          <div className="flex flex-wrap gap-1.5" data-testid="included-ai-models">
            {view.models.map((m) => (
              <span
                key={m.id}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-bg-2 px-2 py-0.5 text-[11.5px] text-ink-2"
                title={m.weight ? `1 token in costs ${m.weight.input}, 1 token out costs ${m.weight.output} of your allowance` : undefined}
              >
                {m.name}
                {m.weight ? <span className="font-mono text-ink-2">×{m.weight.output}</span> : null}
              </span>
            ))}
          </div>
          <div className="text-[11.5px] text-ink-2">Costlier models use your allowance faster. The number is how many allowance tokens one output token counts as.</div>
        </>
      )}

      {view.canEnable && !noPlan ? (
        <Button size="sm" className="mt-auto self-start" disabled={busy} onClick={() => void enable()} data-testid="included-ai-enable">
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
          Turn on included tokens
        </Button>
      ) : null}
    </div>
  );
}
