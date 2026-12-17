"use client";

import { AlertTriangle, ArrowRight, Check, CircleCheck, HardDrive, Info, Loader2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { formatBytes } from "@/app/(health)/lib/health-rules";
import { STORAGE_NOTES, STORAGE_SUPPORT_HREF, diskLabel, gbLabel, noRoomText, type AgentStorageView } from "../lib/storage";

/**
 * "Add storage": make an agent's own storage larger (docs/features/disk-encryption.md).
 *
 * Two steps. The first shows the size now and the sizes the agent's server can spare, which the
 * agent works out itself. The second says the one thing that cannot be undone: storage cannot be
 * made smaller again. The agent keeps running throughout, and nothing is asked of the firewall.
 *
 * Every state the agent can be in has its own sentence, and none of them is an error: an agent that
 * is off, locked, on older software, or busy with a backup simply cannot be grown now.
 */

/** Injectable, so the demo page and the specs drive every state without an agent. */
export type GrowStorageApi = {
  get(input: { vmId: string }): Promise<AgentStorageView>;
  grow(input: { vmId: string; targetGb: number }): Promise<AgentStorageView>;
};

const defaultApi: GrowStorageApi = {
  get: (input) => orpc.agentStorage.get(input),
  grow: (input) => orpc.agentStorage.grow(input),
};

type Sized = Extract<AgentStorageView, { state: "ok" | "no-room" }>;
type Result = { fromGb: number; toGb: number };

export function GrowStorageDialog({
  vmId,
  open,
  onOpenChange,
  onGrown,
  api = defaultApi,
  inline,
  initial,
  initialStep,
}: {
  vmId: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Called after a grow, so the page can read its meters again. */
  onGrown?: () => void;
  api?: GrowStorageApi;
  /** The demo renders the body without the dialog around it, so every state is on one page. */
  inline?: boolean;
  /** Skip the load and show this view (the demo and the specs). */
  initial?: AgentStorageView | null;
  /** Start on a later step (the demo). */
  initialStep?: { pickedGb?: number; confirming?: boolean; growing?: boolean; error?: string; done?: Result; loadError?: string };
}) {
  const [view, setView] = useState<AgentStorageView | null>(initial ?? null);
  const [loadError, setLoadError] = useState<string | null>(initialStep?.loadError ?? null);
  const [picked, setPicked] = useState<number | null>(initialStep?.pickedGb ?? null);
  const [confirming, setConfirming] = useState(!!initialStep?.confirming);
  const [growing, setGrowing] = useState(!!initialStep?.growing);
  const [error, setError] = useState<string | null>(initialStep?.error ?? null);
  const [done, setDone] = useState<Result | null>(initialStep?.done ?? null);

  const active = inline || open;

  useEffect(() => {
    if (!active || initial !== undefined) return;
    let cancelled = false;
    setLoadError(null);
    setView(null);
    api
      .get({ vmId })
      .then((next) => {
        if (!cancelled) setView(next);
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoadError(e instanceof Error && e.message ? e.message : "Couldn’t load this agent’s storage. Check that it is running, then try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [active, api, initial, vmId]);

  // Reopening starts over.
  useEffect(() => {
    if (!active && !inline) {
      setPicked(null);
      setConfirming(false);
      setError(null);
      setDone(null);
    }
  }, [active, inline]);

  const sized: Sized | null = view && (view.state === "ok" || view.state === "no-room") ? view : null;
  // One choice needs no picking.
  const target = sized ? (picked ?? (sized.choices.length === 1 ? sized.choices[0]! : null)) : null;

  async function submit() {
    if (!sized || target === null) return;
    setGrowing(true);
    setError(null);
    try {
      const next = await api.grow({ vmId, targetGb: target });
      setDone({ fromGb: sized.sizeGb, toGb: next.state === "ok" || next.state === "no-room" ? next.sizeGb : target });
      setView(next);
      onGrown?.();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : "Couldn’t add storage. Try again.");
    } finally {
      setGrowing(false);
    }
  }

  const body = (
    <div className="grid gap-4" data-testid="storage-body">
      {loadError ? (
        <Note tone="warn" testid="storage-load-error">
          {loadError}
        </Note>
      ) : !view ? (
        <p className="text-[12.5px] text-ink-2" data-testid="storage-loading">
          Asking the agent how much storage it has…
        </p>
      ) : done ? (
        <div className="grid gap-3" data-testid="storage-done">
          <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <CircleCheck className="h-4 w-4 text-allow-fg" />
            The agent’s storage is now {gbLabel(done.toGb)}.
          </div>
          {done.toGb > done.fromGb ? <Steps fromGb={done.fromGb} toGb={done.toGb} /> : null}
          <p className="text-[12.5px] text-ink-2">The agent kept running. Nothing else changed.</p>
        </div>
      ) : !sized ? (
        <Note testid={`storage-${view.state}`}>
          {STORAGE_NOTES[view.state as keyof typeof STORAGE_NOTES]}{" "}
          {view.state === "old" && view.canManage ? (
            <Link href={`/dashboard/agents/${vmId}#home`} className="font-medium text-ink underline underline-offset-2" onClick={() => onOpenChange?.(false)}>
              Open Software
            </Link>
          ) : null}
        </Note>
      ) : (
        <>
          <Current view={sized} />
          {sized.busy ? (
            <Note tone="warn" testid="storage-busy">
              {sized.busy}
            </Note>
          ) : sized.state === "no-room" ? (
            <Note testid="storage-no-room">
              {noRoomText(sized.diskBytes)}{" "}
              <a href={STORAGE_SUPPORT_HREF} className="font-medium text-ink underline underline-offset-2">
                Contact support
              </a>
            </Note>
          ) : !view.canManage ? (
            <Note testid="storage-read-only">Only owners and admins can add storage.</Note>
          ) : confirming && target !== null ? (
            <div className="grid gap-3" data-testid="storage-confirm-step">
              {target > sized.sizeGb ? <Steps fromGb={sized.sizeGb} toGb={target} /> : null}
              <p className="text-[12.5px] text-ink-2" data-testid="storage-confirm-text">
                {sized.pending ? (
                  <>The storage is already {gbLabel(sized.sizeGb)}; this lets the agent use all of it. The agent keeps running, and it takes a few seconds.</>
                ) : (
                  <>
                    <strong className="font-medium text-ink">You can’t make storage smaller again.</strong> The agent keeps running while it grows, and it takes a
                    few seconds.
                  </>
                )}
              </p>
              {error ? (
                <Note tone="warn" testid="storage-error">
                  {error}
                </Note>
              ) : null}
            </div>
          ) : (
            <>
              {sized.pending ? (
                <Note tone="warn" testid="storage-pending">
                  The last change to this storage didn’t finish. Nothing was lost. Finish it to use the full {gbLabel(sized.sizeGb)}.
                </Note>
              ) : null}
              <div className="grid gap-1.5" data-testid="storage-choices" role="radiogroup" aria-label="New size">
                {sized.choices.map((gb) => (
                  <ChoiceRow key={gb} gb={gb} view={sized} selected={target === gb} onClick={() => setPicked(gb)} />
                ))}
              </div>
              <Note testid="storage-limit-note">
                The agent’s storage shares its server’s {diskLabel(sized.diskBytes)} disk with the system. On this server,
                the agent can use up to {gbLabel(sized.maxGb)}.
              </Note>
            </>
          )}
        </>
      )}
    </div>
  );

  const canAct = !!sized && sized.state === "ok" && !sized.busy && view!.canManage && !loadError && !done;
  const footer = done ? (
    <Button onClick={() => onOpenChange?.(false)} data-testid="storage-close">
      Done
    </Button>
  ) : canAct ? (
    confirming && target !== null ? (
      <>
        <Button onClick={() => void submit()} disabled={growing} data-testid="storage-confirm">
          {growing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
          {growing ? "Adding storage…" : error ? "Try again" : sized!.pending ? "Finish" : `Grow storage to ${gbLabel(target)}`}
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setConfirming(false);
            setError(null);
          }}
          disabled={growing}
          data-testid="storage-back"
        >
          Back
        </Button>
      </>
    ) : (
      <>
        <Button onClick={() => setConfirming(true)} disabled={target === null} data-testid="storage-next">
          Continue
        </Button>
        <Button variant="ghost" onClick={() => onOpenChange?.(false)} data-testid="storage-cancel">
          Cancel
        </Button>
      </>
    )
  ) : view || loadError ? (
    <Button variant="ghost" onClick={() => onOpenChange?.(false)} data-testid="storage-cancel">
      Close
    </Button>
  ) : null;

  if (inline) {
    return (
      <div className="rounded-[14px] border border-line bg-surface p-4" data-testid="storage-inline">
        {body}
        {footer ? <div className="mt-4 flex flex-wrap gap-2">{footer}</div> : null}
      </div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (growing ? undefined : onOpenChange?.(next))}>
      <DialogContent className="gap-0 p-0 sm:max-w-[520px]" data-testid="storage-dialog">
        <DialogHeader className="space-y-1 px-[22px] pb-[14px] pt-5 text-left">
          <DialogTitle className="text-[17px]">{done ? "Storage added" : confirming ? "Confirm the new size" : "Add storage"}</DialogTitle>
          <DialogDescription className="text-[13px]">The agent’s own storage: its files, memory and workspace.</DialogDescription>
        </DialogHeader>
        <div className="px-[22px] pb-1">{body}</div>
        <DialogFooter className="mt-[14px] flex items-center gap-2 border-t border-line bg-bg-2 px-[22px] py-4 sm:justify-start">{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The storage as it is now. */
function Current({ view }: { view: Sized }) {
  const total = view.sizeGb * 2 ** 30;
  const pct = view.usedBytes === null ? null : Math.min(100, Math.round((view.usedBytes / total) * 100));
  return (
    <div className="rounded-[10px] border border-line bg-bg-2 px-3 py-2.5" data-testid="storage-current">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[12.5px] text-ink-2">
        <span className="flex items-center gap-1.5 font-medium text-ink">
          <HardDrive size={13} />
          Now: {gbLabel(view.sizeGb)}
        </span>
        {view.usedBytes !== null ? <span data-testid="storage-used">{formatBytes(view.usedBytes)} in use</span> : null}
      </div>
      {pct !== null ? (
        <div className="mt-2 h-[6px] overflow-hidden rounded-full bg-bg-3" role="meter" aria-label="Storage in use" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <div className={cn("h-full min-w-[4px] rounded-full", pct >= 95 ? "bg-block" : pct >= 85 ? "bg-ask" : "bg-brand")} style={{ width: `${pct}%` }} />
        </div>
      ) : null}
    </div>
  );
}

function ChoiceRow({ gb, view, selected, onClick }: { gb: number; view: Sized; selected: boolean; onClick: () => void }) {
  const added = gbLabel(gb - view.sizeGb);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      data-testid={`storage-choice-${gb}`}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-[10px] border px-3 py-2.5 text-left transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
        selected ? "border-brand bg-brand-soft" : "border-line hover:border-line-2",
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-ink">{gbLabel(gb)}</span>
        <span className="mt-px block text-[12px] text-ink-2">
          {view.pending ? "Finish the change that was started" : gb === view.maxGb ? `${added} more. The most this server allows.` : `${added} more`}
        </span>
      </span>
      {selected ? <Check size={14} className="shrink-0 text-brand" /> : null}
    </button>
  );
}

function Steps({ fromGb, toGb }: { fromGb: number; toGb: number }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
      <span className="rounded-[8px] border border-line bg-bg-2 px-2 py-1">{gbLabel(fromGb)}</span>
      <ArrowRight size={14} className="text-ink-2" />
      <span className="rounded-[8px] border border-brand bg-brand-soft px-2 py-1 font-medium">{gbLabel(toGb)}</span>
    </div>
  );
}

function Note({ children, tone = "info", testid }: { children: React.ReactNode; tone?: "info" | "warn"; testid?: string }) {
  const Icon = tone === "warn" ? AlertTriangle : Info;
  return (
    <div
      className={cn("flex gap-2 rounded-[10px] border px-3 py-2.5 text-[12.5px]", tone === "warn" ? "border-block-border bg-block-soft text-block" : "border-line bg-bg-2 text-ink-2")}
      data-testid={testid}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <span>{children}</span>
    </div>
  );
}
