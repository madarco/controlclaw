"use client";

import { useCallback, useEffect, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Card } from "@/app/(dashboard)/components/console-ui";
import { ConfirmCodeDialog } from "@/app/(channels)/components/ChannelDialogs";
import { useAgentUpdateChange } from "@/app/(agents)/components/useAgentUpdateChange";
import { isRunningPhase, updateRunLine } from "@/app/(vm)/lib/update-lines";
import type { AgentUpdateView } from "@/app/(agents)/lib/agent-update.schema";

/**
 * Updating the brain's software (docs/plans/gbrain.md §10): the agents' in-place update, on the
 * brain's box. The firewall asks for a code; the box re-runs its role, which installs a newer GBrain
 * when the role pins one and applies its database migrations. A backup is taken first when backups
 * are on.
 *
 * `live={false}` (the demo) renders the given state and never calls the server.
 */

const POLL_IDLE_MS = 60_000;
const POLL_BUSY_MS = 5_000;

export function BrainUpdateCard({ vmId, canManage, initial = null, live = true }: { vmId: string; canManage: boolean; initial?: AgentUpdateView | null; live?: boolean }) {
  const [view, setView] = useState<AgentUpdateView | null>(initial);
  const [starting, setStarting] = useState(false);

  const refresh = useCallback(async () => {
    if (!live) return;
    try {
      const fresh = await orpc.agentUpdate.get({ vmId });
      // A box mid-update does not answer: keep what we knew about the run rather than blanking it.
      setView((prev) => (fresh.boxRead === "ok" || !prev ? fresh : { ...fresh, progress: prev.progress, startedAt: prev.startedAt, updating: prev.updating }));
    } catch {
      // Keep the last view.
    }
  }, [live, vmId]);

  const change = useAgentUpdateChange({ vmId, live, initial: view?.pending ?? null, onSettled: () => refresh() });
  const running = view?.updating === true || isRunningPhase(view?.progress?.phase);

  useEffect(() => {
    if (!live) return;
    const t = setTimeout(() => void refresh(), view ? (running ? POLL_BUSY_MS : POLL_IDLE_MS) : 0);
    return () => clearTimeout(t);
  }, [live, refresh, view, running]);

  const start = async () => {
    setStarting(true);
    try {
      await change.start(() => orpc.agentUpdate.start({ vmId }), "Asking your firewall to confirm with you…", { vmId });
    } finally {
      setStarting(false);
    }
  };

  const available = view?.available;
  const line = updateRunLine(view?.progress, { startedAt: view?.startedAt, updating: view?.updating, available, failedFallback: "The update didn’t finish. The brain kept running on what it had." });
  const canUpdate = canManage && view?.supported !== false && available?.state === "available" && !running && !change.tracking;
  const codeChange = change.tracking?.status === "awaiting_code" ? change.tracking : null;

  return (
    <Card className="mt-3 flex flex-wrap items-center gap-3 px-5 py-4" data-testid="brain-update">
      <div className="min-w-[14rem] flex-1">
        <div className="text-[14px] font-medium text-ink">Software</div>
        <div className="text-[12.5px] text-ink-2" data-testid="brain-update-line">
          {line
            ? line.text
            : !view
              ? "Checking for updates…"
              : available?.state === "available"
                ? `A newer version is available${available.toVersion ? `: ${available.toVersion}` : ""}.`
                : available?.state === "current"
                  ? "Up to date."
                  : (available?.reason ?? "Couldn’t check for updates.")}
        </div>
        {change.state.error ? <div className="mt-1 text-[12.5px] text-block-fg">{change.state.error}</div> : null}
      </div>
      {canManage ? (
        <Button size="sm" variant="outline" disabled={!canUpdate || starting || change.state.busy} onClick={() => void start()} data-testid="brain-update-start">
          {starting || running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
          {running ? "Updating…" : "Update"}
        </Button>
      ) : null}
      <ConfirmCodeDialog
        change={codeChange}
        state={change.state}
        sender="Your firewall"
        warning="ControlClaw backs up the brain first, then stops it for a few minutes while it updates. Connected agents can’t reach it meanwhile."
        onSubmit={change.confirm}
        onCancel={() => void change.cancel()}
      />
    </Card>
  );
}
