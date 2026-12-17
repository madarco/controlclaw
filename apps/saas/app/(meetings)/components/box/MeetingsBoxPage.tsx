"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, Info, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BoxPageBody, BoxPageHead } from "@/app/(agents)/components/box-kit/box-kit";
import type { MeetingDetail, MeetingsBoxState, MeetingSigninState, MeetingsListResponse, MeetingOrders } from "@controlclaw/meetings/archive";
import type { MeetingMode, MeetingsSchedule } from "@controlclaw/meetings";
import { agentSpeaker, weekStats } from "../../lib/meetings-view";
import { DELETE_NOTE, DeleteDialog, JoinDialog, POLL_MS, SwitchModeDialog, useNow } from "./meeting-bits";
import { ComingUp, LiveCard, OrdersCard, SavedMeetings, SigninCard, WeekCard } from "./MeetingsSections";
import { MeetingDetailPage } from "./MeetingDetail";

/** Where the page reads and writes: the box's own routes (rust/bins/vm-agent/src/meetings/mod.rs). */
export interface MeetingsSource {
  state: () => Promise<MeetingsBoxState>;
  list: (page: number) => Promise<MeetingsListResponse>;
  item: (id: string) => Promise<MeetingDetail>;
  command: (action: "join" | "leave" | "set-mode" | "delete", body: Record<string, unknown>) => Promise<unknown>;
  /** The meetings the agent will join by itself, and Cancel or Restore for one of them. */
  schedule: () => Promise<MeetingsSchedule>;
  scheduleCommand: (action: "cancel" | "restore", id: string) => Promise<unknown>;
  /** The standing orders for meetings (the section of ControlClaw's instructions), read-only: the console changes them. */
  orders: () => Promise<MeetingOrders>;
  /** Approve or dismiss something a person asked the agent in a meeting. */
  answer: (action: "approve" | "dismiss", meetingId: string, requestId: string) => Promise<unknown>;
  /** Google sign-in for meetings: open the sign-in window, check it (Done), or sign out. */
  signin: (step: "start" | "finish" | "clear") => Promise<{ signin: MeetingSigninState | null; error?: string }>;
}

function routeId(basePath: string): string | null {
  const rest = location.pathname.startsWith(`${basePath}/`) ? location.pathname.slice(basePath.length + 1) : "";
  return /^[0-9a-f-]{36}$/.test(rest) ? rest : null;
}

function Problem({ children }: { children: React.ReactNode }) {
  return <p className="rounded-[10px] bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg">{children}</p>;
}

/**
 * The agent's Meetings page: the meeting it is in now, this week's numbers, what is coming up, Join
 * (a dialog), and the saved meetings by day, each opening on its own page (`/__cc/meetings/<id>`).
 * Everything stays on the agent; the console only sends the browser here.
 */
export function MeetingsBoxPage({ source, initialId, basePath = "/__cc/meetings", screenHref = "/__cc/browser", consoleUrl = null }: { source: MeetingsSource; initialId: string | null; basePath?: string; screenHref?: string; /** This agent's Meetings tab in the console, where the instructions are changed. */ consoleUrl?: string | null }) {
  const [state, setState] = useState<MeetingsBoxState | null>(null);
  const [list, setList] = useState<MeetingsListResponse | null>(null);
  // The newest page, kept for this week's numbers while an older page is open.
  const [newest, setNewest] = useState<MeetingsListResponse | null>(null);
  const [schedule, setSchedule] = useState<MeetingsSchedule | null>(null);
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(initialId);
  const [meeting, setMeeting] = useState<MeetingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [joining, setJoining] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const ordersRef = useRef<HTMLElement>(null);
  const [deleting, setDeleting] = useState<"all" | "one" | null>(null);
  const [signinError, setSigninError] = useState<string | null>(null);
  const now = useNow();

  // What is on screen now. A poll that started for another meeting or page is dropped when it
  // lands, so it cannot show (or let Delete act on) the wrong meeting.
  const view = useRef({ openId, page });
  useEffect(() => {
    view.current = { openId, page };
  }, [openId, page]);
  const current = useCallback(() => view.current.openId === openId && view.current.page === page, [openId, page]);

  const refresh = useCallback(async () => {
    try {
      const s = await source.state();
      if (!current()) return;
      setState(s);
      if (openId) {
        const m = await source.item(openId);
        if (current()) setMeeting(m);
      } else {
        const [l, upcoming] = await Promise.all([source.list(page), source.schedule()]);
        if (current()) {
          setList(l);
          if (l.page === 1) setNewest(l);
          setSchedule(upcoming);
        }
      }
      setError(null);
    } catch (e) {
      if (current()) setError((e as Error).message);
    }
  }, [source, openId, page, current]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => {
      if (!busy && document.visibilityState === "visible") void refresh();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [refresh, busy]);

  useEffect(() => {
    const onPop = () => {
      setOpenId(routeId(basePath));
      setMeeting(null);
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, [basePath]);

  const go = (id: string | null) => {
    history.pushState(null, "", id ? `${basePath}/${id}` : basePath);
    setMeeting(null);
    setOpenId(id);
    scrollTo({ top: 0 });
  };

  const command = async (action: "join" | "leave" | "set-mode" | "delete", body: Record<string, unknown>) => {
    if (busy || !state) return false;
    setBusy(true);
    setError(null);
    try {
      await source.command(action, { ...body, operationId: crypto.randomUUID(), revision: state.commandRevision });
      return true;
    } catch (e) {
      if (action === "join") setJoinError((e as Error).message);
      else setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  /** Run one change, show its error on the page, then read everything again. */
  const act = async (run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const signinStep = async (step: "start" | "finish" | "clear") => {
    if (busy) return;
    setBusy(true);
    setSigninError(null);
    try {
      const answer = await source.signin(step);
      setSigninError(answer.error ?? null);
    } catch (e) {
      setSigninError((e as Error).message);
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const agentName = agentSpeaker(state);

  if (openId)
    return (
      <BoxPageBody>
        {error && <p role="alert" className="mb-3 text-[12.5px] text-block-fg">{error}</p>}
        {meeting && meeting.id === openId ? (
          <MeetingDetailPage
            meeting={meeting}
            busy={busy}
            agentName={agentName}
            onBack={() => go(null)}
            onDelete={() => setDeleting("one")}
            onAnswer={(action, requestId) => void act(() => source.answer(action, meeting.id, requestId))}
          />
        ) : (
          <p className="py-10 text-center text-[13px] text-ink-2">{error ? "" : "Loading…"}</p>
        )}
        <DeleteDialog
          target={deleting}
          busy={busy}
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            if (await command("delete", { id: openId })) go(null);
            setDeleting(null);
          }}
        />
      </BoxPageBody>
    );

  const wake = state?.wake;
  const unheard = wake && wake.enabled && wake.local ? wake.unheard : [];
  const stats = newest ? weekStats(newest.meetings, newest.total, newest.pageSize, now) : null;
  const active = state?.active ?? null;

  return (
    <BoxPageBody>
      <BoxPageHead
        title="Meetings"
        sub={
          <>
            The agent joins Google Meet {state?.signin?.status === "ready" ? <>as <span className="break-all">{state.signin.account}</span></> : "as a guest"}. Transcripts and notes stay on this agent.
          </>
        }
      >
        {state?.followUp && (
          <Button
            variant="outline-surface"
            aria-expanded={ordersOpen}
            onClick={() => {
              setOrdersOpen(true);
              requestAnimationFrame(() => ordersRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
            }}
          >
            <FileText aria-hidden />
            Instructions
          </Button>
        )}
        <Button
          variant="brand"
          disabled={!state || !state.enabled || !!active || busy || state.signin?.status === "pending"}
          onClick={() => {
            setJoinError(null);
            setJoining(true);
          }}
        >
          <Plus aria-hidden />
          Join a meeting
        </Button>
      </BoxPageHead>

      <div className="flex flex-col gap-4">
        {error && <p role="alert" className="text-[12.5px] text-block-fg">{error}</p>}
        {!state && <p role="status" className="text-[13px] text-ink-2">Checking meeting setup…</p>}
        {state && !state.enabled && (
          <p role="status" className="rounded-[10px] bg-bg-2 px-3 py-2 text-[13px] text-ink-2">
            Meetings are off. To turn them on, open this agent’s Meetings tab in your console.
          </p>
        )}
        {unheard.length > 0 && <Problem>{unheard.join(", ")} can’t be heard on this agent. Write it as separate words or as it sounds (for example “Claudia”), in this agent’s Meetings settings.</Problem>}
        {state?.setup && !state.setup.ok && <Problem>Setup: {state.setup.checks.map((c) => `${c.id} ${c.ok ? "passed" : "needs attention"}`).join(" · ")}</Problem>}

        {state && active && (
          <LiveCard
            key={active.id}
            meeting={active}
            state={state}
            busy={busy}
            now={now}
            agentName={agentName}
            onOpen={() => go(active.id)}
            onLeave={() => void command("leave", {})}
            onSwitch={() => setSwitching(true)}
          />
        )}

        <div className={schedule?.enabled ? "grid items-start gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]" : "grid gap-4"}>
          <WeekCard stats={stats} />
          {schedule?.enabled && <ComingUp schedule={schedule} busy={busy} onChange={(action, id) => void act(() => source.scheduleCommand(action, id))} onOpen={go} />}
        </div>

        {state?.followUp && <OrdersCard ref={ordersRef} source={source} enabled={state.followUp.enabled} consoleUrl={consoleUrl} open={ordersOpen} onOpenChange={setOrdersOpen} />}
        {state?.enabled && state.signin && <SigninCard signin={state.signin} busy={busy} locked={!!active} error={signinError} screenHref={screenHref} onStep={(step) => void signinStep(step)} />}

        <SavedMeetings
          list={list}
          total={state ? state.total : null}
          deletionPending={!!state?.deletionPending}
          busy={busy}
          basePath={basePath}
          now={now}
          onOpen={go}
          onPage={setPage}
          onDeleteAll={() => setDeleting("all")}
        />
        <details className="max-w-[80ch] text-[12.5px] leading-relaxed text-ink-2">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 [&::-webkit-details-marker]:hidden">
            <Info className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              Kept until you delete them. Backups still hold copies for about four weeks. <span className="font-medium text-brand underline-offset-2 hover:underline">What is kept, and where</span>
            </span>
          </summary>
          <p className="mt-2 pl-5">
            This agent’s model writes the notes, and that model can be AI Gateway with included credit. Google Meet and your model provider receive what they process. Deleting removes the transcript and notes from this
            agent. {DELETE_NOTE}
          </p>
        </details>
      </div>

      {state && (
        <JoinDialog
          open={joining}
          state={state}
          busy={busy}
          error={joinError}
          onClose={() => setJoining(false)}
          onJoin={async (url, mode) => {
            if (await command("join", { url, mode })) setJoining(false);
          }}
        />
      )}
      {state && active && (
        <SwitchModeDialog
          open={switching}
          state={state}
          current={(active.mode ?? "transcript") as MeetingMode}
          busy={busy}
          onClose={() => setSwitching(false)}
          onSwitch={async (mode) => {
            if (await command("set-mode", { mode })) setSwitching(false);
          }}
        />
      )}
      <DeleteDialog
        target={deleting}
        busy={busy}
        onCancel={() => setDeleting(null)}
        onConfirm={async () => {
          await command("delete", { id: "all" });
          setDeleting(null);
          setPage(1);
        }}
      />
    </BoxPageBody>
  );
}
