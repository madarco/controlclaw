"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Wrench } from "lucide-react";
import { toast } from "sonner";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Sec, StatusLine } from "@/app/(dashboard)/components/console-ui";
import type { OpenClawDoctorRun, OpenClawDoctorView } from "@/app/(vm)/lib/openclaw-doctor";

/**
 * Run OpenClaw doctor, on the agent's Doctor tab (docs/features/agent-doctor.md): one button that
 * runs `openclaw doctor --fix --non-interactive` on the agent with OpenClaw stopped, starts it again,
 * and shows what doctor printed. No AI and no code: it is what an Update runs after a new OpenClaw.
 */

const POLL_MS = 3_000;

/** One sentence for a run: what happened, in the order a person asks. */
export function runLine(run: OpenClawDoctorRun): { tone: "ok" | "warn" | "err" | "neutral"; text: string } {
  if (run.phase === "running") return { tone: "neutral", text: "OpenClaw doctor is running. OpenClaw is stopped until it ends; this can take a few minutes." };
  if (run.ownRestartFailed)
    return {
      tone: "warn",
      text: "OpenClaw doctor ran, and OpenClaw was started again. Doctor ends with an error on every ControlClaw agent, because its own restart step cannot work here. Read its output for anything else.",
    };
  if (run.phase === "done") return { tone: "ok", text: "OpenClaw doctor finished, and OpenClaw was started again." };
  if (run.started === false) return { tone: "err", text: run.error ?? "OpenClaw did not start again. Open Doctor below to repair it." };
  if (run.ok === false) return { tone: "warn", text: "OpenClaw doctor reported a problem it could not fix. Read its output, then ask Doctor below." };
  return { tone: "err", text: run.error ?? "OpenClaw doctor did not run." };
}

function when(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function OpenClawDoctorPanel({
  view,
  canManage,
  busy = false,
  onRun,
}: {
  view: OpenClawDoctorView | null;
  canManage: boolean;
  busy?: boolean;
  onRun?: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const run = view?.run ?? null;
  const running = run?.phase === "running";
  const line = run ? runLine(run) : null;
  const blocked = !canManage ? "Only owners and admins can run it." : view && !view.available ? view.unavailable : null;
  return (
    <Sec
      id="openclaw-doctor"
      icon={Wrench}
      title="Run OpenClaw doctor"
      sub="OpenClaw's own repair: it applies the safe fixes and migrations OpenClaw knows, the same step an update runs after a new OpenClaw. OpenClaw stops while it runs."
      data-testid="openclaw-doctor"
    >
      <div className="flex flex-col gap-3">
        {/* In the body, not beside the title: on a phone the title's row has no room for it. */}
        <Button size="sm" variant="outline" className="w-fit" disabled={!view || !!blocked || busy || running || !onRun} onClick={() => setConfirm(true)} data-testid="openclaw-doctor-run">
          {busy || running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wrench className="h-3.5 w-3.5" />}
          {running ? "Running…" : "Run OpenClaw doctor"}
        </Button>
        {!view ? <p className="text-[13px] text-ink-2">Loading…</p> : null}
        {blocked && !running ? <p className="text-[13px] text-ink-2" data-testid="openclaw-doctor-unavailable">{blocked}</p> : null}
        {line ? (
          <StatusLine tone={line.tone} data-testid="openclaw-doctor-result">
            {line.text}
            {run && run.phase !== "running" && run.endedAt ? <span className="text-ink-3"> {when(run.endedAt)}</span> : null}
          </StatusLine>
        ) : view && !blocked ? (
          <p className="text-[13px] text-ink-2">Not run on this agent yet.</p>
        ) : null}
        {run && run.output ? (
          <pre
            className="max-h-[320px] max-w-full overflow-auto rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]"
            data-testid="openclaw-doctor-output"
          >
            {run.output}
          </pre>
        ) : null}
      </div>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent data-testid="openclaw-doctor-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Run OpenClaw doctor?</AlertDialogTitle>
            <AlertDialogDescription>
              OpenClaw stops while doctor runs, usually for a minute, at most 15. The agent answers nobody meanwhile, and leaves a meeting or call it is in. Doctor applies only the
              fixes OpenClaw marks as safe, then OpenClaw starts again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirm(false);
                onRun?.();
              }}
              data-testid="openclaw-doctor-confirm"
            >
              Run doctor
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Sec>
  );
}

/** The panel, read from the agent, polled while a run goes on. */
export function OpenClawDoctorCard({ vmId, canManage }: { vmId: string; canManage: boolean }) {
  const [view, setView] = useState<OpenClawDoctorView | null>(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback(async () => {
    try {
      setView(await orpc.vm.openclawDoctorStatus({ id: vmId }));
    } catch {
      setView({ available: false, unavailable: "Couldn’t read it from the agent. Reload to try again.", run: null });
    }
  }, [vmId]);
  useEffect(() => {
    void read();
  }, [read]);
  const running = view?.run?.phase === "running";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void read(), POLL_MS);
    return () => clearInterval(t);
  }, [running, read]);
  const run = async () => {
    setBusy(true);
    try {
      setView(await orpc.vm.openclawDoctor({ id: vmId }));
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : "Couldn’t start OpenClaw doctor. Try again.");
      await read();
    } finally {
      setBusy(false);
    }
  };
  return <OpenClawDoctorPanel view={view} canManage={canManage} busy={busy} onRun={run} />;
}
