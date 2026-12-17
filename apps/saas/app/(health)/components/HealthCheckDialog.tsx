"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CircleAlert, CircleMinus, Loader2, X } from "lucide-react";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { HEALTH_STEPS, HEALTH_STEP_TITLES, type HealthStepResult } from "../lib/health.schema";
import { runHealthSteps, type HealthStepRow } from "../lib/health-run";
import { HealthFixes } from "./HealthFixes";

type Row = HealthStepRow;

function StepIcon({ row }: { row: Row }) {
  if ("state" in row) return row.state === "running" ? <Loader2 className="h-4 w-4 animate-spin text-ink-2" /> : <span className="block h-4 w-4 rounded-full border border-line-2" />;
  switch (row.status) {
    case "ok":
      return <Check className="h-4 w-4 text-allow-fg" />;
    case "warn":
      return <CircleAlert className="h-4 w-4 text-ask-fg" />;
    case "fail":
      return <X className="h-4 w-4 text-block-fg" />;
    case "pending":
      return <Loader2 className="h-4 w-4 animate-spin text-ink-2" />;
    default:
      return <CircleMinus className="h-4 w-4 text-ink-3" />;
  }
}

export type { HealthStepRow };

/** The steps and their results, without running anything. Rendered by the dialog and the demo. */
export function HealthStepList({ rows, vmId, canManage, onFixed, onLeave }: { rows: Row[]; vmId: string; canManage: boolean; onFixed?: () => void; onLeave?: () => void }) {
  return (
    <ol className="flex flex-col divide-y divide-line" data-testid="health-check-steps">
      {rows.map((row) => {
        const result = "state" in row ? null : row;
        return (
          <li key={row.step} className="flex gap-3 py-[10px]" data-testid={`health-step-${row.step}`} data-status={"state" in row ? row.state : row.status}>
            <span className="mt-[2px] shrink-0">
              <StepIcon row={row} />
            </span>
            <div className="min-w-0 flex-1">
              <div className={cn("text-[13.5px] font-medium", result && result.status === "skipped" ? "text-ink-3" : "text-ink")}>{HEALTH_STEP_TITLES[row.step]}</div>
              {result?.detail ? <p className="mt-0.5 whitespace-pre-line break-words text-[12.5px] text-ink-2">{result.detail}</p> : null}
              {result && (result.status === "fail" || result.status === "warn") ? (
                <HealthFixes
                  vmId={vmId}
                  fixes={result.fixes}
                  canManage={canManage}
                  onDone={() => onFixed?.()}
                  onLeave={onLeave}
                />
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The longer check, one step at a time. Each step is its own request, so the list fills in as the
 * answers come back; a step whose prerequisite failed is skipped with the reason instead of waiting
 * for a timeout it cannot avoid.
 */
export function HealthCheckDialog({
  vmId,
  agentName,
  canManage,
  open,
  onOpenChange,
  onFixed,
}: {
  vmId: string;
  agentName: string;
  canManage: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onFixed?: () => void;
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [running, setRunning] = useState(false);
  const run = useRef(0);

  const start = useCallback(async () => {
    const id = ++run.current;
    setRunning(true);
    setRows(HEALTH_STEPS.map((step) => ({ step, state: "waiting" as const })));
    // The order, the skips and the wait for the firewall are in `health-run.ts`.
    await runHealthSteps({
      steps: HEALTH_STEPS,
      call: (input) => orpc.health.step({ vmId, ...input }),
      onRow: (row) => setRows((prev) => prev.map((r) => (r.step === row.step ? row : r))),
      cancelled: () => run.current !== id,
    });
    if (run.current === id) setRunning(false);
  }, [vmId]);

  useEffect(() => {
    // Started from a microtask so opening the dialog paints first; closing it abandons the run.
    if (open) queueMicrotask(() => void start());
    else run.current++;
  }, [open, start]);

  const done = rows.filter((r) => !("state" in r) && r.status !== "pending") as HealthStepResult[];
  const failed = done.filter((r) => r.status === "fail").length;
  const warned = done.filter((r) => r.status === "warn").length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]" data-testid="health-check-dialog">
        <DialogHeader>
          <DialogTitle>Check {agentName}</DialogTitle>
          <DialogDescription>
            {running
              ? "Running each test in turn. The model test sends one small request to the agent’s model provider."
              : failed
                ? `${failed} test${failed === 1 ? "" : "s"} failed${warned ? `, ${warned} need${warned === 1 ? "s" : ""} a look` : ""}. Each one says what to do.`
                : warned
                  ? `Everything works; ${warned} thing${warned === 1 ? "" : "s"} need${warned === 1 ? "s" : ""} a look.`
                  : "Everything works."}
          </DialogDescription>
        </DialogHeader>
        <HealthStepList rows={rows} vmId={vmId} canManage={canManage} onFixed={onFixed} onLeave={() => onOpenChange(false)} />
        <DialogFooter className="gap-2">
          <Button variant="outline-surface" onClick={() => void start()} disabled={running} data-testid="health-check-again">
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            Run again
          </Button>
          <Button variant="primary-ink" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
