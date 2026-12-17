"use client";

import { ArrowLeft, ArrowRight, Loader2 } from "lucide-react";

/**
 * The heading and the back/continue row every onboarding step uses. Shared so a step that lives in
 * its own file (`OnboardingRecoveryKeyStep`) looks exactly like the ones in the wizard page. They
 * rely on `auth-shell.css`, so they only render right inside an `.ob-root`.
 */
export function Head({ step, total = 4, title, sub, center }: { step: number; total?: number; title: React.ReactNode; sub: string; center?: boolean }) {
  return (
    <div style={center ? { textAlign: "center" } : undefined}>
      <div className="ob-eyebrow">
        Step {step} of {total}
      </div>
      <h1 className="ob-title">{title}</h1>
      <p className="ob-sub" style={center ? { margin: "0 auto" } : undefined}>
        {sub}
      </p>
    </div>
  );
}

export function Nav({
  onBack,
  onNext,
  nextLabel = "Continue",
  canNext = true,
  loading = false,
  testId,
}: {
  onBack?: () => void;
  onNext: () => void;
  nextLabel?: string;
  canNext?: boolean;
  loading?: boolean;
  testId?: string;
}) {
  return (
    <div className="ob-nav">
      {onBack && (
        <button className="btn-back" onClick={onBack}>
          <ArrowLeft size={15} /> Back
        </button>
      )}
      <div className="grow" />
      <button className="btn btn-primary" onClick={onNext} disabled={!canNext || loading} data-testid={testId}>
        {loading ? <Loader2 size={16} className="ob-spin-inline" style={{ animation: "ob-spin 0.7s linear infinite" }} /> : <>{nextLabel}</>}
        {!loading && <ArrowRight size={16} />}
      </button>
    </div>
  );
}
