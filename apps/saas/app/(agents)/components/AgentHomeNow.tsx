"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check, MessageSquare, ShieldAlert, Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { HostIcon } from "@/app/(dashboard)/components/people";
import { VerdictPill } from "@/app/(dashboard)/components/ActivityFeed";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { agoText, askedLine, isStuck, stepLabel, type DoingNowView, type LastActionItem } from "@/app/(health)/lib/agent-now";
import { agentLiveStatus } from "../lib/agent-live";
import { ScreenTile } from "./AgentLiveCard";

/**
 * The agent's Home tab: the screen and Doing now at the top, Last actions under the timeline
 * (docs/plans/agent-stats.md, step 5; docs/plans/console-v3.md, unit 8). One component mounted
 * twice (`part`), so the page orders them as the design does without owning their data.
 *
 * Doing now asks the agent every 5 s while the tab is visible: the request it works on, who asked,
 * and its steps so far. It is read live and kept nowhere. Last actions are the console's own rows,
 * read every 30 s.
 */

const NOW_MS = 5_000;
const ACTIONS_MS = 30_000;

export function AgentHomeNow({
  part,
  vmId,
  name,
  reachable,
  limited = false,
  pairing = false,
}: {
  part: "now" | "actions";
  vmId: string;
  name: string;
  reachable: boolean;
  limited?: boolean;
  /** An agent the organization runs that has not paired yet: nothing to start. */
  pairing?: boolean;
}) {
  // A limited agent the organization runs: no screen, and what it is doing is not read from it.
  if (limited && part === "now") return <AgentNowHero name={name} running={reachable} view={null} limited pairing={pairing} />;
  return part === "now" ? <NowLive vmId={vmId} name={name} reachable={reachable} /> : <ActionsLive vmId={vmId} />;
}

/** "Doing now" on a limited agent the organization runs: there is no route to read it through its firewall. */
export const LIMITED_NOW_LINE = "Not shown for an agent you run. OpenClaw's own Control UI on the machine shows what it is doing.";

/** Calls `read` now and every `ms` while the page is visible; again as soon as it becomes visible. */
function usePoll(read: () => Promise<void>, ms: number, enabled: boolean, deps: unknown[]) {
  useEffect(() => {
    if (!enabled) return;
    let gone = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      clearTimeout(timer);
      if (busy) return;
      busy = true;
      if (document.visibilityState === "visible") await read().catch(() => undefined);
      busy = false;
      if (!gone) timer = setTimeout(tick, ms);
    };
    void tick();
    const onVisible = () => document.visibilityState === "visible" && void tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      gone = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ms, ...deps]);
}

function NowLive({ vmId, name, reachable }: { vmId: string; name: string; reachable: boolean }) {
  const [view, setView] = useState<DoingNowView | null>(null);
  usePoll(
    async () => {
      const v = await orpc.agentStats.now({ vmId }).catch((): DoingNowView => ({ state: "unreachable" }));
      setView(v);
    },
    NOW_MS,
    reachable,
    [vmId],
  );
  const watch = () => void openInNewTab(() => orpc.vm.openAgentBrowser({ id: vmId }), "Couldn’t open the agent’s screen");
  const chat = () => void openInNewTab(() => orpc.vm.openAgent({ id: vmId }), "Couldn’t open the agent’s chat. Try again.");
  return <AgentNowHero name={name} running={reachable} view={reachable ? view : { state: "off" }} onWatch={watch} onChat={chat} vmId={vmId} />;
}

/**
 * The screen tile with Watch, and beside it what the agent is doing (the design's `ah-hero`). The
 * tile is drawn, not captured: nothing frames the agent's browser (console-v3 owner decision 1).
 */
export function AgentNowHero({
  name,
  running,
  view,
  onWatch,
  onChat,
  now: fixedNow,
  vmId,
  thumb,
  limited = false,
  pairing = false,
}: {
  name: string;
  running: boolean;
  /** A limited agent the organization runs: no screen, and nothing read from it. */
  limited?: boolean;
  /** With `limited`: it has not paired yet. */
  pairing?: boolean;
  /** The agent whose screen picture the tile asks for; none on demo pages. */
  vmId?: string;
  /** Demo pages: the picture of the screen to draw. */
  thumb?: string | null;
  /** Null while the first read is on its way. */
  view: DoingNowView | null;
  onWatch?: () => void;
  onChat?: () => void;
  /** Demo pages: the moment to measure "ago" against. */
  now?: Date;
}) {
  const now = useNow(fixedNow);
  const status = agentLiveStatus({ status: running ? "running" : "stopped" });
  return (
    <Card className="mt-[18px] grid grid-cols-1 gap-5 p-[14px] md:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]" data-testid="agent-now">
      <ScreenTile name={name} running={running} status={status} traffic={null} action="watch" onOpen={running && !limited ? onWatch : undefined} vmId={limited ? undefined : vmId} thumb={thumb} noScreen={limited} />
      {limited ? (
        <div className="flex min-w-0 flex-col self-stretch px-1 pt-1" data-testid="doing-now" data-state="limited">
          <div className="mb-1.5 text-[12px] font-semibold text-ink-2">Doing now</div>
          <p className="text-[13px] text-ink-2">
            {pairing ? "Waiting for its pairing code. Run the command from its page on the machine." : running ? LIMITED_NOW_LINE : "Start OpenClaw to give it work."}
          </p>
        </div>
      ) : (
        <DoingNow name={name} running={running} view={view} now={now} onChat={onChat} />
      )}
    </Card>
  );
}

/** Ticks once a second so "3 min ago" moves between reads; a fixed `now` on demo pages. */
function useNow(fixed?: Date): Date {
  const [now, setNow] = useState(() => fixed ?? new Date());
  useEffect(() => {
    if (fixed) return;
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, [fixed]);
  return fixed ?? now;
}

function DoingNow({ name, running, view, now, onChat }: { name: string; running: boolean; view: DoingNowView | null; now: Date; onChat?: () => void }) {
  const stuck = view ? isStuck(view, now) : false;
  const heading = !running
    ? "Stopped"
    : !view
      ? "Doing now"
      : view.state === "working"
        ? stuck
          ? "Stuck"
          : view.waitingApproval
            ? "Waiting for you"
            : "Doing now"
        : view.state === "idle"
          ? "Idle"
          : view.state === "unreachable"
            ? "Not answering"
            : view.state === "old"
              ? "Doing now"
              : "Stopped";
  return (
    <div className="flex min-w-0 flex-col self-stretch px-1 pt-1" data-testid="doing-now" data-state={view?.state ?? "loading"}>
      <div className={cn("mb-1.5 text-[12px] font-semibold", stuck ? "text-block-fg" : "text-ink-2")} data-testid="doing-now-heading">
        {heading}
      </div>
      {!running ? (
        <p className="text-[13px] text-ink-2">Start OpenClaw to give it work.</p>
      ) : !view ? (
        <div className="flex flex-col gap-2" aria-hidden="true">
          <span className="h-5 w-4/5 animate-pulse rounded bg-bg-2" />
          <span className="h-4 w-1/2 animate-pulse rounded bg-bg-2" />
        </div>
      ) : view.state === "working" ? (
        <Working view={view} now={now} stuck={stuck} />
      ) : view.state === "idle" ? (
        <p className="text-[13px] text-ink-2">Nothing to do right now.</p>
      ) : view.state === "old" ? (
        <p className="text-[13px] text-ink-2">Update the agent to see what it is working on here.</p>
      ) : view.state === "unreachable" ? (
        <p className="text-[13px] text-ink-2">The agent isn’t answering. It may be restarting.</p>
      ) : (
        <p className="text-[13px] text-ink-2">Start OpenClaw to give it work.</p>
      )}
      {onChat ? <div className="min-h-4 flex-1" /> : null}
      {onChat ? (
        <Button variant="outline" size="sm" className="mt-auto w-full justify-start text-ink-2" disabled={!running} onClick={onChat} data-testid="doing-now-tell">
          <MessageSquare className="h-3.5 w-3.5" />
          <span className="truncate">Tell {name} something</span>
        </Button>
      ) : null}
    </div>
  );
}

function Working({ view, now, stuck }: { view: Extract<DoingNowView, { state: "working" }>; now: Date; stuck: boolean }) {
  const asked = askedLine(view.sender, view.channel);
  const ago = agoText(now.getTime() - Date.parse(view.startedAt));
  const last = view.steps.length - 1;
  return (
    <>
      <div className="line-clamp-3 text-[17px] leading-[1.3] font-semibold tracking-[-0.01em] text-pretty text-ink" data-testid="doing-now-task">
        {view.request ?? "Working on a request"}
      </div>
      <div className="mt-1 text-[13px] text-ink-2" data-testid="doing-now-asked">
        {asked ? `${asked} · ` : "Started "}
        {ago === "just now" ? ago : `${ago} ago`}
      </div>
      {view.waitingApproval ? (
        <Link
          href="/dashboard/requests"
          className="mt-3 inline-flex w-fit items-center gap-1.5 rounded-full border border-ask-border bg-ask-soft px-2.5 py-1 text-[12px] font-semibold text-ask-fg hover:bg-ask-soft/80"
          data-testid="doing-now-approval"
        >
          <ShieldAlert className="h-3.5 w-3.5" />
          Waiting for your approval · Review
        </Link>
      ) : null}
      {view.steps.length ? (
        <ol className="mt-3.5 flex flex-col gap-2 text-[13px]" data-testid="doing-now-steps">
          {view.steps.map((s, i) => {
            const going = s.status === "started";
            const state = going && i === last ? (stuck ? "stuck" : "now") : going ? "now" : "done";
            return (
              <li key={i} className={cn("flex min-w-0 items-center gap-[9px]", state === "done" ? "text-ink-2" : state === "stuck" ? "font-semibold text-block-fg" : "font-semibold text-ink")} data-state={state}>
                <span
                  className={cn(
                    "grid h-5 w-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold",
                    state === "done" ? "bg-allow-soft text-allow-fg" : state === "stuck" ? "bg-block text-white" : "bg-brand text-white",
                  )}
                >
                  {state === "done" ? <Check className="h-[11px] w-[11px]" /> : i + 1}
                </span>
                <span className="truncate">{stepLabel(s)}</span>
              </li>
            );
          })}
        </ol>
      ) : null}
    </>
  );
}

function ActionsLive({ vmId }: { vmId: string }) {
  const [items, setItems] = useState<LastActionItem[] | null>(null);
  usePoll(
    async () => {
      const v = await orpc.agentStats.lastActions({ vmId });
      setItems(v);
    },
    ACTIONS_MS,
    true,
    [vmId],
  );
  return <LastActions items={items} />;
}

/** Last actions (the design's `ah-acts`): what it did, newest first, with open approvals on top. */
export function LastActions({ items }: { items: LastActionItem[] | null }) {
  return (
    <Sec
      title="Last actions"
      sub="What the agent did. Every action passed through your firewall."
      right={
        <Link href="/dashboard/activity" className="text-[13px] font-medium text-ink-2 hover:text-ink hover:underline">
          All activity →
        </Link>
      }
      data-testid="last-actions"
    >
      <Card className="flex flex-col">
        {items === null ? (
          <div className="flex flex-col gap-3 p-4" aria-hidden="true">
            <span className="h-4 w-3/4 animate-pulse rounded bg-bg-2" />
            <span className="h-4 w-1/2 animate-pulse rounded bg-bg-2" />
          </div>
        ) : items.length === 0 ? (
          <p className="px-4 py-5 text-center text-[13px] text-ink-2" data-testid="last-actions-empty">
            No actions yet. They appear here as the agent works.
          </p>
        ) : (
          items.map((a, i) => (
            <div
              key={`${a.kind}-${a.at}-${i}`}
              className={cn(
                "grid grid-cols-[38px_24px_minmax(0,1fr)_auto] items-center gap-2.5 px-3.5 py-2.5 text-[13px] [&:not(:first-child)]:border-t [&:not(:first-child)]:border-line",
                a.kind === "approval" && "bg-ask-soft/50",
              )}
              data-testid="last-action"
              data-kind={a.kind}
            >
              <span className="font-mono text-[11px] text-ink-2 tabular-nums">{clock(a.at)}</span>
              {a.kind === "request" && a.host ? (
                <HostIcon host={a.host} size={24} />
              ) : (
                <span className={cn("grid h-6 w-6 place-items-center rounded-full", a.kind === "approval" ? "bg-ask-soft text-ask-fg" : "bg-bg-2 text-ink-2")}>
                  {a.kind === "approval" ? <ShieldAlert className="h-3 w-3" /> : <Wrench className="h-3 w-3" />}
                </span>
              )}
              <span className="min-w-0 truncate text-ink" title={actionText(a)}>
                {actionText(a)}
              </span>
              {a.kind === "approval" ? (
                <Button asChild variant="outline" size="sm" className="h-7 px-2.5 text-[12.5px]">
                  <Link href="/dashboard/requests">Review</Link>
                </Button>
              ) : (
                <VerdictPill verdict={a.verdict} />
              )}
            </div>
          ))
        )}
      </Card>
    </Sec>
  );
}

/** "GET · api.skyscanner.net", "Used the browser", or a permission request's title. */
export function actionText(a: LastActionItem): string {
  if (a.kind === "request") return a.host ? `${a.what} · ${a.host}` : a.what;
  if (a.kind === "tool") return stepLabel({ name: a.what, status: "succeeded" });
  return a.what;
}

/** "14:05" in the reader's own time. */
function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}
