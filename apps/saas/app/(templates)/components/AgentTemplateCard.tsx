"use client";

import { useEffect, useRef, useState } from "react";
import { LayoutTemplate, Stethoscope } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge, Card, Sec } from "@/app/(dashboard)/components/console-ui";
import { RelativeTime } from "@/app/(dashboard)/components/RelativeTime";
import { orpc } from "@/lib/orpc.client";
import { openInNewTab } from "@/app/(vm)/lib/open-in-new-tab";
import { CodeConfirmError, type CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";
import type { AgentTemplateView } from "../lib/template-run.schema";
import { TemplateSteps, useAgentTemplate } from "./TemplateSteps";
import { TemplateTodoList, todoHeading } from "./TemplateTodoList";
import { TemplateApplyPanel, type ApplyActions } from "./TemplateApplyPanel";
import { TemplateCapturePanel, type CaptureActions } from "./TemplateCapturePanel";
import { TemplateCheckSection } from "./TemplateCheckPanel";

/**
 * The Template section on an agent's Template tab: which template the agent was created from, the
 * note, how applying it went and what a person still has to do, and for owners and admins the way
 * to apply a template to the running agent. Draws nothing for an agent with no template when the
 * person looking cannot apply one.
 */

const STATE_BADGE: Record<AgentTemplateView["state"], { tone: "neutral" | "allow" | "ask" | "block"; label: string } | null> = {
  none: null,
  waiting: { tone: "neutral", label: "Waiting" },
  applied: { tone: "allow", label: "Applied" },
  failed: { tone: "block", label: "A step failed" },
  unsupported: { tone: "ask", label: "Not applied" },
};

const BUNDLE_BADGE: Record<AgentTemplateView["bundles"][number]["state"], { tone: "allow" | "ask" | "block"; label: string }> = {
  applied: { tone: "allow", label: "Applied" },
  failed: { tone: "block", label: "A step doesn’t hold" },
  "not-applied": { tone: "ask", label: "Not applied" },
};
const stepTitle = (view: AgentTemplateView, id: string) => `\u201c${view.steps.find((s) => s.id === id)?.title ?? id}\u201d`;

export function AgentTemplateCard({
  view,
  className,
  onRerun,
  onMark,
  applyActions,
  captureFor,
  codeDialogPhase,
  check,
  repairHref,
}: {
  view: AgentTemplateView | null;
  className?: string;
  /** Owners and admins: have the agent run steps again. Absent on a demo. */
  onRerun?: (what: "confirm" | "set-again" | "try-again") => Promise<void>;
  /** Owners and admins: tick off an item the console cannot check itself. */
  onMark?: (todoId: string, done: boolean) => Promise<void>;
  /** Owners and admins: preview and apply a template on the running agent. Absent on a demo. */
  applyActions?: ApplyActions;
  /** Save as template: the agent it is about, and what the buttons do (absent on a demo: the panel is drawn, the buttons do nothing). */
  captureFor?: { vmId: string; agentName: string; actions?: CaptureActions };
  /** Demo pages only: the state the confirmation code dialog starts in. */
  codeDialogPhase?: CodeDialogPhase;
  /** Testing the agent after its template was applied (`TemplateCheckPanel`). */
  check?: React.ReactNode;
  /** Where "Let Doctor fix this step" goes: the agent's Doctor tab, with the step. Absent: the button is not drawn. */
  repairHref?: (step: string) => string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!view || (!view.template && !view.choices.length && !view.bundles.length)) return null;
  const rerun = async (what: "confirm" | "set-again" | "try-again") => {
    if (!onRerun) return;
    setBusy(true);
    setError(null);
    try {
      await onRerun(what);
    } catch {
      setError("That didn’t work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };
  const badge = STATE_BADGE[view.state];
  const failing = view.verify?.failing.length ?? 0;

  return (
    <Sec icon={LayoutTemplate} title="Template" className={className} data-testid="agent-section-template">
      <Card className="p-5" data-testid="agent-template-card">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 text-[14px] font-semibold text-ink [overflow-wrap:anywhere]" data-testid="agent-template-name">
            {view.template?.name ?? "No template"}
          </div>
          {badge ? (
            <Badge tone={badge.tone} dot data-testid="agent-template-state">
              {badge.label}
            </Badge>
          ) : null}
        </div>
        {!view.template && view.choices.length ? <p className="mt-1.5 max-w-[70ch] text-[13px] text-ink-2">This agent was set up without a template. You can apply one now.</p> : null}
        {view.note && view.template ? (
          <p className="mt-1.5 text-[13px] text-ink-2 [overflow-wrap:anywhere]" data-testid="agent-template-note">
            <span className="font-medium text-ink">Note:</span> {view.note}
          </p>
        ) : null}

        {view.state === "waiting" ? (
          <p className="mt-3 max-w-[70ch] text-[13px] text-ink-2">The agent will apply this template once it is running.</p>
        ) : null}
        {view.state === "unsupported" ? (
          <p className="mt-3 max-w-[70ch] text-[13px] text-ink-2" data-testid="agent-template-unsupported">
            {view.reason === "no-such-template"
              ? view.template?.org
                ? "The agent couldn’t get this template’s files, so nothing was applied. If the template still exists, apply it again below."
                : "This agent’s release didn’t have this template when the agent was created, so nothing was applied. An update doesn’t apply it later."
              : view.reason === "needs-code"
                ? "This template wasn’t applied while the agent was new. A running agent applies a template only with a confirmation code, so apply it below."
                : view.reason === "no-report"
                ? "The agent tried to apply this template and gave no report. The agent’s Logs page has the details."
                : view.template?.org
                  ? "This agent’s software can’t apply your organization’s templates yet. Press Update under Software, then apply the template below."
                  : "This agent’s software can’t apply templates yet. Press Update under Software to fix that."}
          </p>
        ) : null}

        {view.steps.length ? (
          <div className="mt-4 border-t border-line pt-4">
            <TemplateSteps view={view} />
            {view.appliedAt ? (
              <p className="mt-3.5 text-[12.5px] text-ink-2" data-testid="agent-template-applied-at">
                {view.state === "failed" ? "Stopped" : "Applied"} <RelativeTime date={view.appliedAt} />
                {view.verify ? (
                  <>
                    {" · "}
                    {failing
                      ? `${view.verify.holds} of ${view.verify.total} steps still hold, checked `
                      : `All ${view.verify.total} steps still hold, checked `}
                    <RelativeTime date={view.verify.at} />
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
        ) : null}
        {view.previous ? (
          <p className={view.steps.length ? "mt-1 text-[12.5px] text-ink-2" : "mt-3 text-[12.5px] text-ink-2"} data-testid="agent-template-previous">
            Before this it had {view.previous.name}, until <RelativeTime date={view.previous.until} />. The settings from that template were kept.
          </p>
        ) : null}

        {view.bundles.length ? (
          <div className="mt-4 border-t border-line pt-4" data-testid="agent-template-bundles">
            <h3 className="text-[13px] font-semibold text-ink">Bundles</h3>
            <p className="mt-1 max-w-[70ch] text-[12.5px] text-ink-2">Applied to this agent beside its template. To run one again or update it to a newer version, apply it again below.</p>
            <ul className="mt-3 space-y-4">
              {view.bundles.map((bundle) => (
                <li key={bundle.id} data-testid="agent-template-bundle" data-state={bundle.state}>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <div className="min-w-0 flex-1 text-[13px] font-medium text-ink [overflow-wrap:anywhere]">{bundle.name}</div>
                    <Badge tone={BUNDLE_BADGE[bundle.state].tone} dot>
                      {BUNDLE_BADGE[bundle.state].label}
                    </Badge>
                  </div>
                  {bundle.state === "not-applied" ? (
                    <p className="mt-1.5 max-w-[70ch] text-[12.5px] text-ink-2">The agent couldn’t get or run this bundle’s files, so nothing was applied. Apply it again below.</p>
                  ) : (
                    <TemplateSteps bundle view={{ steps: bundle.steps, state: bundle.state === "failed" ? "failed" : "applied" }} className="mt-2.5" />
                  )}
                  {bundle.againFailedAt ? (
                    <p className="mt-2 text-[12.5px] text-ink" data-testid="agent-template-bundle-again-failed">
                      Applying it again <RelativeTime date={bundle.againFailedAt} /> failed because the agent couldn’t get or run its files. This shows the earlier apply.
                    </p>
                  ) : null}
                  {bundle.newer ? (
                    <p className="mt-2 text-[12.5px] text-ink" data-testid="agent-template-bundle-newer">
                      A newer version of this bundle exists. Apply it below to update the agent.
                    </p>
                  ) : null}
                  <p className="mt-2 text-[12.5px] text-ink-2">
                    {bundle.state === "not-applied" ? "Tried" : "Applied"} <RelativeTime date={bundle.at} />
                    {bundle.verify ? (
                      <>
                        {" · "}
                        {bundle.verify.holds < bundle.verify.total ? `${bundle.verify.holds} of ${bundle.verify.total} steps still hold, checked ` : `All ${bundle.verify.total} steps still hold, checked `}
                        <RelativeTime date={bundle.verify.at} />
                      </>
                    ) : null}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {view.timeZone ? (
          <p className="mt-3 text-[12.5px] text-ink-2" data-testid="agent-template-timezone">
            Scheduled times are in {view.timeZone}
            {view.timeZone === "UTC" ? ", because ControlClaw didn’t get a time zone when the agent was created." : "."}
          </p>
        ) : null}

        {view.rerunFilesGone && !view.confirming ? (
          <p className="mt-3 max-w-[70ch] text-[13px] text-ink" data-testid="agent-template-rerun-gone">
            The agent didn’t run {view.rerunFilesGone === 1 ? "the step" : `the ${view.rerunFilesGone} steps`} again because the files of the template version it applied are gone. Apply
            the template again to update the agent to the current version.
          </p>
        ) : null}
        {view.confirming ? (
          <p className="mt-3 text-[13px] text-ink-2" data-testid="agent-template-confirming">
            Requested. The agent does it within 2 minutes.
          </p>
        ) : view.canConfirm && (view.unconfirmed.length || view.changedSince.length || view.failed.length) ? (
          <div className="mt-3 space-y-2" data-testid="agent-template-actions">
            {view.unconfirmed.length ? (
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" onClick={() => void rerun("confirm")} disabled={busy || !onRerun} data-testid="agent-template-confirm">
                  {view.unconfirmed.length === 1 ? "Confirm this setting" : `Confirm these ${view.unconfirmed.length} settings`}
                </Button>
                <span className="text-[12.5px] text-ink-2">The agent then makes exactly {view.unconfirmed.length === 1 ? "this change" : "these changes"}, and no others.</span>
              </div>
            ) : null}
            {view.changedSince.length ? (
              <p className="text-[12.5px] text-ink-2">
                {view.changedSince.length === 1 ? "1 setting differs" : `${view.changedSince.length} settings differ`} from what the template set. If that wasn’t
                intended:{" "}
                <button type="button" onClick={() => void rerun("set-again")} disabled={busy || !onRerun} className="font-medium text-ink underline underline-offset-[3px] disabled:opacity-60" data-testid="agent-template-set-again">
                  Set it again
                </button>
              </p>
            ) : null}
            {view.failed.length ? (
              <div className="flex flex-wrap items-center gap-3">
                <Button size="sm" variant="outline" onClick={() => void rerun("try-again")} disabled={busy || !onRerun} data-testid="agent-template-try-again">
                  Try again
                </Button>
                <span className="text-[12.5px] text-ink-2">The agent runs {view.failed.length === 1 ? "the failed step" : `the ${view.failed.length} failed steps`} once more.</span>
              </div>
            ) : null}
            {view.repair && repairHref ? (
              <div className="flex flex-wrap items-center gap-3" data-testid="agent-template-repair">
                <Button asChild size="sm" variant="outline">
                  {/* A plain link: the Doctor tab is chosen by the address, and reads the step from it. */}
                  <a href={repairHref(view.repair.step)} data-testid="agent-template-repair-link">
                    <Stethoscope size={14} />
                    Let Doctor fix this step
                  </a>
                </Button>
                <span className="min-w-0 flex-1 basis-56 text-[12.5px] text-ink-2">
                  A coding agent repairs “{view.repair.title}” on this agent with root access. You choose how it is paid for and confirm with a code first.
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
        {view.repaired.length ? (
          <p className="mt-3 max-w-[70ch] text-[13px] text-ink-2" data-testid="agent-template-repaired">
            <span className="text-ink">Repaired on this agent.</span> Doctor changed {view.repaired.length === 1 ? `the step ${stepTitle(view, view.repaired[0]!)}` : `${view.repaired.length} steps`}, so {view.repaired.length === 1 ? "its script differs" : "their scripts differ"} from the template. Other agents with this
            template keep the original scripts. Applying the template again restores them here.
          </p>
        ) : null}

        {view.todo.length ? (
          <div className="mt-4 border-t border-line pt-4" data-testid="agent-template-todo">
            <h3 className="text-[13px] font-semibold text-ink">{todoHeading(view.todo)}</h3>
            <TemplateTodoList items={view.todo} canMark={view.canMark} onMark={onMark} />
          </div>
        ) : null}

        {check}
        <TemplateApplyPanel view={view} actions={applyActions} className="mt-4" codeDialogPhase={codeDialogPhase} />
        {captureFor ? <TemplateCapturePanel capture={view.capture} vmId={captureFor.vmId} agentName={captureFor.agentName} actions={captureFor.actions} className="mt-4" /> : null}
      </Card>
    </Sec>
  );
}

/** The agent has something under way that the next answer will change: asked steps, a preview, an apply. */
/** How long the code dialog waits for the firewall's answer before it says so. */
const CODE_ANSWER_MS = 45_000;

/**
 * What a fresh read of the card means to a code that was just sent: the firewall has not answered
 * (`wait`), it took the code and the apply is on its way (`applied`), or why not.
 */
export function codeVerdict(view: AgentTemplateView, attemptsBefore: number | null, waitedMs: number): "wait" | "applied" | CodeConfirmError {
  const apply = view.apply;
  if (apply?.codeError) return new CodeConfirmError(apply.codeError, true);
  const code = apply?.phase === "code" ? apply.code : null;
  // No code is waiting any more and nothing went wrong: the apply was handed to the agent (or it is already done).
  if (!code) return "applied";
  if (!code.checking && attemptsBefore !== null && code.attemptsLeft !== null && code.attemptsLeft < attemptsBefore) return new CodeConfirmError(`Wrong code. ${code.attemptsLeft} ${code.attemptsLeft === 1 ? "try" : "tries"} left.`);
  if (waitedMs > CODE_ANSWER_MS) return new CodeConfirmError("Your firewall hasn’t answered yet. Wait a moment, then try the code again.");
  return "wait";
}

const inFlight = (view: AgentTemplateView | null) => !!view && (view.capture?.state === "asked" || view.confirming || view.apply?.phase === "previewing" || view.apply?.phase === "code" || view.apply?.phase === "applying" || view.apply?.rechecking === true || (view.state === "waiting" && !!view.template));

/** The card on a live page: it asks again every five seconds while the agent has not reported. */
export function AgentTemplateSection({
  vmId,
  agentName,
  initial,
  live = true,
  className,
  onView,
}: {
  vmId: string;
  /** The agent's name, for the Save as template dialog. */
  agentName?: string;
  initial: AgentTemplateView | null;
  /** Demo pages pass false so nothing calls the RPC. */
  live?: boolean;
  className?: string;
  /** Each view the section shows, so the page's Template tab can flag a failed step. */
  onView?: (view: AgentTemplateView | null) => void;
}) {
  const polled = useAgentTemplate({ vmId, initial, enabled: live && !!initial && (!!initial.template || initial.choices.length > 0 || initial.bundles.length > 0), load: (input) => orpc.templates.forAgent(input) });
  // After a button the agent takes up to two minutes; ask again until it has answered.
  const [confirmed, setConfirmed] = useState<AgentTemplateView | null>(null);
  // The answer to a button is shown at once, and gives way to the next thing the poll learns, so
  // marking an item while the template is still being applied does not freeze the step list.
  const [polledAtAnswer, setPolledAtAnswer] = useState<AgentTemplateView | null>(null);
  const answered = (next: AgentTemplateView) => {
    setPolledAtAnswer(polled);
    setConfirmed(next);
  };
  const waiting = inFlight(confirmed);
  const view = confirmed && (polled === polledAtAnswer || waiting) ? confirmed : polled;
  const onViewRef = useRef(onView);
  useEffect(() => {
    onViewRef.current = onView;
  });
  useEffect(() => {
    onViewRef.current?.(view);
  }, [view]);
  useEffect(() => {
    if (!live || !waiting) return;
    const timer = setInterval(() => void orpc.templates.forAgent({ vmId }).then(setConfirmed, () => undefined), 5_000);
    return () => clearInterval(timer);
  }, [live, waiting, vmId]);
  const zone = () => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
      return undefined;
    }
  };
  return (
    <AgentTemplateCard
      view={view}
      className={className}
      check={live && view?.template && view.state !== "waiting" ? <TemplateCheckSection vmId={vmId} agentName={agentName} appliedAt={view.appliedAt} className="mt-4" /> : undefined}
      repairHref={(step) => `/dashboard/agents/${encodeURIComponent(vmId)}?repair=${encodeURIComponent(step)}#doctor`}
      onRerun={live ? async (what) => answered(await orpc.templates.rerunForAgent({ vmId, what })) : undefined}
      onMark={live ? async (todoId, done) => answered(await orpc.templates.markTodo({ vmId, todoId, done })) : undefined}
      captureFor={{
        vmId,
        agentName: agentName ?? "this agent",
        actions: live ? { onStart: async (replace) => answered(await orpc.templates.capture.start({ vmId, replace })), onDiscard: async () => answered(await orpc.templates.capture.discard({ vmId })) } : undefined,
      }}
      applyActions={
        live
          ? {
              onPreview: async (template) => answered(await orpc.templates.previewForAgent({ vmId, template, timeZone: zone() })),
              onCancel: async () => answered(await orpc.templates.cancelRequest({ vmId })),
              onApply: async (requestId) => answered(await orpc.templates.applyToAgent({ vmId, requestId, timeZone: zone() })),
              onCancelCode: async () => answered(await orpc.templates.cancelCode({ vmId })),
              onConfirmCode: async (code, onApplying) => {
                const before = view?.apply?.code?.attemptsLeft ?? null;
                answered(await orpc.templates.confirmCode({ vmId, code }));
                // The firewall checks the code; ask until it has answered.
                for (const started = Date.now(); ; ) {
                  await new Promise((resolve) => setTimeout(resolve, 1500));
                  const next = await orpc.templates.forAgent({ vmId });
                  const verdict = codeVerdict(next, before, Date.now() - started);
                  if (verdict === "wait") continue;
                  if (verdict === "applied") onApplying();
                  answered(next);
                  if (verdict === "applied") return;
                  throw verdict;
                }
              },
              onReview: async () => void (await openInNewTab(() => orpc.vm.openAgentFiles({ id: vmId }), "Couldn’t open the agent’s files. Try again.")),
              onRecheck: async () => answered(await orpc.templates.recheckPreview({ vmId })),
              loadOrgFiles: (id) => orpc.templates.org.get({ id }),
            }
          : undefined
      }
    />
  );
}
