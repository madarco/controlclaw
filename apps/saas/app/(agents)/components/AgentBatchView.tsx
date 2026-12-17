"use client";

import { AlertTriangle, ArrowLeft, Ban, CheckCircle2, Loader2, RotateCw } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AlertCard, Badge, Card } from "@/app/(dashboard)/components/console-ui";
import { orpc } from "@/lib/orpc.client";
import type { BatchItemView, BatchView } from "../lib/agent-batch";
import { BatchCheckCard, batchCheckBadge, type BatchCheckActions } from "@/app/(templates)/components/BatchCheckCard";
import { checkCodeVerdict } from "@/app/(templates)/components/TemplateCheckPanel";
import type { BatchCheckView } from "@/app/(templates)/lib/template-check.schema";
import type { CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";

/**
 * A batch of agents: each row's state, the agent it became, how its template is doing, and Retry
 * for the rows that failed (`docs/features/agent-templates.md`). It reads again every few seconds
 * while anything on it can still change.
 */

export type AgentBatchApi = {
  get(batchId: string): Promise<BatchView>;
  retry(batchId: string): Promise<unknown>;
  cancel(batchId: string): Promise<unknown>;
  /** Testing the batch's agents with one question (`BatchCheckCard`). Absent: nothing is offered. */
  check?: {
    get(batchId: string): Promise<BatchCheckView>;
    start(batchId: string, credentialId: string, model: string): Promise<BatchCheckView>;
    confirmCode(vmId: string, code: string): Promise<unknown>;
    cancel(vmId: string): Promise<unknown>;
  };
};

const liveApi: AgentBatchApi = {
  get: (batchId) => orpc.agentBatch.get({ batchId }),
  retry: (batchId) => orpc.agentBatch.retry({ batchId }),
  cancel: (batchId) => orpc.agentBatch.cancel({ batchId }),
  check: {
    get: (batchId) => orpc.templates.check.forBatch({ batchId }),
    start: (batchId, credentialId, model) => orpc.templates.check.startBatch({ batchId, credentialId, model }),
    confirmCode: (vmId, code) => orpc.templates.check.confirmCode({ vmId, code }),
    cancel: (vmId) => orpc.templates.check.cancel({ vmId }),
  },
};

const POLL_MS = 4000;
const SETTLING = new Set(["creating", "initializing", "starting"]);

/** Something on the page will change without anyone pressing anything. */
const unsettled = (view: BatchView) => view.status === "running" || view.items.some((i) => i.agent && (SETTLING.has(i.agent.status) || (i.agent.status === "running" && i.agent.template === "waiting")));

type Tone = "neutral" | "brand" | "allow" | "ask" | "block";

function rowState(item: BatchItemView): { tone: Tone; label: string; spin?: boolean } {
  if (item.state === "queued") return { tone: "neutral", label: "Waiting its turn" };
  if (item.state === "creating") return { tone: "brand", label: "Creating", spin: true };
  if (item.state === "skipped") return { tone: "neutral", label: "Not created" };
  if (item.state === "failed") return { tone: "block", label: "Failed" };
  if (!item.agent) return { tone: "neutral", label: "Agent deleted" };
  if (item.agent.status === "running") return { tone: "allow", label: "Running" };
  if (item.agent.status === "error") return { tone: "block", label: "Setup failed" };
  if (SETTLING.has(item.agent.status)) return { tone: "brand", label: "Setting up", spin: true };
  return { tone: "neutral", label: item.agent.status.charAt(0).toUpperCase() + item.agent.status.slice(1) };
}

function templateState(item: BatchItemView): { tone: Tone; label: string } | null {
  if (item.state !== "created" || !item.agent) return null;
  switch (item.agent.template) {
    case "applied":
      return { tone: "allow", label: "Template applied" };
    case "failed":
      return { tone: "block", label: "Template: a step failed" };
    case "waiting":
      return { tone: "neutral", label: item.agent.status === "running" ? "Applying the template" : "Template starts when the agent is ready" };
    case "unsupported":
      return { tone: "ask", label: "Template not applied" };
    default:
      return null;
  }
}

export function AgentBatchView({ batchId, initial, api = liveApi, initialCheck, checkDialog }: { batchId: string; initial: BatchView; api?: AgentBatchApi; /** Demo pages only: the test card's state, and its dialogs. */ initialCheck?: BatchCheckView; checkDialog?: { open?: boolean; codePhase?: CodeDialogPhase } }) {
  const apiRef = useRef(api);
  apiRef.current = api;
  const [view, setView] = useState(initial);
  const [retrying, setRetrying] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setView(await apiRef.current.get(batchId));
    } catch {
      /* keep what is shown; the next read may work */
    }
  }, [batchId]);

  const moving = unsettled(view);
  useEffect(() => {
    if (!moving) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [moving, refresh]);

  const retry = async () => {
    setRetrying(true);
    try {
      await apiRef.current.retry(batchId);
      await refresh();
    } catch (error) {
      toast.error((error as { message?: string }).message || "Couldn’t retry the failed rows. Try again.");
    } finally {
      setRetrying(false);
    }
  };

  // One question for the whole batch: test its agents. Read once the batch has stopped creating,
  // and again while a test is on its way.
  const [check, setCheck] = useState<BatchCheckView | null>(initialCheck ?? null);
  const settled = view.status !== "running";
  const refreshCheck = useCallback(async () => {
    const read = apiRef.current.check?.get;
    if (!read) return;
    try {
      setCheck(await read(batchId));
    } catch {
      /* not an owner or admin, or a read that failed: nothing is offered */
    }
  }, [batchId]);
  // Read when the batch stops creating, and again with every read of the batch while its agents
  // still settle: an agent becomes testable when its template has been applied, minutes later.
  useEffect(() => {
    if (settled) void refreshCheck();
  }, [settled, view, refreshCheck]);
  const testing = !!check && (check.ask?.status === "queued" || check.ask?.status === "awaiting_code" || check.agents.some((a) => a.state === "asking" || a.state === "queued" || a.state === "running"));
  useEffect(() => {
    if (!testing) return;
    const timer = setInterval(() => void refreshCheck(), POLL_MS);
    return () => clearInterval(timer);
  }, [testing, refreshCheck]);
  const checkActions: BatchCheckActions | undefined = apiRef.current.check
    ? {
        onStart: async (credentialId, model) => setCheck(await apiRef.current.check!.start(batchId, credentialId, model)),
        onCancel: async () => {
          if (check?.askVmId) await apiRef.current.check!.cancel(check.askVmId).catch(() => undefined);
          await refreshCheck();
        },
        onConfirmCode: async (code, onApplying) => {
          const vmId = check?.askVmId;
          if (!vmId) return;
          const before = check?.ask?.attemptsLeft ?? null;
          await apiRef.current.check!.confirmCode(vmId, code);
          for (const started = Date.now(); ; ) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            const next = await apiRef.current.check!.get(batchId);
            const verdict = checkCodeVerdict(next.ask, before, Date.now() - started);
            if (verdict === "wait") continue;
            if (verdict === "started") onApplying();
            setCheck(next);
            if (verdict === "started") return;
            throw verdict;
          }
        },
      }
    : undefined;

  const [cancelling, setCancelling] = useState(false);
  const cancel = async () => {
    setCancelling(true);
    try {
      await apiRef.current.cancel(batchId);
      await refresh();
    } catch (error) {
      toast.error((error as { message?: string }).message || "Couldn’t cancel the rest of the batch. Try again.");
    } finally {
      setCancelling(false);
    }
  };

  const { counts } = view;
  const total = view.items.length;
  const summary = [
    `${counts.created} created`,
    counts.waiting ? `${counts.waiting} to go` : null,
    counts.failed ? `${counts.failed} failed` : null,
    counts.skipped ? `${counts.skipped} not created` : null,
  ].filter(Boolean);

  return (
    <div className="space-y-4" data-testid="agent-batch">
      <Link href="/dashboard/agents" className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink">
        <ArrowLeft className="h-3.5 w-3.5" /> Agents
      </Link>

      <Card className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-[14px]">
        <div className="min-w-0 flex-1 basis-[16rem]">
          <div className="flex flex-wrap items-center gap-2">
            {view.status === "running" ? (
              <Badge tone="brand" icon={({ className }) => <Loader2 className={`${className} animate-spin`} />} data-testid="batch-status">
                Creating
              </Badge>
            ) : (
              <Badge tone={counts.failed ? "ask" : view.cancelled ? "neutral" : "allow"} icon={counts.failed ? AlertTriangle : view.cancelled ? Ban : CheckCircle2} data-testid="batch-status">
                {view.cancelled ? (counts.failed ? "Cancelled, with failures" : "Cancelled") : counts.failed ? "Finished, with failures" : "Finished"}
              </Badge>
            )}
            <span className="text-[13.5px] font-semibold text-ink">
              {total} row{total === 1 ? "" : "s"} · {view.template.name}
            </span>
          </div>
          <p className="mt-1 text-[12.5px] text-ink-2" data-testid="batch-summary">
            {summary.join(" · ")}
            {view.status === "running" ? (view.cancelled ? ". Cancelled: ControlClaw finishes the agent in progress first." : ". ControlClaw creates the agents one at a time. You can leave this page.") : ""}
          </p>
        </div>
        {view.canCancel ? (
          <Button type="button" variant="outline" onClick={() => void cancel()} disabled={cancelling} data-testid="batch-cancel">
            {cancelling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
            Cancel the rest
          </Button>
        ) : null}
        {view.canRetry ? (
          <Button type="button" variant="outline" onClick={() => void retry()} disabled={retrying} data-testid="batch-retry">
            {retrying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCw className="h-3.5 w-3.5" />}
            Retry the {counts.failed} failed
          </Button>
        ) : null}
      </Card>

      {view.error ? (
        <AlertCard icon={AlertTriangle} title="This batch stopped before it finished" data-testid="batch-stopped">
          The service that creates the agents stopped. No row is half done: each one below is either created or failed.
          {view.canRetry ? " Select Retry to create the rows that failed." : ""}
        </AlertCard>
      ) : null}

      {settled ? <BatchCheckCard view={check} actions={checkActions} dialogOpen={checkDialog?.open} codeDialogPhase={checkDialog?.codePhase} /> : null}

      <Card>
        <ul className="divide-y divide-line">
          {view.items.map((item) => {
            const state = rowState(item);
            const template = templateState(item);
            const tested = item.agent ? check?.agents.find((a) => a.vmId === item.agent!.id) : undefined;
            const test = tested ? batchCheckBadge(tested.state, tested.verdict) : null;
            return (
              <li key={item.id} className="flex flex-wrap items-start gap-x-4 gap-y-2 px-4 py-3" data-testid={`batch-row-${item.slug}`}>
                <div className="min-w-0 flex-1 basis-[14rem]">
                  <div className="truncate text-[13.5px] font-semibold text-ink">
                    {item.agent ? (
                      <Link href={`/dashboard/agents/${item.agent.id}`} className="hover:underline">
                        {item.name}
                      </Link>
                    ) : (
                      item.name || "(no name)"
                    )}
                  </div>
                  <div className="truncate font-mono text-[12px] text-ink-2">{item.agent?.hostname ?? item.slug}</div>
                  {item.note ? <div className="mt-0.5 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{item.note}</div> : null}
                  {item.warning && item.state !== "skipped" ? (
                    <div className="mt-1 text-[12.5px] text-ask-fg [overflow-wrap:anywhere]" data-testid={`batch-row-warning-${item.slug}`}>
                      {item.warning}
                    </div>
                  ) : null}
                  {item.error ? (
                    <div className="mt-1 text-[12.5px] text-ink [overflow-wrap:anywhere]" data-testid={`batch-row-error-${item.slug}`}>
                      {item.error}
                    </div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={state.tone} dot={!state.spin} icon={state.spin ? ({ className }) => <Loader2 className={`${className} animate-spin`} /> : undefined}>
                    {state.label}
                  </Badge>
                  {template ? <Badge tone={template.tone}>{template.label}</Badge> : null}
                  {test ? (
                    <Badge tone={test.tone} data-testid={`batch-row-test-${item.slug}`}>
                      {test.label}
                    </Badge>
                  ) : null}
                  {item.agent?.settingsUnconfirmed ? (
                    <Link href={`/dashboard/agents/${item.agent.id}`} title="Nobody confirmed the template’s ControlClaw settings for this agent yet. Open its page to confirm them.">
                      <Badge tone="ask">Settings to confirm</Badge>
                    </Link>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
