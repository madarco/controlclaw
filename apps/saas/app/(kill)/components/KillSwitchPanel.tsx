"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Loader2, OctagonX, Play, ShieldAlert } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Dot, StatusLine } from "@/app/(dashboard)/components/console-ui";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useFirewallChange, IDLE, type Busy } from "@/app/(channels)/components/useFirewallChange";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { STOP_CONFIRM_WORD, killHeadline, type AgentKillView, type KillChangeView, type KillSwitchView } from "../lib/kill-switch.schema";

/**
 * The kill switch: one control that stops every agent, and one per agent
 * (`apps/saas/docs/features/kill-switch.md`).
 *
 * Self-contained like the other firewall panels — it takes the server-rendered view and whether it
 * may poll, and owns its own RPC calls. `live={false}` is what the demo page passes.
 *
 * The asymmetry between the two buttons is the feature, not an oversight. Stopping is one dialog
 * and a typed word, always available, and never waits on a channel. Lifting goes through the same
 * six-digit code as every other firewall change, because the situation it is being lifted in is
 * "something may be compromised".
 */

const STATE_TONE = {
  off: "neutral",
  engaging: "warn",
  on: "err",
  releasing: "warn",
  failed: "err",
} as const;

export function agentStateLabel(a: AgentKillView): string {
  switch (a.state) {
    case "engaging":
      return "Stopping…";
    case "releasing":
      return "Starting again…";
    case "failed":
      return "Couldn’t be stopped";
    case "on":
      return a.source === "org" ? "Stopped by the emergency stop" : "Stopped by kill switch";
    default:
      return a.pairing ? "Waiting for its pairing code" : "Running normally";
  }
}

/** What the console promises, in the words of whichever mechanism actually holds the agent. */
function enforcementLine(a: AgentKillView): string | null {
  if (a.state !== "on") return null;
  if (a.enforcement === "cloud_firewall") {
    return "Held at its provider because your firewall couldn’t be reached. No internet, and it can still unlock its own disk.";
  }
  if (a.enforcement === "firewall") {
    return a.openclawStopped
      ? "Cut off at your firewall, and OpenClaw is stopped."
      : "Cut off at your firewall. OpenClaw would not stop: it can reach nothing, but the process is still running. Your firewall keeps trying.";
  }
  return null;
}

function Busyline({ state }: { state: Busy }) {
  if (state.error) {
    return (
      <div className="rounded-xl border border-block-border bg-block-soft px-3 py-2 text-[13px] text-block-fg" data-testid="kill-error">
        {state.error}
      </div>
    );
  }
  if (state.note) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-ink-2" data-testid="kill-note">
        {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
        {state.note}
      </div>
    );
  }
  return null;
}

/**
 * The confirm step for turning it ON. A typed word rather than a code, on purpose: this direction
 * only ever restricts, and gating it on a channel would mean an owner whose channel is the
 * compromised thing could not use it.
 */
function StopDialog({
  open,
  agentName,
  count,
  state,
  onConfirm,
  onClose,
}: {
  open: boolean;
  /** Null for the whole organisation. */
  agentName: string | null;
  count: number;
  state: Busy;
  onConfirm: () => void;
  onClose: () => void;
}) {
  // The caller remounts this on every open (see the `key` below), so the field starts empty
  // without an effect that writes state back into React on every close.
  const [typed, setTyped] = useState("");
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !state.busy && onClose()}>
      <DialogContent className="sm:max-w-[520px]" data-testid="kill-dialog-stop">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <OctagonX className="h-[18px] w-[18px] text-block" />
            {agentName ? `Stop ${agentName}` : "Stop everything"}
          </DialogTitle>
          <DialogDescription>
            {agentName ? "This agent" : count === 1 ? "Your agent" : `All ${count} of your agents`} will be cut off at your firewall: no
            model calls, no web, and nothing on any connected channel. OpenClaw stops, and any request waiting for your approval is
            denied. The machine stays up, so nothing is lost and you can still look at what happened.
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-[10px] border border-ask-border bg-ask-soft px-3.5 py-2.5 text-[12.5px] text-ask-fg">
          To start again, you need a six-digit code sent over one of your connected channels. ControlClaw starts one agent for ten
          minutes to send it, and that agent can reach only that channel.
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="kill-confirm">
            Type <span className="font-mono font-semibold text-ink">{STOP_CONFIRM_WORD}</span> to confirm
          </Label>
          <Input
            id="kill-confirm"
            value={typed}
            autoComplete="off"
            onChange={(e) => setTyped(e.target.value.toUpperCase())}
            data-testid="kill-confirm-input"
          />
        </div>
        <Busyline state={state} />
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={state.busy}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={onConfirm}
            disabled={typed !== STOP_CONFIRM_WORD || state.busy}
            data-testid="kill-confirm-stop"
          >
            {state.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {agentName ? `Stop ${agentName}` : "Stop everything"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface KillSwitchPanelProps {
  view: KillSwitchView;
  /** False on the demo page: no RPC calls, no polling. */
  live?: boolean;
  /** Renders only the agent rows, for the agents page. */
  compact?: boolean;
  onChanged?: () => void;
}

export function KillSwitchPanel({ view: initial, live = true, compact = false, onChanged }: KillSwitchPanelProps) {
  // The server-rendered view is the seed; `refresh()` replaces it after every change. Adjusted
  // during render rather than in an effect, which is React's own pattern for a prop that resets
  // state: an effect here would paint the stale view for a frame on every navigation.
  const [view, setView] = useState(initial);
  const [seed, setSeed] = useState(initial);
  if (seed !== initial) {
    setSeed(initial);
    setView(initial);
  }
  const [state, setState] = useState<Busy>(IDLE);
  /** Which Stop dialog is open: `null` none, `""` the org-wide one, otherwise a vm id. */
  const [stopping, setStopping] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      setView(await orpc.killSwitch.get());
      onChanged?.();
    } catch {
      // A refresh that fails leaves the last view up; the next poll or reload corrects it.
    }
  }, [live, onChanged]);

  const change = useFirewallChange<KillChangeView>({
    live,
    initial: view.pending,
    rpc: {
      getChange: (input) => orpc.killSwitch.getChange(input),
      confirm: (input) => orpc.killSwitch.confirm(input),
      cancel: (input) => orpc.killSwitch.cancel(input),
    },
    blank: (changeId) => ({
      id: changeId,
      scope: "org",
      vmId: null,
      kind: "release",
      summary: "Lift the emergency stop",
      status: "queued",
      tofu: false,
      sentVia: null,
      attemptsLeft: null,
      expiresAt: null,
      error: null,
      createdAt: new Date().toISOString(),
      stuck: false,
    }),
    onSettled: refresh,
  });

  const engage = async (vmId: string | null) => {
    setState({ busy: true, error: null, note: vmId ? "Stopping the agent…" : "Stopping everything…" });
    try {
      await orpc.killSwitch.engage({ ...(vmId ? { vmId } : {}), confirm: STOP_CONFIRM_WORD });
      setStopping(null);
      setState(IDLE);
      await refresh();
    } catch (error) {
      setState({ busy: false, error: (error as Error).message, note: null });
    }
  };

  const release = async (vmId: string | null) => {
    setState({ busy: true, error: null, note: "Asking your firewall…" });
    try {
      const { changeId } = await orpc.killSwitch.release(vmId ? { vmId } : {});
      setState(IDLE);
      change.follow(changeId);
      await refresh();
    } catch (error) {
      setState({ busy: false, error: (error as Error).message, note: null });
    }
  };

  const headline = killHeadline(view);
  const stoppingAgent = stopping ? (view.agents.find((a) => a.vmId === stopping) ?? null) : null;

  return (
    <div className="flex flex-col gap-3" data-testid="kill-switch-panel">
      {!compact ? (
        <StatusLine tone={headline ? (headline.failed ? "warn" : "err") : "ok"} data-testid="kill-status">
          {headline ? (
            <>
              <b>{headline.text}</b>
              {view.engagedBy ? `, ${view.engagedBy}` : ""}
              {view.engagedAt ? (
                <>
                  {" "}
                  <RelativeTime date={view.engagedAt} />
                </>
              ) : null}
            </>
          ) : (
            <>Every agent is running normally.</>
          )}
        </StatusLine>
      ) : null}

      {!compact && view.canManage ? (
        <div className="flex flex-wrap gap-2">
          {view.engaged || view.stoppedCount > 0 || view.failedCount > 0 ? (
            <Button
              variant="outline"
              onClick={() => release(null)}
              disabled={!!view.blocked.release || state.busy}
              data-testid="kill-release-all"
            >
              <Play className="h-[15px] w-[15px]" />
              Start everything again
            </Button>
          ) : null}
          <Button
            variant="destructive"
            onClick={() => setStopping("")}
            disabled={!!view.blocked.engage || state.busy}
            data-testid="kill-stop-all"
          >
            <OctagonX className="h-[15px] w-[15px]" />
            Stop everything
          </Button>
        </div>
      ) : null}

      {view.blocked.release && (view.engaged || view.stoppedCount > 0 || view.failedCount > 0) ? (
        <div className="flex gap-2 rounded-xl border border-ask-border bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg" data-testid="kill-blocked-release">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{view.blocked.release}</span>
        </div>
      ) : null}

      <Busyline state={state} />

      <ul className="flex flex-col gap-2" data-testid="kill-agents">
        {view.agents.map((a) => {
          const detail = enforcementLine(a);
          return (
            <li
              key={a.vmId}
              className={cn(
                "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border px-[14px] py-[10px]",
                a.state === "off" ? "border-line bg-surface" : "border-block-border bg-block-soft",
              )}
              data-testid={`kill-agent-${a.vmId}`}
            >
              <div className="min-w-[12rem] flex-1">
                <div className="truncate text-[13.5px] font-semibold text-ink">{a.agentName}</div>
                <Dot tone={STATE_TONE[a.state]}>{agentStateLabel(a)}</Dot>
                {detail ? <p className="mt-1 max-w-[62ch] text-[12.5px] text-ink-2">{detail}</p> : null}
                {a.lastError ? <p className="mt-1 max-w-[62ch] text-[12.5px] text-block-fg">{a.lastError}</p> : null}
                {a.state !== "off" && a.by ? (
                  <p className="mt-1 text-[12.5px] text-ink-2">
                    {a.by}
                    {a.at ? (
                      <>
                        {" "}
                        <RelativeTime date={a.at} />
                      </>
                    ) : null}
                  </p>
                ) : null}
              </div>
              {view.canManage ? (
                a.state === "off" ? (
                  <Button variant="outline" size="sm" onClick={() => setStopping(a.vmId)} disabled={!!view.blocked.engage || state.busy} data-testid={`kill-stop-${a.vmId}`}>
                    <OctagonX className="h-[14px] w-[14px]" />
                    Stop
                  </Button>
                ) : a.source === "agent" ? (
                  <Button variant="outline" size="sm" onClick={() => release(a.vmId)} disabled={!!view.blocked.release || state.busy} data-testid={`kill-release-${a.vmId}`}>
                    <Play className="h-[14px] w-[14px]" />
                    Start again
                  </Button>
                ) : null
              ) : null}
            </li>
          );
        })}
      </ul>

      {!compact && view.recent.length > 0 ? (
        <ul className="flex flex-col gap-1 text-[12.5px] text-ink-2" data-testid="kill-history">
          {view.recent.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-x-2">
              <span className="text-ink">{r.summary}</span>
              <span>· {r.status === "applied" ? (r.tofu ? "done, no code needed" : "done") : r.status.replace("_", " ")}</span>
              {r.error ? <span className="text-block-fg">· {r.error}</span> : null}
              <RelativeTime date={r.createdAt} />
            </li>
          ))}
        </ul>
      ) : null}

      <StopDialog
        // Remounted per target, so the typed confirmation never survives a close.
        key={stopping ?? "closed"}
        open={stopping !== null}
        agentName={stoppingAgent?.agentName ?? null}
        count={view.agents.length}
        state={state}
        onConfirm={() => engage(stopping || null)}
        onClose={() => {
          setStopping(null);
          setState(IDLE);
        }}
      />
      <ConfirmCodeDialog
        change={change.tracking?.status === "awaiting_code" ? change.tracking : null}
        state={change.state}
        onSubmit={change.confirm}
        onCancel={change.cancel}
        sender="Your firewall"
        warning={
          <span className="flex gap-2">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>Confirming lets your agents back onto the internet and starts OpenClaw again. If you didn’t ask for this, don’t enter the code.</span>
          </span>
        }
      />
    </div>
  );
}
