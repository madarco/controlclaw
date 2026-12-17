"use client";

import Link from "next/link";
import { AlertTriangle, CreditCard, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { TrialCharge } from "@/lib/billing/types";
import { TrialChargeLines, cardName } from "@/lib/billing/ui";
import type { TrialEndFailure } from "@/lib/billing/trial-end-failure";

/**
 * The question asked before the brain is created during the 14-day free trial
 * (docs/features/brain.md, "Who can do what"). The trial does not include the brain, so adding it
 * ends the trial now and charges the card on file. The dialog shows that charge line by line (from
 * Stripe's own preview, `runBrainTrialCharge`), the date of the next one, and two buttons.
 *
 * Presentational: the Brain page fetches the charge and submits. `inline` renders the same body in a
 * card, for the demo.
 */

export type BrainTrialPayError = { message: string; reason: TrialEndFailure | null };

export type BrainTrialDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "Small, 4 GB". */
  sizeLabel: string;
  /** Null while it loads. */
  charge: TrialCharge | null;
  /** The charge could not be worked out. */
  loadError?: string | null;
  submitting: boolean;
  /** The payment failed: nothing was charged and the trial continues. */
  payError?: BrainTrialPayError | null;
  onConfirm: () => void;
  inline?: boolean;
};

function Loading() {
  return (
    <div className="grid gap-2 rounded-[12px] border border-line bg-surface p-3.5" data-testid="brain-trial-loading" aria-busy="true">
      <div className="flex items-center gap-2 text-[12.5px] text-ink-2">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Working out the charge…
      </div>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="h-3.5 animate-pulse rounded bg-bg-3" style={{ width: `${80 - i * 12}%` }} />
      ))}
    </div>
  );
}

function ErrorNote({ children, testid }: { children: React.ReactNode; testid: string }) {
  return (
    <div className="flex gap-2 rounded-[10px] border border-block-border bg-block-soft px-3 py-2.5 text-[12.5px] text-block" role="alert" data-testid={testid}>
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 text-pretty">{children}</span>
    </div>
  );
}

export function BrainTrialDialog({ open, onOpenChange, sizeLabel, charge, loadError = null, submitting, payError = null, onConfirm, inline = false }: BrainTrialDialogProps) {
  const title = "Adding the brain ends your free trial";
  const description = `The free trial doesn’t include the brain. If you add it (${sizeLabel}), your trial ends now and ${cardName(charge?.card ?? null)} is charged today.`;
  const needsBilling = !!payError?.reason && payError.reason !== "failed" && payError.reason !== "unavailable";

  const body = (
    <div className="grid gap-3" data-testid="brain-trial-body">
      {loadError ? <ErrorNote testid="brain-trial-load-error">{loadError}</ErrorNote> : charge ? <TrialChargeLines charge={charge} testid="brain-trial" /> : <Loading />}
      {payError ? (
        <ErrorNote testid="brain-trial-pay-error">
          {payError.message}
          {needsBilling ? (
            <>
              {" "}
              <Link href="/settings/billing" className="font-semibold underline underline-offset-2">
                Open Billing
              </Link>
            </>
          ) : null}
        </ErrorNote>
      ) : (
        <p className="flex gap-2 text-[12.5px] text-ink-2">
          <CreditCard className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="text-pretty">
            The brain is created once the payment has gone through. If the card is declined, nothing is charged and the trial continues.
          </span>
        </p>
      )}
    </div>
  );

  const footer = (
    <>
      <Button onClick={onConfirm} disabled={submitting || !charge || !!loadError} data-testid="brain-trial-confirm">
        {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        {submitting ? "Charging your card…" : "End trial and add the brain"}
      </Button>
      <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting} data-testid="brain-trial-cancel">
        Cancel
      </Button>
    </>
  );

  if (inline) {
    return (
      <div className="rounded-[14px] border border-line bg-surface p-4" data-testid="brain-trial-inline">
        <div className="text-[15px] font-semibold text-ink">{title}</div>
        <p className="mb-3 mt-1 text-pretty text-[13px] text-ink-2">{description}</p>
        {body}
        <div className="mt-4 flex flex-wrap gap-2">{footer}</div>
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (submitting ? undefined : onOpenChange(next))}>
      <DialogContent className="gap-0 p-0 sm:max-w-[520px]" data-testid="brain-trial-dialog">
        <DialogHeader className="space-y-1 px-[22px] pb-[14px] pt-5 text-left">
          <DialogTitle className="pr-6 text-[17px]">{title}</DialogTitle>
          <DialogDescription className="text-pretty text-[13px]">{description}</DialogDescription>
        </DialogHeader>
        <div className="px-[22px] pb-1">{body}</div>
        <DialogFooter className="mt-[14px] flex flex-row flex-wrap items-center gap-2 border-t border-line bg-bg-2 px-[22px] py-4 sm:justify-start">
          {footer}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
