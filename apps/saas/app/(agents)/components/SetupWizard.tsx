"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Bot, Calendar, ChevronRight, FolderOpen, Inbox, KeyRound, ListChecks, Loader2, MessageCircle, Phone, Plug, RotateCw, ShieldCheck, Video, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import type { AgentTemplateView } from "@/app/(templates)/lib/template-run.schema";
import { buildSetupSteps, formatSetupSkips, nextSetupStep, SETUP_SKIP_COOKIE_SECONDS, setupSkipCookie, skipStep, type SetupFacts, type SetupSkip, type SetupStep, type SetupStepIcon } from "../lib/setup-wizard";

/**
 * The setup wizard (docs/features/overview.md#setup-wizard): the next thing to set up on an agent
 * and how far along it is, never the whole list. `banner` is the Overview's, for the first agent
 * given that has a step left; `compact` is the agent's Home tab, for that agent.
 *
 * Which agents to offer is the page's call. This only skips (a cookie per agent: a week for a
 * required step, for good for an optional one) and
 * marks done the template to-dos the console cannot check (the template card's own call).
 */

const ICONS: Record<SetupStepIcon, LucideIcon> = {
  model: Bot,
  channel: MessageCircle,
  google: Calendar,
  meetings: Video,
  mailbox: Inbox,
  phone: Phone,
  secret: KeyRound,
  files: FolderOpen,
  rules: ShieldCheck,
  restart: RotateCw,
  apps: Plug,
  step: ListChecks,
};

export function SetupWizard({
  agents,
  skipped: initialSkipped = {},
  variant = "banner",
  canMark = false,
  onMarked,
  demo = false,
  className,
}: {
  /** In the order to offer them; the first with a step left that was not skipped is shown. */
  agents: SetupFacts[];
  /** The steps skipped on each agent, by agent id (read from the cookies by the page). */
  skipped?: Record<string, SetupSkip[]>;
  variant?: "banner" | "compact";
  /** "Mark as done" for the template to-dos the console cannot check: owners and admins. */
  canMark?: boolean;
  /** The agent's template after a to-do was marked, for a page that shows it too. */
  onMarked?: (view: AgentTemplateView) => void;
  /** Demo pages: nothing is saved or sent. */
  demo?: boolean;
  className?: string;
}) {
  const router = useRouter();
  const [skipped, setSkipped] = useState(initialSkipped);
  // Marked here and not yet in `agents`: the next step shows at once. Kept only until `agents`
  // changes, which then says it itself (and can also say it was unmarked since, elsewhere).
  const [marked, setMarked] = useState<{ agents: SetupFacts[]; keys: ReadonlySet<string> }>({ agents, keys: new Set() });
  const markedKeys = marked.agents === agents ? marked.keys : null;
  const [busy, setBusy] = useState(false);

  const shown = useMemo(() => {
    for (const facts of agents) {
      const steps = buildSetupSteps(facts).map((s) => (markedKeys?.has(`${facts.vmId} ${s.id}`) ? { ...s, done: true } : s));
      const next = nextSetupStep(steps, new Set((skipped[facts.vmId] ?? []).map((s) => s.id)));
      if (next) return { facts, steps, ...next };
    }
    return null;
  }, [agents, skipped, markedKeys]);
  if (!shown) return null;
  const { facts, steps, step, number, total } = shown;

  const skip = () => {
    const skips = skipStep(skipped[facts.vmId] ?? [], step);
    setSkipped({ ...skipped, [facts.vmId]: skips });
    if (demo) return;
    document.cookie = `${setupSkipCookie(facts.vmId)}=${formatSetupSkips(skips)}; path=/; max-age=${SETUP_SKIP_COOKIE_SECONDS}; samesite=lax`;
  };
  const markDone = async () => {
    const add = () => setMarked({ agents, keys: new Set(markedKeys ?? []).add(`${facts.vmId} ${step.id}`) });
    if (demo) return add();
    setBusy(true);
    try {
      const view = await orpc.templates.markTodo({ vmId: facts.vmId, todoId: step.id, done: true });
      add();
      // A page that shows the template itself takes the new view; any other reads its data again.
      if (onMarked) onMarked(view);
      else router.refresh();
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn’t mark this step as done. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const banner = variant === "banner";
  const Icon = ICONS[step.icon];
  return (
    <section
      aria-label={`Setting up ${facts.name}`}
      data-testid="setup-wizard"
      data-variant={variant}
      data-step={step.id}
      className={cn(
        "grid min-w-0 items-start rounded-[16px] border border-ask-border bg-gradient-to-br from-ask-soft via-ask-soft/50 to-surface",
        banner ? "grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-3 p-4 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-x-6 sm:p-6" : "grid-cols-[auto_minmax(0,1fr)] gap-x-4 p-4",
        className,
      )}
    >
      <Counter number={number} total={total} steps={steps} current={step.id} size={banner ? "lg" : "sm"} />

      <div className="min-w-0">
        <div className="text-[11.5px] font-semibold tracking-[0.07em] text-ink-2 uppercase [overflow-wrap:anywhere]">{banner ? `Finish setting up ${facts.name}` : "Finish setting up"}</div>
        <div className={cn("flex min-w-0 items-center gap-2.5", banner ? "mt-2.5" : "mt-1.5")}>
          <span className={cn("grid shrink-0 place-items-center rounded-[10px] bg-brand-soft text-brand-soft-fg", banner ? "h-9 w-9" : "h-7 w-7")} aria-hidden>
            <Icon className={banner ? "h-[18px] w-[18px]" : "h-[15px] w-[15px]"} />
          </span>
          <h2 className={cn("min-w-0 font-semibold tracking-[-0.01em] text-ink [overflow-wrap:anywhere]", banner ? "text-[18px] leading-[24px] sm:text-[21px] sm:leading-[28px]" : "text-[15.5px] leading-[21px]")} data-testid="setup-wizard-title">
            {step.title}
          </h2>
          {!step.required ? <span className="shrink-0 rounded-full border border-line-2 bg-surface px-2 py-px text-[11.5px] font-medium whitespace-nowrap text-ink-2">Optional</span> : null}
        </div>
        {step.why ? <p className={cn("text-ink-2 [overflow-wrap:anywhere]", banner ? "mt-2 text-[14px] leading-[20px]" : "mt-1 text-[13px] leading-[18px]")}>{step.why}</p> : null}
        <div className={cn("flex flex-wrap items-center gap-x-1 gap-y-2", banner ? "mt-4" : "mt-3")}>
          <Button asChild variant="brand" size={banner ? "default" : "sm"} className={cn("mr-2 gap-1", banner ? "h-10 rounded-[10px] px-4 text-[14.5px]" : "")}>
            <Link href={step.href} data-testid="setup-wizard-action">
              {step.action}
              <ChevronRight className="h-4 w-4" />
            </Link>
          </Button>
          <button type="button" onClick={skip} className="rounded-md px-2 py-1.5 text-[13.5px] font-medium text-ink-2 hover:bg-bg-2/70 hover:text-ink" data-testid="setup-wizard-skip">
            {step.required ? "Skip for now" : "Skip"}
          </button>
          {step.manual && canMark ? (
            <button
              type="button"
              onClick={() => void markDone()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[13.5px] font-medium text-brand-soft-fg hover:bg-bg-2/70 disabled:opacity-60"
              data-testid="setup-wizard-done"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Mark as done
            </button>
          ) : null}
        </div>
      </div>

      {banner ? (
        <Button asChild variant="outline-surface" size="sm" className="col-span-2 h-9 w-fit max-w-full justify-self-start rounded-[10px] border-transparent bg-ink/[0.06] px-3.5 hover:border-transparent hover:bg-ink/[0.1] sm:col-span-1 sm:max-w-[16rem] sm:justify-self-end">
          <Link href={`/dashboard/agents/${facts.vmId}`} data-testid="setup-wizard-open-agent">
            <span className="min-w-0 truncate">Open {facts.name}</span>
            <ChevronRight className="h-4 w-4" />
          </Link>
        </Button>
      ) : null}
    </section>
  );
}

/** "4/5" in a disc, and a tick per step under it: done, this one, still to do. */
function Counter({ number, total, steps, current, size }: { number: number; total: number; steps: SetupStep[]; current: string; size: "lg" | "sm" }) {
  const lg = size === "lg";
  return (
    <div className={cn("flex shrink-0 flex-col items-center", lg ? "w-[72px] gap-2.5 sm:w-[88px] sm:pt-1" : "w-[52px] gap-2")} role="img" aria-label={`Step ${number} of ${total}`} data-testid="setup-wizard-counter">
      <div className={cn("grid place-items-center rounded-full bg-muted-2", lg ? "h-[72px] w-[72px] p-[7px] sm:h-[88px] sm:w-[88px] sm:p-[9px]" : "h-[52px] w-[52px] p-[5px]")}>
        <div className="grid h-full w-full place-items-center rounded-full bg-brand text-white shadow-[0_4px_12px_-4px_oklch(0.52_0.18_265_/_0.5)]">
          <span className="flex items-baseline font-semibold tracking-[-0.02em] tabular-nums">
            <span className={lg ? "text-[24px] sm:text-[30px]" : "text-[17px]"}>{number}</span>
            <span className={cn("opacity-75", lg ? "text-[14px] sm:text-[16px]" : "text-[11px]")}>/{total}</span>
          </span>
        </div>
      </div>
      <div className="flex w-full gap-[3px]" aria-hidden>
        {steps.map((s) => (
          <span key={s.id} className={cn("h-[3px] min-w-0 flex-1 rounded-full", s.done ? "bg-brand" : s.id === current ? "bg-brand/45" : "bg-line-2")} />
        ))}
      </div>
    </div>
  );
}
