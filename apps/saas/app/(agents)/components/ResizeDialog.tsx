"use client";

import { UnpairedCancelled, useUnpairedConfirm } from "@/app/(vm)/components/UnpairedConfirm";
import { AlertTriangle, ArrowRight, Check, Cpu, HardDrive, Info, Loader2, MemoryStick } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import {
  RESIZE_TYPICAL_MINUTES,
  type ResizeOptions,
  type ResizeTargetView,
} from "../lib/resize.schema";
import { resizeBillCopy } from "../lib/resize-bill";

/**
 * "Change size" — the dialog on an agent's Machine section (T-90).
 *
 * Two steps, and the second one is the point. Picking a size is cheap; agreeing to a few minutes
 * offline and a different monthly bill is not, so the confirm step says both in words rather than
 * putting a warning triangle next to a Save button.
 *
 * Three things it has to get across:
 *
 * - **The disk does not change.** Every row shows the box's own disk, not the disk the catalogue
 *   advertises for that machine, because a resize never grows one. A row that showed "160 GB" for
 *   Large would be a promise we do not keep.
 * - **Smaller is not always possible.** Hetzner will not migrate a box onto a type with a smaller
 *   disk, so an agent created Large in a city whose Large is a 320 GB machine can never be made
 *   Standard. The row says so, with the number, instead of failing later.
 * - **What it costs, before and not after.** The confirm step names the new monthly figure in the
 *   same sentence as the downtime.
 *
 * Mirrors `PlacementPicker`'s rows deliberately: it is the same choice, made a second time, and
 * somebody who created this agent last week should recognise it.
 */

/** Injectable API so the demo page and the specs drive every state without Hetzner or a database. */
export type ResizeApi = {
  getResize(input: { id: string }): Promise<ResizeOptions>;
  resizeAgent(input: { vmId: string; size: string; confirmUnpaired?: boolean; confirmName?: string }): Promise<{ resizeId: string; size: string }>;
};

const defaultApi: ResizeApi = {
  getResize: (input) => orpc.agentResize.getResize(input),
  resizeAgent: (input) => orpc.agentResize.resizeAgent(input as { vmId: string; size: "small" | "standard" | "large"; confirmUnpaired?: boolean; confirmName?: string }),
};

export function ResizeDialog({
  vmId,
  open,
  onOpenChange,
  onStarted,
  api = defaultApi,
  /** The demo renders the body without a dialog chrome, so every state is on one page. */
  inline,
  initial,
  initialConfirm,
  subject = "agent",
  name,
}: {
  vmId: string;
  /** The agent's name, which is asked for, typed, before a resize that would lose what is on an unpaired disk. */
  name?: string;
  /** What the copy calls the box. The organization's brain uses this dialog too; its server is billed by size, like an agent's. */
  subject?: "agent" | "brain";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onStarted?: (size: string) => void;
  api?: ResizeApi;
  inline?: boolean;
  /** Skip the load and render these options straight away (the demo, and the specs). */
  initial?: ResizeOptions | null;
  /** Open on the confirm step for this size (the demo, with `inline` and `initial`). */
  initialConfirm?: string;
}) {
  const [options, setOptions] = useState<ResizeOptions | null>(initial ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(initialConfirm ?? null);
  const [confirming, setConfirming] = useState(!!initialConfirm);
  const [submitting, setSubmitting] = useState(false);

  const active = inline || open;

  useEffect(() => {
    if (!active || initial) return;
    let cancelled = false;
    setLoadError(null);
    api
      .getResize({ id: vmId })
      .then((next) => {
        if (!cancelled) setOptions(next);
      })
      .catch((error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : `Could not load the sizes for this ${subject}. Close this and try again.`);
      });
    return () => {
      cancelled = true;
    };
  }, [active, api, initial, vmId]);

  // Reopening starts over: a dialog that remembers a half-made choice from last time is a dialog
  // that will one day resize the wrong box.
  useEffect(() => {
    if (!active) {
      setPicked(null);
      setConfirming(false);
    }
  }, [active]);

  const target = options?.targets.find((t) => t.size === picked) ?? null;

  const unpaired = useUnpairedConfirm("Resize anyway", name);
  async function submit() {
    if (!target || !options) return;
    setSubmitting(true);
    try {
      await unpaired.run((confirmUnpaired, confirmName) => api.resizeAgent({ vmId, size: target.size, confirmUnpaired, confirmName }));
      toast.success(`Resizing to ${target.label}. It will be back in a few minutes.`);
      onStarted?.(target.size);
      onOpenChange?.(false);
    } catch (error) {
      if (!(error instanceof UnpairedCancelled)) toast.error(error instanceof Error ? error.message : "Couldn’t start the resize. Try again.");
      setConfirming(false);
    } finally {
      setSubmitting(false);
    }
  }

  const body = (
    <div className="grid gap-4" data-testid="resize-body">
      {loadError ? (
        <Note tone="warn" testid="resize-load-error">
          {loadError}
        </Note>
      ) : !options ? (
        <p className="text-[12.5px] text-ink-2">Checking the sizes available for this {subject}…</p>
      ) : options.busy ? (
        <Note tone="warn" testid="resize-busy">
          {options.busy}
        </Note>
      ) : confirming && target ? (
        <Confirm options={options} target={target} subject={subject} />
      ) : (
        <>
          <Current options={options} />
          <div className="grid gap-1.5" data-testid="resize-sizes">
            {options.targets.map((t) => (
              <SizeRow
                key={t.size}
                target={t}
                selected={picked === t.size}
                diskGb={options.currentDiskGb}
                onClick={() => setPicked(t.size)}
              />
            ))}
          </div>
          {options.capacityUnknown ? (
            <Note tone="warn" testid="resize-capacity-unknown">
              ControlClaw couldn’t check which machines are in stock, so no machine details are shown. If the size
              you pick is out of stock, your {subject} comes back at its current size and nothing changes.
            </Note>
          ) : null}
          <Note testid="resize-disk-note">
            The disk stays at <strong className="font-medium text-ink">{options.currentDiskGb} GB</strong> whichever
            size you pick. Only the memory and processors change, so you can change the size back later.
          </Note>
        </>
      )}
    </div>
  );

  const footer =
    options && !options.busy && !loadError ? (
      confirming && target ? (
        <>
          <Button onClick={submit} disabled={submitting} data-testid="resize-confirm">
            {submitting ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            Resize to {target.label}
          </Button>
          <Button variant="ghost" onClick={() => setConfirming(false)} disabled={submitting} data-testid="resize-back">
            Back
          </Button>
        </>
      ) : (
        <>
          <Button onClick={() => setConfirming(true)} disabled={!target} data-testid="resize-next">
            Continue
          </Button>
          <Button variant="ghost" onClick={() => onOpenChange?.(false)} data-testid="resize-cancel">
            Cancel
          </Button>
        </>
      )
    ) : null;

  if (inline) {
    return (
      <div className="rounded-[14px] border border-line bg-surface p-4">
        {unpaired.dialog}
        {body}
        {footer ? <div className="mt-4 flex flex-wrap gap-2">{footer}</div> : null}
      </div>
    );
  }

  return (
    <>
    {unpaired.dialog}
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-[560px]" data-testid="resize-dialog">
        <DialogHeader className="space-y-1 px-[22px] pb-[14px] pt-5 text-left">
          <DialogTitle className="text-[17px]">{confirming ? "Confirm the new size" : "Change size"}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {confirming
              ? `Your ${subject} goes offline while its machine changes size, then starts again on its own.`
              : "Choose more or less memory. The city, the disk and everything on it stay the same."}
          </DialogDescription>
        </DialogHeader>
        <div className="px-[22px] pb-1">{body}</div>
        <DialogFooter className="mt-[14px] flex items-center gap-2 border-t border-line bg-bg-2 px-[22px] py-4 sm:justify-start">
          {footer}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}

/** The box as it is now — the thing every row is a change from. */
function Current({ options }: { options: ResizeOptions }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] border border-line bg-bg-2 px-3 py-2.5 text-[12.5px] text-ink-2" data-testid="resize-current">
      <span className="font-medium text-ink">Now: {options.currentSizeLabel}</span>
      <span className="flex items-center gap-1">
        <MemoryStick size={12} />
        {options.currentRamGb} GB
      </span>
      <span className="flex items-center gap-1">
        <HardDrive size={12} />
        {options.currentDiskGb} GB
      </span>
      <span className="font-mono text-[11px]">{options.currentServerType.toUpperCase()}</span>
      <span>{options.locationLabel}</span>
    </div>
  );
}

/** One size. Blocked rows stay visible with their reason — the reason is the useful part. */
function SizeRow({
  target,
  selected,
  diskGb,
  onClick,
}: {
  target: ResizeTargetView;
  selected: boolean;
  diskGb: number;
  onClick: () => void;
}) {
  const disabled = target.blocked !== null;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={selected}
      data-testid={`resize-size-${target.size}`}
      className={cn(
        "flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 rounded-[10px] border px-3 py-2.5 text-left transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
        disabled
          ? "cursor-not-allowed border-line bg-bg-2 opacity-70"
          : selected
            ? "border-brand bg-brand-soft"
            : "border-line hover:border-line-2",
      )}
    >
      <span className="min-w-0 flex-1 basis-[12rem]">
        <span className="block text-[13px] font-medium text-ink">
          {target.label} · {target.ramGb} GB
          {target.current ? (
            <span
              className="ml-1.5 rounded-full bg-bg-3 px-1.5 py-px align-middle text-[10.5px] font-medium text-ink-2"
              data-testid={`resize-current-${target.size}`}
            >
              Current
            </span>
          ) : null}
          <span
            className={cn("ml-1.5 align-middle text-[11.5px] font-medium", target.addOnUsd > 0 ? "text-ink" : "text-ink-2")}
            data-testid={`resize-price-${target.size}`}
          >
            {target.priceLabel}
          </span>
        </span>
        <span className="mt-px block text-[12px] text-ink-2">
          {target.note ??
            (target.likelyShort
              ? `${target.hint} Hetzner may be low on these machines here. ControlClaw tries anyway and tells you if it fails.`
              : target.hint)}
        </span>
      </span>
      {target.machine ? (
        <span className="flex shrink-0 items-center gap-2.5 text-[11.5px] text-ink-2">
          <span className="flex items-center gap-1">
            <Cpu size={12} />
            {target.machine.vcpu} vCPU
          </span>
          {/* The box's own disk, deliberately: a resize never grows one. */}
          <span className="flex items-center gap-1">
            <HardDrive size={12} />
            {diskGb} GB
          </span>
        </span>
      ) : null}
      {selected && !disabled ? <Check size={14} className="shrink-0 text-brand" /> : null}
    </button>
  );
}

/** The second step: what is about to happen, in the fewest sentences that are still complete. */
function Confirm({ options, target, subject }: { options: ResizeOptions; target: ResizeTargetView; subject: "agent" | "brain" }) {
  const bill = resizeBillCopy({ subject, delta: target.monthlyDeltaUsd, trialing: options.trialing });
  return (
    <div className="grid gap-3" data-testid="resize-confirm-step">
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
        <span className="rounded-[8px] border border-line bg-bg-2 px-2 py-1">
          {options.currentSizeLabel} · {options.currentRamGb} GB
        </span>
        <ArrowRight size={14} className="text-ink-2" />
        <span className="rounded-[8px] border border-brand bg-brand-soft px-2 py-1 font-medium">
          {target.label} · {target.ramGb} GB
        </span>
      </div>
      <ul className="grid gap-2 text-[12.5px] text-ink-2">
        <li data-testid="resize-confirm-downtime">
          <strong className="font-medium text-ink">Your {subject} goes offline</strong> for about{" "}
          {RESIZE_TYPICAL_MINUTES} while its machine changes size. It shuts down cleanly first, then starts again on
          its own and unlocks its disk through your firewall, as after any reboot.
        </li>
        <li data-testid="resize-confirm-billing">
          <strong className="font-medium text-ink">{bill.headline}</strong>
          {bill.detail ? ` ${bill.detail}` : null}
        </li>
        <li data-testid="resize-confirm-kept">
          <strong className="font-medium text-ink">Nothing else changes.</strong> The same disk, the same
          {" "}{options.currentDiskGb} GB on it, the same address, the same city, {subject === "brain" ? "everything in the brain" : "the same conversations"}.
        </li>
      </ul>
      {target.likelyShort ? (
        <Note tone="warn" testid="resize-confirm-short">
          Hetzner reports that {target.label} machines may be low in stock in {options.locationLabel}. ControlClaw
          tries anyway; if none is available, your {subject} comes back at {options.currentSizeLabel} and nothing
          changes.
        </Note>
      ) : null}
    </div>
  );
}

function Note({ children, tone = "info", testid }: { children: React.ReactNode; tone?: "info" | "warn"; testid?: string }) {
  const Icon = tone === "warn" ? AlertTriangle : Info;
  return (
    <div
      className={cn(
        "flex gap-2 rounded-[10px] border px-3 py-2.5 text-[12.5px]",
        tone === "warn" ? "border-block-border bg-block-soft text-block" : "border-line bg-bg-2 text-ink-2",
      )}
      data-testid={testid}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
