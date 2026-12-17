"use client";

import "../../components/auth-shell.css";
import { orpc } from "@/lib/orpc.client";
import { reportSignupView } from "@/lib/admin/ui";
import { useEffect, useState } from "react";
import { OnboardingProvisioningDone, OnboardingProvisioningView, OnboardingTrialHoldView, ProvisioningShield } from "../../components/OnboardingProvisioningView";
import type { OnboardingProvisioningProgress } from "../../lib/onboarding.schema";
import { useAgentTemplate, waitingTemplateView } from "@/app/(templates)/components/TemplateSteps";
import { TrialConfirmPanel } from "@/lib/billing/ui";

/** How long we keep the user here before handing them to the console, box ready or not. */
const HANDOFF_MS = 15_000;
/**
 * Back from Checkout with no subscription recorded yet: how long to wait for Stripe's webhook on the
 * "Checking your card" screen before sending the person back to the plan step.
 */
const CHECKOUT_RETURN_WAIT_MS = 3 * 60_000;
/** The card check has taken long enough to say so. */
const SLOW_CHECK_MS = 60_000;

export default function ProvisioningPage() {
  const [progress, setProgress] = useState<OnboardingProvisioningProgress | null>(null);
  const [handoffDue, setHandoffDue] = useState(false);
  const [slow, setSlow] = useState(false);
  const [invoice, setInvoice] = useState<{ amountDueCents: number; currency: string } | null>(null);
  // Back from Checkout: until the first answer, the card is what is being checked. "Provisioning your
  // agent" there would be wrong for a refused trial, which is then asked to pay.
  const [fromCheckout, setFromCheckout] = useState(false);
  // What was chosen in step 2, and the agent once it has a row: its template's steps are listed here.
  const [chosen, setChosen] = useState<{ template: string; note?: string; vmId?: string } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setHandoffDue(true), HANDOFF_MS);
    const s = setTimeout(() => setSlow(true), SLOW_CHECK_MS);
    return () => {
      clearTimeout(t);
      clearTimeout(s);
    };
  }, []);

  // Poll the real provisioning state so the checklist and its detail line follow what the box
  // actually reports, even though the handoff below is on a timer.
  useEffect(() => {
    let cancelled = false;
    const startedAt = Date.now();
    const fromCheckout = new URLSearchParams(window.location.search).has("session_id");
    setFromCheckout(fromCheckout);
    // The funnel (docs/features/signup-funnel.md): back from Checkout with a session. Kept once per journey.
    if (fromCheckout) reportSignupView({ page: "checkout_return", result: "success" });
    const poll = async () => {
      try {
        const state = await orpc.onboarding.getState();
        if (cancelled) return;
        if (!state || (state.status !== "paid" && state.status !== "completed")) {
          // Back from Checkout faster than Stripe's webhook: the payment is not recorded yet. Wait
          // here, as "Checking your card", rather than showing the plan step again. Once the
          // subscription is recorded (its card being checked, or a refused trial to pay) it waits as
          // long as that takes: the plan step would only invite a second payment. The time limit is
          // for a return with nothing recorded at all.
          if (state?.status === "plan_selected" && fromCheckout) {
            const next = await orpc.onboarding.getProvisioningProgress();
            if (cancelled) return;
            if (next.phase === "payment_due" || next.phase === "checking_card" || next.phase === "confirm_payment") {
              setProgress(next);
              return;
            }
            if (Date.now() - startedAt < CHECKOUT_RETURN_WAIT_MS) {
              setProgress({ phase: "checking_card", done: 1, detail: null, error: null });
              return;
            }
          }
          window.location.href = "/onboarding";
          return;
        }
        if (state.agent) setChosen({ template: state.agent.template, note: state.agent.note, vmId: state.vmId });
        const next = await orpc.onboarding.getProvisioningProgress();
        if (cancelled) return;
        // Paid, but the agent needs a recovery key first: the wizard has the step that makes one.
        if (next.phase === "needs_recovery_key") {
          window.location.href = "/onboarding";
          return;
        }
        setProgress(next);
      } catch {
        /* transient — keep polling */
      }
    };
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // The amount on the "Pay" button: read from Stripe when the screen appears, and again after a decline.
  const paymentKey = progress?.phase === "payment_due" ? `${progress.payment?.reason}-${progress.payment?.failed}` : null;
  useEffect(() => {
    if (!paymentKey) return;
    let cancelled = false;
    orpc.onboarding
      .firstInvoice()
      .then((found) => {
        if (!cancelled) setInvoice(found);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [paymentKey]);

  // The agent applies its template after it is running. Asked every five seconds once the agent
  // exists; until the first answer, the template's own steps, all waiting.
  const waiting = waitingTemplateView(chosen?.template, chosen?.note);
  const reported = useAgentTemplate({ vmId: chosen?.vmId, enabled: !!waiting, load: (input) => orpc.templates.forAgent(input) });
  const template = reported?.template ? reported : waiting;

  if (progress?.phase === "checking_card" || (!progress && fromCheckout)) return <OnboardingTrialHoldView hold={{ kind: "checking" }} slow={slow} />;
  // Before the first answer: no words yet, since what comes next may be a payment, not provisioning.
  if (!progress) {
    return (
      <div className="ob-root ob-provision" aria-busy="true">
        <ProvisioningShield spinning />
      </div>
    );
  }
  // The polling above moves on once it is paid; a cancel goes back to choosing a plan.
  if (progress?.phase === "confirm_payment") return <TrialConfirmPanel onPaid={keepWaiting} onCanceled={backToPlan} />;
  if (progress?.phase === "payment_due" && progress.payment) {
    return <OnboardingTrialHoldView hold={{ kind: "payment", reason: progress.payment.reason, failed: progress.payment.failed }} invoice={invoice} />;
  }

  const failed = progress?.phase === "failed";
  // `waiting` means the agent has no VM row yet, so onboarding is still `paid` and /dashboard would
  // send us straight back here. Hold until there is something to hand over to.
  const canHandOff = !!progress && progress.phase !== "waiting" && !failed;
  if (canHandOff && (handoffDue || progress.phase === "ready")) {
    // Once the agent is running, the screen also lists what its template leaves for a person to do.
    return <OnboardingProvisioningDone onGo={goToDashboard} template={progress.phase === "ready" ? template : null} />;
  }

  return <OnboardingProvisioningView progress={progress} template={template} />;
}

/** Paid: the next poll sees the agent being made (or the invoice still open, on Stripe's page). */
function keepWaiting() {}

function backToPlan() {
  window.location.href = "/onboarding";
}

function goToDashboard() {
  window.location.href = "/dashboard";
}
