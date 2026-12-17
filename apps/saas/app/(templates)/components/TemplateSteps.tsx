"use client";

import { Check, CircleDashed, Loader2, Minus, UserCheck, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { systemTemplate, templateName, type SystemTemplate } from "../lib/system-templates";
import { NO_APPLY, type AgentTemplateView, type TemplateViewStep } from "../lib/template-run.schema";

/**
 * The steps of an agent's template with what the agent reported for each (docs/features/agent-templates.md).
 * Presentational: it draws an `AgentTemplateView` and calls nothing. Used by the create dialog's
 * checklist and by the Template card on an agent's page.
 */

export type TemplateStepTone = "done" | "failed" | "confirm" | "waiting" | "skipped";

/** A step's status as a tone and the words shown next to its title. */
export function templateStepState(step: Pick<TemplateViewStep, "status" | "message">, /** A step of a bundle: it has no button of its own on the card. */ bundle = false): { tone: TemplateStepTone; label: string } {
  switch (step.status) {
    case "ok":
    case "changed":
      return { tone: "done", label: "Done" };
    case "failed":
      // A job that is there and cannot deliver did not fail to apply: it does not hold, and the message says why.
      if (step.message?.includes("has no conversation to deliver to")) return { tone: "failed", label: `Does not hold: ${step.message}` };
      return { tone: "failed", label: step.message ? `Failed: ${step.message}` : "Failed" };
    case "changed-since":
      return { tone: "confirm", label: bundle ? "Changed since the bundle set it" : "Changed since the template set it" };
    case "unchecked":
      return { tone: "skipped", label: "Couldn’t be checked" };
    case "not-yet":
      return { tone: "skipped", label: "No mailbox yet" };
    case "unconfirmed":
      return { tone: "confirm", label: bundle ? "Not set: apply the bundle again" : "An owner has to confirm" };
    case "would-change":
      return { tone: "waiting", label: "Not applied yet" };
    case "not-run":
      return { tone: "skipped", label: "Not run" };
    default:
      return { tone: "waiting", label: "Waiting" };
  }
}

/**
 * Nothing more will be reported for this view, so there is no reason to ask again. A step that
 * could not be checked is asked about again: the page never waits for the firewall, so its answer
 * arrives a few seconds after the first look.
 */
export function templateSettled(view: AgentTemplateView | null): boolean {
  if (view?.apply?.phase === "previewing" || view?.apply?.phase === "applying" || view?.apply?.rechecking || view?.capture?.state === "asked") return false;
  return !!view && view.state !== "waiting" && !view.steps.some((s) => s.status === "unchecked");
}

/**
 * What to show before the agent has reported anything: the template's own steps, all waiting.
 * Null for a template with no steps, which has nothing to list.
 */
export function waitingTemplateView(templateId: string | null | undefined, note?: string | null, own?: { name: string; template: SystemTemplate } | null): AgentTemplateView | null {
  // One of the organization's own templates is not in the release's list: the caller has it.
  const template = own?.template ?? systemTemplate(templateId);
  if (!templateId || !template?.steps.length) return null;
  return {
    template: { id: templateId, name: own?.name ?? templateName(templateId) ?? templateId },
    note: note?.trim() || null,
    state: "waiting",
    reason: null,
    unconfirmed: [],
    repair: null,
    repaired: [],
    canConfirm: false,
    confirming: false, rerunFilesGone: null,
    canMark: false,
    changedSince: [],
    failed: [],
    timeZone: null,
    ...NO_APPLY,
    steps: template.steps.map((s) => ({ id: s.id, title: s.title ?? s.id, kind: s.kind, status: "waiting", message: null })),
    todo: [],
    verify: null,
    appliedAt: null,
  };
}

const ICON_BOX: Record<TemplateStepTone, string> = {
  done: "bg-allow-soft text-allow-fg",
  failed: "bg-block-soft text-block-fg",
  confirm: "bg-ask-soft text-ask-fg",
  waiting: "bg-bg-2 text-ink-2",
  skipped: "bg-bg-2 text-ink-2",
};

const LABEL_TONE: Record<TemplateStepTone, string> = {
  done: "text-allow-fg",
  failed: "text-block-fg",
  confirm: "text-ask-fg",
  waiting: "text-ink-2",
  skipped: "text-ink-2",
};

function StepIcon({ tone, spinning }: { tone: TemplateStepTone; spinning: boolean }) {
  if (spinning) return <Loader2 size={13} className="animate-spin" />;
  if (tone === "done") return <Check size={13} strokeWidth={3} />;
  if (tone === "failed") return <X size={13} strokeWidth={3} />;
  if (tone === "confirm") return <UserCheck size={13} />;
  if (tone === "skipped") return <Minus size={13} />;
  return <CircleDashed size={13} />;
}

export function TemplateSteps({
  view,
  running = false,
  bundle = false,
  className,
}: {
  /** These are a bundle's steps: a settings step that is not set is said in the bundle's words. */
  bundle?: boolean;
  /** The card's view, or the steps of a bundle applied beside the template. */
  view: Pick<AgentTemplateView, "steps" | "state">;
  /** The agent is applying the template now: the first waiting step shows a spinner. */
  running?: boolean;
  className?: string;
}) {
  if (!view.steps.length) return null;
  const current = running && view.state === "waiting" ? view.steps.findIndex((s) => s.status === "waiting") : -1;
  return (
    <ul className={cn("space-y-2.5", className)} data-testid="template-steps" data-state={view.state}>
      {view.steps.map((step, i) => {
        const { tone, label } = templateStepState(step, bundle);
        return (
          <li key={step.id} className="flex items-start gap-2.5" data-testid="template-step" data-status={step.status}>
            <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full", ICON_BOX[tone])}>
              <StepIcon tone={tone} spinning={i === current} />
            </span>
            {/* The status goes under the title when the two do not fit on one line. */}
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-0.5 pt-[2px]">
              <span className={cn("min-w-[9rem] flex-1 text-[13px] [overflow-wrap:anywhere]", tone === "waiting" || tone === "skipped" ? "text-ink-2" : "text-ink")}>
                {step.title}
              </span>
              <span className={cn("text-[12px] font-medium", LABEL_TONE[tone])}>{label}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const POLL_MS = 5000;

/**
 * Asks how the template is going every five seconds until the agent has reported (or cannot).
 * The template is applied after the agent is running, so this outlives the provisioning poll.
 */
export function useAgentTemplate({
  vmId,
  initial = null,
  enabled = true,
  load,
}: {
  /** Null until the agent exists; nothing is asked before that. */
  vmId: string | null | undefined;
  initial?: AgentTemplateView | null;
  enabled?: boolean;
  load: (input: { vmId: string }) => Promise<AgentTemplateView>;
}): AgentTemplateView | null {
  // Kept with the agent it is about, so an answer for one agent is never shown for the next.
  const [got, setGot] = useState<{ vmId: string; view: AgentTemplateView } | null>(null);
  const view = got && got.vmId === vmId ? got.view : initial;
  // Callers pass an inline function; its identity must not restart the poll.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const settled = templateSettled(view);

  useEffect(() => {
    if (!enabled || !vmId || settled) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await loadRef.current({ vmId });
        if (!cancelled) setGot({ vmId, view: next });
      } catch {
        /* transient: keep asking */
      }
    };
    void poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [enabled, vmId, settled]);

  return view;
}
