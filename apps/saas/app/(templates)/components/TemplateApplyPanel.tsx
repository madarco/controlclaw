"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, CircleDashed, Clock, ExternalLink, HelpCircle, Loader2, Lock } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ConfirmCodeDialog, type CodeSubmit } from "@/app/(channels)/components/ChannelDialogs";
import type { CodeDialogPhase } from "@/app/(channels)/lib/code-dialog";
import { APPLY_CODE_NOTE, type AgentTemplateView, type TemplateApplyView, type TemplatePreviewStep } from "../lib/template-run.schema";
import type { OrgTemplateFile } from "../lib/org-templates.schema";
import { OrgTemplateNotice } from "./OrgTemplateNotice";

/**
 * Applying a template to an agent that already runs (docs/features/agent-templates.md): pick one,
 * see what it would change, confirm once. On an agent that asks for one, the confirm is a code sent
 * over the organization's chat channel, typed into the same dialog every other code is.
 * Lives at the foot of the agent's Template card, for owners and admins. Everything shown comes
 * from the view; the panel keeps only the choice being made.
 */

export type ApplyActions = {
  onPreview: (template: string) => Promise<void>;
  onCancel: () => Promise<void>;
  onApply: (requestId: string) => Promise<void>;
  /** Sends the code the person typed; settles when the firewall has answered (`ConfirmCodeDialog`'s contract). */
  onConfirmCode?: CodeSubmit;
  /** Drops the code that is waiting, or the reason the last one did not go through. The preview stays. */
  onCancelCode?: () => Promise<void>;
  /** Opens the agent's own Files page in a new tab, where each kept file is shown next to the template's text. */
  onReview?: () => Promise<void>;
  /** Asks the agent again when the kept files were last written, after the person comes back from that tab. */
  onRecheck?: () => Promise<void>;
  /** The files of one of the organization's own templates, so its scripts can be read in the preview. */
  loadOrgFiles?: (templateId: string) => Promise<{ hash: string; files: OrgTemplateFile[] }>;
};

/** How soon after one look at the kept files another is asked for by itself. */
const RECHECK_GAP_MS = 30_000;

const BLOCKED: Record<NonNullable<AgentTemplateView["applyBlocked"]>, string> = {
  "old-software": "To apply a template to this agent, update it first: press Update under Software.",
  "not-running": "Start the agent to apply a template.",
  busy: "The agent is applying a template. You can apply another when it finishes.",
};

const CHANGE: Record<TemplatePreviewStep["change"], { icon: typeof Check; box: string; text: string }> = {
  change: { icon: ArrowRight, box: "bg-brand-soft text-brand-soft-fg", text: "text-ink" },
  none: { icon: Check, box: "bg-bg-2 text-ink-2", text: "text-ink-2" },
  kept: { icon: Lock, box: "bg-bg-2 text-ink-2", text: "text-ink-2" },
  later: { icon: Clock, box: "bg-bg-2 text-ink-2", text: "text-ink-2" },
  unknown: { icon: HelpCircle, box: "bg-ask-soft text-ask-fg", text: "text-ink" },
};

/** "3 of 9 steps would change", "Nothing would change", and how many steps could not be checked. */
export function previewHeading(apply: TemplateApplyView): string {
  const unknown = apply.unknown ? `${apply.unknown} ${apply.unknown === 1 ? "step" : "steps"} could not be checked` : "";
  if (!apply.wouldChange) return unknown || "Nothing would change";
  const change = `${apply.wouldChange} of ${apply.steps.length} ${apply.steps.length === 1 ? "step" : "steps"} would change`;
  return unknown ? `${change}, ${unknown}` : change;
}

function PreviewSteps({ steps, review }: { steps: TemplatePreviewStep[]; /** Shown under each kept file when the agent’s Files page can show it next to the template’s text. */ review?: React.ReactNode }) {
  return (
    <ul className="mt-3 space-y-2.5" data-testid="template-preview-steps">
      {steps.map((step) => {
        const look = CHANGE[step.change];
        const Icon = look.icon;
        return (
          <li key={step.id} className="flex items-start gap-2.5" data-testid="template-preview-step" data-change={step.change}>
            <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full", look.box)} aria-hidden>
              <Icon size={13} />
            </span>
            <span className="min-w-0 flex-1 pt-[2px]">
              <span className={cn("block text-[13px] [overflow-wrap:anywhere]", look.text)}>{step.title}</span>
              <span className={cn("block text-[12.5px] [overflow-wrap:anywhere]", step.change === "change" ? "font-medium text-brand-soft-fg" : "text-ink-2")}>
                {step.says}
                {step.optional && step.change === "change" ? ". The agent works without it if this fails" : ""}
              </span>
              {step.mcp ? (
                <span className="mt-1 block text-[12.5px] text-ink-2 [overflow-wrap:anywhere]" data-testid="template-preview-mcp" data-runs-command={"runs" in step.mcp}>
                  {"managed" in step.mcp ? (
                    <>
                      Your organization’s MCP server <code className="font-mono text-[12px] text-ink">{step.mcp.managed}</code>, from Integrations: the firewall provides it and handles sign-in
                    </>
                  ) : (
                    <>
                      {"runs" in step.mcp ? <span className="font-medium text-ask-fg">Runs this command on the agent, as the agent’s own user: </span> : "The agent sends requests to "}
                      <code className="font-mono text-[12px] text-ink">{"runs" in step.mcp ? step.mcp.runs : step.mcp.address}</code>
                    </>
                  )}
                </span>
              ) : null}
              {step.change === "kept" && step.reviewable && review ? <span className="mt-1.5 block">{review}</span> : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const NOT_BUSY = { busy: false, error: null, note: null };

export function TemplateApplyPanel({ view, actions, className, codeDialogPhase }: { view: AgentTemplateView; actions?: ApplyActions; className?: string; /** Demo pages only: the code dialog’s state. */ codeDialogPhase?: CodeDialogPhase }) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apply = view.apply;
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await what();
      setOpen(false);
    } catch (e) {
      setError(e instanceof Error && e.message && e.message.length < 200 ? e.message : "That didn’t work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  // After the person went to the agent's Files page: when they come back to this tab, the agent is
  // asked once whether the kept files were edited. Confirm does not depend on the answer.
  // Every return while the preview is shown, not only the first: someone goes back and forth. Not
  // more often than every half minute, and the server gives a preview only a few looks.
  const went = useRef(false);
  const lookedAt = useRef(0);
  const recheck = actions?.onRecheck;
  const lookAgain = () => {
    if (!recheck) return;
    lookedAt.current = Date.now();
    void recheck().catch(() => undefined);
  };
  useEffect(() => {
    if (!recheck) return;
    const back = () => {
      if (document.visibilityState !== "visible" || !went.current || Date.now() - lookedAt.current < RECHECK_GAP_MS) return;
      lookAgain();
    };
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
    // `lookAgain` closes over `recheck` only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recheck]);
  const review = async () => {
    went.current = true;
    await actions?.onReview?.();
  };

  // Members see nothing here; an owner or admin who cannot apply now is told why.
  if (!view.choices.length) return null;
  const frame = cn("border-t border-line pt-4", className);
  // Said only where the organization has bundles: everywhere else the button is as it always was.
  const openLabel = view.choices.some((c) => c.bundle) ? "Apply a template or a bundle" : "Apply a template";

  if (apply?.phase === "applying")
    return (
      <div className={frame} data-testid="template-apply-panel" data-phase="applying">
        <p className="flex items-start gap-2 text-[13px] text-ink-2">
          <Loader2 size={14} className="mt-[3px] shrink-0 animate-spin" />
          <span>
            Asked the agent to apply {apply.template.name}. This card updates when the agent reports back.
          </span>
        </p>
        {apply.noCode ? (
          <p className="mt-2 max-w-[70ch] rounded-lg border border-ask-border bg-ask-soft px-3 py-2 text-[12.5px] text-ask-fg" data-testid="template-apply-no-code">
            {apply.noCode === "nobody" ? (
              <>
                No confirmation code was sent: nobody receives codes on a chat channel yet. Add someone on the{" "}
                <Link href="/dashboard/firewall" className="font-medium underline underline-offset-[3px]">
                  Firewall page
                </Link>{" "}
                and the next apply asks for one.
              </>
            ) : (
              "No confirmation code was sent: this agent’s software doesn’t support codes yet. Press Update under Software and the next apply asks for one."
            )}
          </p>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <Button size="sm" variant="ghost" onClick={() => void act(() => actions!.onCancel())} disabled={busy || !actions} data-testid="template-apply-cancel">
            Cancel this apply
          </Button>
          <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">Changes the agent already made stay in place.</span>
        </div>
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
      </div>
    );

  if (apply?.phase === "not-applied" && !open)
    return (
      <div className={frame} data-testid="template-apply-panel" data-phase="not-applied">
        <p className="max-w-[70ch] text-[13px] text-ink-2">
          {apply.reason === "no-code"
            ? `${apply.template.name} wasn’t applied: this agent needs a confirmation code and none was entered. The agent keeps what it had. Preview it again, then apply.`
            : `${apply.template.name} wasn’t applied: the agent didn’t report back in time. The agent keeps what it had. Check that it’s running, then apply again.`}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setOpen(true)} disabled={!view.canApply} data-testid="template-apply-open">
            {openLabel}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void act(() => actions!.onCancel())} disabled={busy || !actions} data-testid="template-apply-cancel">
            Dismiss
          </Button>
        </div>
        {view.applyBlocked ? <p className="mt-2 text-[12.5px] text-ink-2">{BLOCKED[view.applyBlocked]}</p> : null}
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
      </div>
    );

  if (apply?.phase === "previewing")
    return (
      <div className={frame} data-testid="template-apply-panel" data-phase="previewing">
        <p className="flex items-start gap-2 text-[13px] text-ink-2">
          <Loader2 size={14} className="mt-[3px] shrink-0 animate-spin" />
          <span>Asked the agent what {apply.template.name} would change. Nothing changes until you confirm.</span>
        </p>
        <Button size="sm" variant="ghost" className="mt-2" onClick={() => void act(() => actions!.onCancel())} disabled={busy || !actions} data-testid="template-apply-cancel">
          Cancel
        </Button>
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
      </div>
    );

  if (apply?.phase === "unavailable")
    return (
      <div className={frame} data-testid="template-apply-panel" data-phase="unavailable">
        <p className="max-w-[70ch] text-[13px] text-ink-2">
          {apply.reason === "no-such-template"
            ? apply.org
              ? `The agent couldn’t get the files of ${apply.template.name}. The template may have been deleted since. Nothing was changed.`
              : `This agent’s release doesn’t have ${apply.template.name}. Update the agent under Software, then ask again.`
            : apply.reason === "no-answer"
              ? `The agent didn’t respond about ${apply.template.name}. Check that it’s running, then ask again. Nothing was changed.`
              : `The agent couldn’t say what ${apply.template.name} would change. Its Logs page has the details.`}
        </p>
        <Button size="sm" variant="outline" className="mt-2" onClick={() => void act(() => actions!.onCancel())} disabled={busy || !actions} data-testid="template-apply-cancel">
          Close
        </Button>
      </div>
    );

  if (apply?.phase === "previewed" || apply?.phase === "code") {
    const left = apply.todo.filter((item) => !item.done);
    const code = apply.code;
    return (
      <div className={frame} data-testid="template-apply-panel" data-phase={apply.phase}>
        <h3 className="text-[13px] font-semibold text-ink [overflow-wrap:anywhere]" data-testid="template-preview-heading">
          {apply.template.name}: {previewHeading(apply)}
        </h3>
        <p className="mt-1 max-w-[70ch] text-[12.5px] text-ink-2">
          {apply.bundle ? "A bundle adds to the agent: its template stays as it is. " : ""}Applying adds and corrects. It removes nothing the agent has now, and keeps files the agent writes itself.
        </p>
        <PreviewSteps
          steps={apply.steps}
          review={
            apply.review && actions?.onReview ? (
              <Button size="sm" variant="outline" className="h-7 gap-1.5 px-2.5 text-[12.5px]" onClick={() => void review()} data-testid="template-review-on-agent">
                Review and edit on the agent
                <ExternalLink size={12} />
              </Button>
            ) : null
          }
        />
        {apply.review && actions?.onReview ? (
          <p className="mt-3 max-w-[70ch] text-[12.5px] text-ink-2" data-testid="template-review-note">
            {apply.rechecking ? (
              <span className="flex items-start gap-2">
                <Loader2 size={13} className="mt-[3px] shrink-0 animate-spin" />
                <span>Asking the agent whether these files were edited…</span>
              </span>
            ) : (
              <>
                The button opens the agent’s Files page in a new tab, with the template’s text next to the agent’s. Edits you save there go from your browser to the agent, not through
                ControlClaw. Applying doesn’t wait for your edits and never overwrites these files, so you can edit them before or after.
                {apply.canRecheck && actions.onRecheck ? (
                  <>
                    {" "}
                    <button type="button" className="font-medium text-ink underline underline-offset-[3px]" onClick={lookAgain} data-testid="template-review-check-again">
                      Check again
                    </button>{" "}
                    whether they were edited.
                  </>
                ) : null}
              </>
            )}
          </p>
        ) : null}
        {apply.org ? <OrgTemplateNotice className="mt-4" runs={apply.org} load={actions?.loadOrgFiles ? () => actions.loadOrgFiles!(apply.template.id) : undefined} /> : null}
        {left.length ? (
          <div className="mt-4" data-testid="template-preview-todo">
            <h4 className="text-[12.5px] font-semibold text-ink">Still to do afterwards</h4>
            <ul className="mt-1.5 space-y-1.5">
              {left.map((item) => (
                <li key={item.id} className="flex items-start gap-2 text-[12.5px] text-ink-2">
                  <CircleDashed size={13} className="mt-[3px] shrink-0" aria-hidden />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    <span className="text-ink">{item.label}</span>
                    {item.why ? ` · ${item.why}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {apply.codeError ? (
          <div className="mt-4 flex flex-wrap items-start gap-x-3 gap-y-1 rounded-lg border border-block-border bg-block-soft px-3 py-2 text-[12.5px] text-block-fg" role="alert" data-testid="template-apply-code-error">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">Not applied. {apply.codeError}</span>
            {actions?.onCancelCode ? (
              <button type="button" className="shrink-0 font-medium underline underline-offset-[3px]" onClick={() => void act(() => actions.onCancelCode!())} disabled={busy}>
                Dismiss
              </button>
            ) : null}
          </div>
        ) : null}
        {code ? (
          <div className="mt-4" data-testid="template-apply-code" data-state={code.state}>
            <p className="flex items-start gap-2 text-[13px] text-ink-2">
              <Loader2 size={14} className="mt-[3px] shrink-0 animate-spin" />
              <span>
                {code.state === "sending"
                  ? "Asking your firewall to send you a confirmation code. Nothing is applied until you enter it."
                  : "Waiting for the confirmation code. Nothing is applied until you enter it."}
              </span>
            </p>
            <Button size="sm" variant="ghost" className="mt-2" onClick={() => void act(() => (actions!.onCancelCode ?? actions!.onCancel)())} disabled={busy || !actions} data-testid="template-apply-code-cancel">
              Cancel
            </Button>
          </div>
        ) : (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {apply.worthApplying ? (
              <Button size="sm" onClick={() => void act(() => actions!.onApply(apply.requestId))} disabled={busy || !actions || !view.canApply} data-testid="template-apply-confirm">
                {apply.bundle ? "Apply this bundle" : "Apply this template"}
              </Button>
            ) : null}
            <Button size="sm" variant={apply.worthApplying ? "ghost" : "outline"} onClick={() => void act(() => actions!.onCancel())} disabled={busy || !actions} data-testid="template-apply-cancel">
              {apply.worthApplying ? "Cancel" : "Close"}
            </Button>
          </div>
        )}
        {apply.worthApplying && !code ? (
          <p className="mt-2 max-w-[70ch] text-[12.5px] text-ink-2" data-testid="template-apply-confirm-note">
            {view.codeHow ? APPLY_CODE_NOTE[view.codeHow] : "This is your one confirmation: the agent makes exactly these changes."}
          </p>
        ) : null}
        {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
        <ConfirmCodeDialog
          change={code?.state === "waiting" ? { id: code.id, summary: code.summary ?? `Apply ${apply.template.name}`, sentVia: code.sentVia, expiresAt: code.expiresAt, attemptsLeft: code.attemptsLeft } : null}
          state={NOT_BUSY}
          onSubmit={actions?.onConfirmCode ?? (() => undefined)}
          onCancel={() => void act(() => (actions?.onCancelCode ?? (async () => undefined))())}
          initialPhase={codeDialogPhase}
        />
      </div>
    );
  }

  if (!open)
    return (
      <div className={cn(frame, "flex flex-wrap items-center gap-x-3 gap-y-2")} data-testid="template-apply-panel" data-phase="idle">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)} disabled={!view.canApply} data-testid="template-apply-open">
          {openLabel}
        </Button>
        {view.applyBlocked ? <span className="min-w-0 flex-1 text-[12.5px] text-ink-2">{BLOCKED[view.applyBlocked]}</span> : null}
      </div>
    );
  const own = view.choices.filter((c) => c.org);
  const picked = view.choices.find((c) => c.id === choice) ?? null;

  return (
    <div className={frame} data-testid="template-apply-panel" data-phase="choosing">
      <h3 className="text-[13px] font-semibold text-ink">{openLabel}</h3>
      <p className="mt-1 max-w-[70ch] text-[12.5px] text-ink-2">Pick one to see what it would change on this agent. Nothing changes yet.</p>
      <div role="radiogroup" aria-label="Template" className="mt-3 grid gap-2 sm:grid-cols-2">
        {[...view.choices.filter((c) => !c.org), ...own.filter((c) => !c.bundle), ...own.filter((c) => c.bundle)].map((c) => {
          const on = choice === c.id;
          return (
            <button
              key={c.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => setChoice(c.id)}
              className={cn("rounded-lg border px-3 py-2 text-left transition-colors", on ? "border-brand bg-brand-soft" : "border-line hover:bg-bg-2")}
              data-testid={`template-apply-choice-${c.id}`}
            >
              <span className="block text-[13px] font-medium text-ink [overflow-wrap:anywhere]">
                {c.name}
                {view.template?.id === c.id ? <span className="font-normal text-ink-2"> · the one it has</span> : null}
                {view.bundles.some((b) => b.id === c.id) ? <span className="font-normal text-ink-2"> · applied to this agent</span> : null}
              </span>
              <span className="block text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{c.bundle ? `Bundle · adds to the agent, its template stays · ${c.sub}` : c.org ? `Your organization’s · ${c.sub}` : c.sub}</span>
            </button>
          );
        })}
      </div>
      {view.orgNeedsUpdate ? (
        <p className="mt-2 text-[12.5px] text-ink-2" data-testid="template-apply-org-needs-update">
          Some of your organization’s templates are hidden because this agent’s software can’t apply them yet. Press Update under Software first.
        </p>
      ) : null}
      {picked?.org ? (
        // Before the preview and not only in it: the preview already runs each step's checking script.
        <OrgTemplateNotice
          key={picked.id}
          className="mt-3"
          runs={picked.org}
          before={view.asksCode ? (view.codeHow === "nobody" ? "you go on. The agent runs none of its scripts before you press Apply" : "you go on. The agent runs none of its scripts before you confirm with a code") : "you go on: seeing what would change already runs the checking scripts"}
          load={actions?.loadOrgFiles ? () => actions.loadOrgFiles!(picked.id) : undefined}
        />
      ) : null}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void act(() => actions!.onPreview(choice!))} disabled={busy || !choice || !actions} data-testid="template-apply-preview">
          See what would change
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>
          Cancel
        </Button>
      </div>
      {error ? <p className="mt-2 text-[12.5px] text-block-fg">{error}</p> : null}
    </div>
  );
}
