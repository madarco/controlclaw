"use client";

import { ArrowRight, Check, CircleDashed, Cpu, CreditCard, Minus, ShieldCheck, UserCheck, X } from "lucide-react";
import { billingRules } from "@/lib/billing/rules";
import type { ProvisionHoldReason } from "@/lib/billing/types";
import { useEffect, useId, useState } from "react";
import { templateStepState, type TemplateStepTone } from "@/app/(templates)/components/TemplateSteps";
import { TemplateTodoList, todoHeading } from "@/app/(templates)/components/TemplateTodoList";
import type { AgentTemplateView } from "@/app/(templates)/lib/template-run.schema";
import type { OnboardingProvisioningProgress } from "../lib/onboarding.schema";

// Only the part of provisioning worth watching. The rest of the box — channels, the browser
// session, health checks — finishes on its own while the console tour runs, and the Agents page
// reports it live.
export const PROV_STEPS = [
  { Icon: UserCheck, label: "Creating your account & workspace" },
  { Icon: Cpu, label: "Provisioning a hardened OpenClaw runtime" },
  { Icon: ShieldCheck, label: "Applying the AI firewall & security rules" },
];

/**
 * The shield with its spinner. One square SVG draws the track and the arc around a shared centre,
 * so the ring is a true circle whatever size the shield is; only the arc's group rotates, about
 * its own centre (`transform-box: fill-box`). A failed setup stops the spin and shows no arc.
 */
export function ProvisioningShield({ spinning }: { spinning: boolean }) {
  const gradId = useId();
  return (
    <div className="ob-prov-shield">
      <svg className="ob-prov-ring" viewBox="0 0 136 136" aria-hidden="true">
        <circle className="track" cx="68" cy="68" r="64" />
        {spinning && (
          <g className="arc">
            <circle cx="68" cy="68" r="64" pathLength="100" strokeDasharray="26 74" />
          </g>
        )}
      </svg>
      <svg className="ob-prov-glyph" viewBox="0 0 120 132" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#fff" />
            <stop offset="100%" stopColor="oklch(0.96 0.03 265)" />
          </linearGradient>
        </defs>
        <path
          fill={`url(#${gradId})`}
          stroke="oklch(0.68 0.13 265)"
          strokeWidth="2.5"
          d="M60 5 L113 25 L113 66 C113 98 90 120 60 129 C30 120 7 98 7 66 L7 25 Z"
        />
        <path
          d="M44 56l12 12-12 12M64 80h14"
          stroke="oklch(0.52 0.18 265)"
          strokeWidth="4"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      </svg>
    </div>
  );
}

/** A template step's tone as this screen's row styles and icons. */
const TEMPLATE_ROW: Record<TemplateStepTone, { row: string; Icon: typeof Check }> = {
  done: { row: "done", Icon: Check },
  failed: { row: "failed", Icon: X },
  confirm: { row: "todo", Icon: UserCheck },
  waiting: { row: "todo", Icon: CircleDashed },
  skipped: { row: "todo", Icon: Minus },
};

/**
 * The chosen template's steps, under the fixed items. The agent applies them after it is running,
 * which is usually after this screen has handed over, so here they mostly wait.
 */
function TemplateRows({ view }: { view: AgentTemplateView }) {
  return (
    <div className="ob-prov-list" style={{ marginTop: 14 }} data-testid="onboarding-provisioning-template" data-state={view.state}>
      <div style={{ padding: "0 14px 2px", fontSize: 12.5, fontWeight: 600, color: "var(--muted-foreground)", overflowWrap: "anywhere" }}>
        Then, on the agent: <span style={{ color: "var(--foreground)" }}>{view.template?.name}</span>
      </div>
      {view.steps.map((step) => {
        const { tone, label } = templateStepState(step);
        const { row, Icon } = TEMPLATE_ROW[tone];
        return (
          <div key={step.id} className={"ob-prov-item " + row} style={{ gridTemplateColumns: "26px 1fr" }}>
            <span className="ob-prov-ico">
              <Icon size={15} strokeWidth={tone === "done" || tone === "failed" ? 2.6 : 2} />
            </span>
            <span className="ob-prov-label">
              {step.title}
              <span className="ob-prov-detail">{label.toLowerCase()}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Before anything is created for a new free trial: the card check has not come back from Stripe yet
 * (`checking`), or it refused the trial and the first invoice has to be paid (`payment`). Props only,
 * so /demo renders every state. The page polls and moves on by itself either way.
 */
export function OnboardingTrialHoldView({
  hold,
  invoice = null,
  slow = false,
}: {
  hold: { kind: "checking" } | { kind: "payment"; reason: ProvisionHoldReason; failed: boolean };
  /** The open invoice's amount, once read. Null: the button says "Pay now". */
  invoice?: { amountDueCents: number; currency: string } | null;
  /** The check has taken over a minute. */
  slow?: boolean;
}) {
  if (hold.kind === "checking") {
    return (
      <div className="ob-root ob-provision" data-testid="onboarding-card-check">
        <ProvisioningShield spinning />
        <h2 className="ob-prov-title">
          Checking <span className="serif">your card</span>
        </h2>
        <p className="ob-prov-sub">
          {slow
            ? "This is taking longer than usual. You can leave this page: your agent is created as soon as the check is done."
            : "Stripe is checking your card for the free trial. This usually takes a few seconds, and this page moves on by itself."}
        </p>
        <div className="ob-prov-foot">
          Nothing is charged now. To check the card we hold the plan’s price and release it at once. Some banks show it as pending for a few days.
        </div>
      </div>
    );
  }
  const reason = billingRules.holdReason({ kind: "payment_due", reason: hold.reason, failed: hold.failed });
  return (
    <div className="ob-root ob-provision" data-testid="onboarding-payment-due" data-reason={hold.reason} data-failed={hold.failed}>
      <ProvisioningShield spinning={false} />
      <h2 className="ob-prov-title">
        Pay to create <span className="serif">your agent</span>
      </h2>
      <p className="ob-prov-sub">{reason}</p>
      {hold.failed && hold.reason !== "unpaid" ? (
        <p className="ob-prov-sub" style={{ color: "var(--destructive)", marginTop: -6 }} data-testid="onboarding-payment-declined">
          Stripe tried the card and the payment didn’t go through. Try again with this card or another one.
        </p>
      ) : null}
      <a
        href="/api/payments/first-invoice"
        target="_blank"
        rel="noopener"
        className="btn btn-primary"
        style={{ height: 46, padding: "0 26px", fontSize: 15, marginTop: 8 }}
        data-testid="onboarding-pay-now"
      >
        <CreditCard size={16} /> {invoice ? `Pay ${billingRules.formatAmount(invoice.amountDueCents, invoice.currency)}` : "Pay now"}
      </a>
      <div className="ob-prov-foot">
        Stripe opens in a new tab, where you can pay with this card or another one. Your agent is created once the payment goes through, and this page moves on by itself.
      </div>
    </div>
  );
}

/** The provisioning checklist, driven only by props so /demo can render every state. */
export function OnboardingProvisioningView({
  progress,
  template = null,
}: {
  progress: OnboardingProvisioningProgress | null;
  /** The chosen template's steps and what the agent has reported. Null when it has none. */
  template?: AgentTemplateView | null;
}) {
  const failed = progress?.phase === "failed";
  const done = Math.min(progress?.done ?? 1, PROV_STEPS.length);
  // Hold the last item active rather than ticking everything off: the box is still installing, and
  // the handoff timer, not the checklist, is what ends this screen.
  const idx = failed ? done : Math.min(done, PROV_STEPS.length - 1);
  const pct = Math.min(96, Math.round((done / PROV_STEPS.length) * 100));

  return (
    <div className="ob-root ob-provision">
      <ProvisioningShield spinning={!failed} />

      <h2 className="ob-prov-title">
        {failed ? (
          <>
            Setup <span className="serif">failed</span>
          </>
        ) : (
          <>
            Provisioning <span className="serif">your agent</span>
          </>
        )}
      </h2>
      <p className="ob-prov-sub">
        {failed
          ? "ControlClaw couldn’t finish setting up your agent."
          : "This takes a moment. The console opens as soon as there’s something to see."}
      </p>

      <div className="ob-prov-list" data-testid="onboarding-provisioning-steps" data-done={idx}>
        {PROV_STEPS.map((s, i) => {
          const state = i < idx ? "done" : i === idx ? (failed ? "failed" : "active") : "todo";
          return (
            <div key={i} className={"ob-prov-item " + state}>
              <span className="ob-prov-ico">{state === "done" ? <Check size={15} strokeWidth={2.6} /> : <s.Icon size={15} />}</span>
              <span className="ob-prov-label">
                {s.label}
                {state === "active" && progress?.detail && <span className="ob-prov-detail">{progress.detail}</span>}
              </span>
              {state === "active" ? (
                <span className="ob-prov-spinner" />
              ) : state === "done" ? (
                <span className="ob-prov-time">done</span>
              ) : (
                <span className="ob-prov-time">·</span>
              )}
            </div>
          );
        })}
      </div>

      {template?.template && template.steps.length ? <TemplateRows view={template} /> : null}

      <div className="ob-prov-bar">
        <span style={{ width: pct + "%" }} />
      </div>
      {failed ? (
        <div className="ob-prov-foot" data-testid="onboarding-provisioning-error">
          {progress?.error}{" "}
          {/* A full page load, like every other way out of onboarding: the console is a different layout. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/dashboard/agents" className="ob-link">
            Open the console
          </a>
        </div>
      ) : (
        <div className="ob-prov-foot">Setting up your server. The rest finishes while you look around.</div>
      )}
    </div>
  );
}

/**
 * The "workspace is ready" screen that counts down into the console. `paused` stops the countdown (for /demo).
 *
 * `template` is passed once the agent is running. Its steps and its to-do list are then listed
 * under the button, as in the New agent dialog. A list is something to read, so with one the
 * screen waits for the button instead of counting down.
 */
export function OnboardingProvisioningDone({
  onGo,
  paused = false,
  template = null,
}: {
  onGo: () => void;
  paused?: boolean;
  /** The running agent's template: its steps and what a person still has to do. Null before the agent runs. */
  template?: AgentTemplateView | null;
}) {
  const [count, setCount] = useState(5);
  const todo = template?.template ? template.todo : [];
  const waits = paused || todo.length > 0;
  useEffect(() => {
    if (waits) return;
    if (count <= 0) return void onGo();
    const t = setTimeout(() => setCount((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [count, onGo, waits]);

  return (
    <div className="ob-root ob-done">
      <div className="ob-done-check">
        <Check size={38} strokeWidth={2.4} />
      </div>
      <h2 className="ob-done-title">
        Your workspace is <span className="serif">ready</span> 🎉
      </h2>
      <p className="ob-done-sub">
        {todo.length ? (
          <>Your plan is active and your agent is running. Open the console for a short tour.</>
        ) : (
          <>
            Your plan is active. Your agent finishes building in the background while you take a short tour of the
            console.
          </>
        )}
      </p>
      <button className="btn btn-primary" style={{ height: 46, padding: "0 26px", fontSize: 15 }} onClick={onGo}>
        Show me around <ArrowRight size={16} />
      </button>
      {todo.length ? (
        <div className="ob-done-after">
          {template?.steps.length ? <TemplateRows view={template} /> : null}
          {/* The agent has a row by now, so onboarding is completed and these console pages open (lib/onboarding.ts). */}
          <div className="ob-prov-todo" data-testid="onboarding-provisioning-todo">
            <div className="ob-prov-todo-title">{todoHeading(todo)}</div>
            <TemplateTodoList items={todo} fullPageLinks />
          </div>
        </div>
      ) : (
        <div className="ob-redirect">
          <span className="ob-prov-spinner" /> Opening the console in {count}s…
        </div>
      )}
    </div>
  );
}
