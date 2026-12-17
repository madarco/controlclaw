"use client";

import { TemplateTodoList, todoHeading } from "@/app/(templates)/components/TemplateTodoList";
import { AlertCircle, Check, CheckCircle2, Cpu, Globe, Plug, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { TemplateSteps } from "@/app/(templates)/components/TemplateSteps";
import type { AgentTemplateView } from "@/app/(templates)/lib/template-run.schema";

/**
 * Provisioning checklist shown inside the create-agent modal while the box boots. Mirrors the
 * onboarding provisioning screen (`app/(auth)/onboarding/provisioning/page.tsx`) minus its
 * account-creation step: the checklist advances on a timer but HOLDS on the last item until the
 * caller's poll reports the VM is actually running.
 *
 * A template with steps is listed under the fixed items. The agent applies it after it is running,
 * so those rows are still waiting when everything above them is ticked.
 */

const PROV_STEPS = [
  { Icon: Cpu, label: "Provisioning a hardened OpenClaw runtime" },
  { Icon: ShieldCheck, label: "Applying the AI firewall and security rules" },
  { Icon: Plug, label: "Connecting your channels" },
  { Icon: Globe, label: "Starting the agent’s Chrome browser" },
  { Icon: CheckCircle2, label: "Finalizing & running health checks" },
];

/** Cloud-init + ansible-pull usually finish well inside this; past it, reassure rather than worry. */
const SLOW_AFTER_MS = 180_000;

export function ProvisioningProgress({
  status,
  errorMessage,
  template = null,
}: {
  /** Live `vm.status` from the caller's poll. */
  status: string;
  errorMessage?: string | null;
  /** The chosen template's steps and what the agent has reported so far. Null when it has none. */
  template?: AgentTemplateView | null;
}) {
  const done = status === "running";
  const failed = status === "error";
  const [idx, setIdx] = useState(0);
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (done) {
      setIdx(PROV_STEPS.length);
      return;
    }
    if (failed || idx >= PROV_STEPS.length - 1) return;
    const t = setTimeout(() => setIdx((i) => i + 1), idx === 0 ? 1600 : 1100);
    return () => clearTimeout(t);
  }, [idx, done, failed]);

  useEffect(() => {
    if (done || failed) return;
    const t = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => clearTimeout(t);
  }, [done, failed]);

  if (failed) {
    return (
      <div className="flex gap-3 rounded-xl border border-block/30 bg-block-soft px-4 py-[14px]">
        <AlertCircle size={18} className="mt-px shrink-0 text-block-fg" />
        <div className="text-[13px] text-ink-2">
          <strong className="text-ink">Provisioning failed.</strong> {errorMessage || "ControlClaw couldn’t create the agent’s machine."} Remove
          the agent and create it again.
        </div>
      </div>
    );
  }

  const pct = done ? 100 : Math.min(96, Math.round((idx / PROV_STEPS.length) * 100));

  return (
    <div className="space-y-4">
      <div className="h-1.5 overflow-hidden rounded-full bg-bg-2">
        <div className="h-full rounded-full bg-brand transition-[width] duration-500" style={{ width: `${pct}%` }} />
      </div>

      <ul className="space-y-2.5">
        {PROV_STEPS.map((step, i) => {
          const state = i < idx ? "done" : i === idx ? "active" : "todo";
          return (
            <li key={step.label} className="flex items-center gap-2.5">
              <span
                className={cn(
                  "grid h-6 w-6 shrink-0 place-items-center rounded-full transition-colors",
                  state === "done" && "bg-allow-soft text-allow-fg",
                  state === "active" && "bg-brand-soft text-brand-soft-fg",
                  state === "todo" && "bg-bg-2 text-ink-2",
                )}
              >
                {state === "done" ? <Check size={13} strokeWidth={3} /> : <step.Icon size={13} />}
              </span>
              <span className={cn("text-[13px]", state === "todo" ? "text-ink-2" : "text-ink")}>{step.label}</span>
              {state === "active" ? (
                <span className="ml-auto h-1.5 w-1.5 animate-pulse rounded-full bg-brand" aria-hidden />
              ) : null}
            </li>
          );
        })}
      </ul>

      <ProvisioningTemplateSteps view={template} running={done} />

      {slow ? (
        <p className="text-[12.5px] text-ink-2">
          Taking longer than usual. The first boot installs the agent’s software, which can take a few minutes. You
          can close this and follow it on the Agents page.
        </p>
      ) : null}
    </div>
  );
}

/** What each state of a template run says under its steps, while the person is still watching. */
const TEMPLATE_LINE: Record<AgentTemplateView["state"], string | null> = {
  none: null,
  waiting: null,
  applied: "The template is applied.",
  failed: "A step failed. The agent’s page shows which one.",
  unsupported: "This agent’s software is too old to apply templates. Update the agent to use them.",
};

/**
 * The template's steps under the checklist, and under "Your agent is live" once the box is up.
 * `running` is whether the agent is: before that every step waits and nothing spins.
 */
export function ProvisioningTemplateSteps({ view, running, className }: { view: AgentTemplateView | null; running: boolean; className?: string }) {
  if (!view?.template || !view.steps.length) return null;
  const line = view.state === "waiting" ? (running ? "The agent is applying its template. You can close this." : null) : TEMPLATE_LINE[view.state];
  return (
    <div className={cn("space-y-3 border-t border-line pt-4", className)} data-testid="provisioning-template">
      <h3 className="text-[12.5px] font-semibold text-ink-2 [overflow-wrap:anywhere]">
        Then, on the agent: <span className="text-ink">{view.template.name}</span>
      </h3>
      <TemplateSteps view={view} running={running} />
      {line ? (
        <p className={cn("text-[12.5px]", view.state === "failed" ? "text-block-fg" : "text-ink-2")} data-testid="provisioning-template-line">
          {line}
        </p>
      ) : null}
      {running && view.todo.length ? (
        <div className="border-t border-line pt-3" data-testid="provisioning-template-todo">
          <h3 className="text-[13px] font-semibold text-ink">{todoHeading(view.todo)}</h3>
          <TemplateTodoList items={view.todo} />
        </div>
      ) : null}
    </div>
  );
}
