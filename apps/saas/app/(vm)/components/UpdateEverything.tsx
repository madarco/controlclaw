"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Download, Loader2, MinusCircle, ShieldAlert, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ConfirmCodeDialog, type CodeSubmit } from "@/app/(channels)/components/ChannelDialogs";
import type { Busy } from "@/app/(channels)/components/useFirewallChange";
import { orpc } from "@/lib/orpc.client";
import { offerUpdateEverything, planReleaseNotes, wouldUpdate, type UpdateBatchItemView, type UpdateBatchView, type UpdatePlanRow, type UpdatePlanView } from "../lib/update-all.schema";
import { isNoRecipients } from "@/app/(mitm)/lib/no-recipients";
import { NeedsChannelNotice } from "@/app/(mitm)/components/NeedsChannelNotice";
import { ReleaseNotes } from "./UpdateBits";
import { useUpdateAllChange } from "./useUpdateAllChange";

/**
 * "Update everything": one modal for every box in the organization (T-100).
 *
 * The four buttons an owner used to press, with four codes and a wait between each, are one press
 * and one code. So the modal has two jobs, and it is the same list doing both:
 *
 *   - **before**, it is the plan — every box, what it runs, what it would get, and for the ones that
 *     cannot be done, why. A box that is skipped is LISTED with its reason rather than left out,
 *     because a list that quietly omits a box is how somebody comes to believe it was updated.
 *   - **after the code**, it is the progress — the same rows, each saying where its own run got to.
 *
 * The owner can close it and come back: everything drawn here is read from the server, so nothing
 * is lost by walking away, and the heading says so.
 */

const STATE_TONE: Record<UpdateBatchItemView["state"], "busy" | "ok" | "err" | "quiet"> = {
  queued: "quiet",
  backing_up: "busy",
  updating: "busy",
  done: "ok",
  failed: "err",
  skipped: "quiet",
  current: "quiet",
};

const STATE_TEXT: Record<UpdateBatchItemView["state"], string> = {
  queued: "Queued",
  backing_up: "Backing up first",
  updating: "Updating",
  done: "Updated",
  failed: "Failed",
  skipped: "Skipped",
  current: "Up to date",
};

const TONE_CLASS = {
  busy: "text-ink-2",
  ok: "text-allow-fg",
  err: "text-block-fg",
  quiet: "text-ink-2",
} as const;

function StateIcon({ state }: { state: UpdateBatchItemView["state"] }) {
  const tone = STATE_TONE[state];
  if (tone === "busy") return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />;
  if (tone === "ok") return <Check className="h-3.5 w-3.5 shrink-0" />;
  if (tone === "err") return <AlertTriangle className="h-3.5 w-3.5 shrink-0" />;
  return <MinusCircle className="h-3.5 w-3.5 shrink-0 opacity-60" />;
}

/** "1.2.0 → 1.4.0", or just one side when that is all there is. */
function VersionPair({ from, to }: { from: string | null; to: string | null }) {
  if (!from && !to) return null;
  return (
    <span className="font-mono text-[11.5px] text-ink-2">
      {from ?? "unknown"}
      {to && to !== from ? ` → ${to}` : null}
    </span>
  );
}

/**
 * One row, whichever half of the modal it is in.
 *
 * The name and the versions are on the left and stack at phone width; the state and any per-row
 * button are on the right and never wrap, so a long agent name cannot push the button off the card.
 */
function Row({
  name,
  role,
  from,
  to,
  stateText,
  tone,
  icon,
  note,
  action,
  testId,
}: {
  name: string;
  role: "mitm" | "openclaw" | "gbrain";
  from: string | null;
  to: string | null;
  stateText: string;
  tone: keyof typeof TONE_CLASS;
  icon: React.ReactNode;
  note: string | null;
  action?: React.ReactNode;
  testId?: string;
}) {
  return (
    <li className="flex flex-col gap-1.5 border-b border-line px-3.5 py-2.5 last:border-b-0" data-testid={testId}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <span className="flex min-w-0 flex-col">
          <span className="flex items-center gap-1.5 text-[13.5px] font-medium text-ink">
            {role === "mitm" ? <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-ink-2" /> : null}
            <span className="truncate">{name}</span>
          </span>
          <VersionPair from={from} to={to} />
        </span>
        <span className="flex shrink-0 items-center gap-2.5">
          <span className={cn("flex items-center gap-1.5 text-[12.5px]", TONE_CLASS[tone])}>
            {icon}
            {stateText}
          </span>
          {action}
        </span>
      </div>
      {note ? <p className={cn("text-[12px]", tone === "err" ? "text-block-fg" : "text-ink-2")}>{note}</p> : null}
    </li>
  );
}

function PlanRow({ row, busy, onUpdate }: { row: UpdatePlanRow; busy: boolean; onUpdate: ((vmId: string) => void) | null }) {
  const skipped = !!row.skip;
  const would = wouldUpdate(row);
  // Three answers, not two. "Could not check" is its own: the box would still be updated — the batch
  // must not be stricter than that box's own Update button — but the console cannot say what it
  // would get, and pretending otherwise is the thing `update-available.ts` exists to prevent.
  const unknown = would && row.available.state === "unknown";
  return (
    <Row
      testId={`update-all-plan-${row.vmId}`}
      name={row.name}
      role={row.role}
      from={row.installedVersion}
      to={would && !unknown ? row.available.toVersion : null}
      stateText={skipped ? "Skipped" : unknown ? "Couldn’t check" : would ? "Update available" : "Up to date"}
      tone={skipped ? "quiet" : would ? "busy" : "quiet"}
      icon={
        skipped ? (
          <MinusCircle className="h-3.5 w-3.5 shrink-0 opacity-60" />
        ) : would ? (
          <Download className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <Check className="h-3.5 w-3.5 shrink-0" />
        )
      }
      note={row.skipText ?? (unknown ? row.available.reason : null)}
      action={
        would && onUpdate ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onUpdate(row.vmId)} data-testid={`update-all-one-${row.vmId}`}>
            Update
          </Button>
        ) : null
      }
    />
  );
}

function ProgressRow({ item, settled }: { item: UpdateBatchItemView; settled: boolean }) {
  return (
    <Row
      testId={`update-all-item-${item.vmId}`}
      name={item.name}
      role={item.role}
      from={item.fromVersion}
      to={item.state === "done" || item.state === "updating" ? item.toVersion : null}
      // A batch that stopped before a box started leaves its row `queued`; "Queued" over a batch
      // that is over would promise a run that is not coming.
      stateText={settled && item.state === "queued" ? "Not started" : STATE_TEXT[item.state]}
      tone={STATE_TONE[item.state]}
      icon={<StateIcon state={item.state} />}
      note={item.error ?? item.skipReason}
    />
  );
}

/**
 * What confirming the code will cost, shown inside the code dialog.
 *
 * The firewall's line is the one worth reading twice: everything the agents do on the internet goes
 * through it, so a batch that includes it takes them all offline for the length of its run — which
 * is also why they wait for it rather than starting alongside.
 */
function batchWarning(items: UpdateBatchItemView[]): React.ReactNode {
  const live = items.filter((i) => i.state !== "skipped" && i.state !== "current");
  const hasFirewall = live.some((i) => i.role === "mitm");
  const agents = live.filter((i) => i.role === "openclaw").length;
  const hasBrain = live.some((i) => i.role === "gbrain");
  return (
    <>
      {hasFirewall ? "Your firewall goes first and your agents have no internet access while it installs. " : null}
      {agents > 0 ? `Then ${agents === 1 ? "one agent updates" : `${agents} agents update`}, a few at a time, each with a backup taken first. ` : null}
      {hasBrain ? "Your brain (your agents’ shared memory) also updates with a backup taken first, and restarts when it finishes. " : null}
      {agents > 0 ? "Each agent restarts at the end, so a reply in progress is cut off. " : null}
      You can close this and come back.
    </>
  );
}

/**
 * The one line over a batch that has stopped: what it did, and what it did not.
 *
 * A batch that updated something is not a failure even when a box in it failed — the row says which
 * — so this counts rather than judging. Only a batch that updated nothing reads as one.
 */
function settledLine(batch: UpdateBatchView): string {
  if (batch.status === "cancelled") return "Queue stopped. Updates already installing kept going.";
  if (batch.status === "expired") return "The code expired before anyone entered it. Nothing was updated.";
  const done = batch.items.filter((i) => i.state === "done").length;
  const failed = batch.items.filter((i) => i.state === "failed").length;
  const skipped = batch.items.filter((i) => i.state === "skipped").length;
  if (done === 0) return batch.error ?? "Nothing could be updated. Each row says why.";
  const tail = [failed ? `${failed} failed` : null, skipped ? `${skipped} skipped` : null].filter(Boolean).join(", ");
  return `${done} ${done === 1 ? "box was" : "boxes were"} updated${tail ? `, ${tail}` : ""}. Each row says how it went.`;
}

export function UpdateEverythingDialog({
  open,
  onOpenChange,
  plan,
  batch,
  state,
  starting,
  onStartAll,
  onStartOne,
  onConfirm,
  onCancelChange,
  onCancelBatch,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: UpdatePlanView | null;
  /** The batch in flight, once there is one. Replaces the plan in the list below. */
  batch: UpdateBatchView | null;
  state: Busy;
  starting: boolean;
  onStartAll: () => void;
  onStartOne: (vmId: string) => void;
  onConfirm: CodeSubmit;
  /** Cancel the change while it is waiting for its code. */
  onCancelChange: () => void;
  /** Stop the queue on a batch that is already running. */
  onCancelBatch: () => void;
}) {
  const codeChange = batch?.status === "awaiting_code" ? batch : null;
  const running = batch?.status === "running";
  /**
   * A batch that has stopped moving but is still on screen — it finished, failed, was cancelled, or
   * its code ran out.
   *
   * Its own state because the footer and the heading differ from both of the others: there is
   * nothing left to start, so "Update all" would be a button that does nothing, and nothing left to
   * stop, so "Stop the queue" would be a lie. Just a Close, over the rows saying how it went.
   *
   * Listed explicitly rather than written as "not running and not waiting for a code". `queued` is
   * neither of those, and it is what `useUpdateAllChange` seeds a brand-new batch with — so the
   * cheap version flipped the dialog to "How the update went. Nothing could be updated." for the
   * seconds between pressing Update all and the firewall sending the code, and for the full two
   * minutes if the firewall never picked the command up.
   */
  const settled = !!batch && (["done", "failed", "expired", "cancelled"] as const).includes(batch.status as never);
  const items = batch?.items ?? [];
  const rows = plan?.rows ?? [];
  const busy = starting || state.busy || !!batch;
  // What is new, once for the whole organisation, while the dialog is still the plan.
  const notes = !batch && plan?.supported ? planReleaseNotes(rows) : null;
  // A firewall on an older build refuses a batch with itself in it while nobody gets codes. Its
  // sentence goes in a notice with the way to fix it, for a refused batch or a refused start.
  const refusal = settled && batch?.status === "failed" && isNoRecipients(batch.error) ? batch.error : isNoRecipients(state.error) ? state.error : null;

  // The code dialog is a second Dialog over this one. Radix reports a click inside it as an outside
  // click of this one, so this closes itself rather than letting the batch be cancelled by accident
  // — the mistake `closingCancels` documents on the channels side.
  const showList = !codeChange;

  return (
    <>
      <Dialog open={open && showList} onOpenChange={(o) => !o && !starting && onOpenChange(false)}>
        <DialogContent className="sm:max-w-[560px]" data-testid="update-all-dialog">
          <DialogHeader>
            <DialogTitle>{running ? "Updating your organization" : settled ? "How the update went" : "Update everything"}</DialogTitle>
            <DialogDescription>
              {running
                ? "Your firewall goes first. Your agents and brain follow once it is back. You can close this and come back."
                : settled
                  ? // The refusal itself is in the notice below, with its link.
                    refusal && refusal === batch!.error
                    ? "Nothing was updated."
                    : settledLine(batch!)
                  : plan?.supported === false
                    ? plan.unsupportedReason
                    : plan?.firstUse
                      ? "Every box in your organization, and what it would install. Nobody gets confirmation codes yet, so the update starts without one."
                      : "Every box in your organization, and what it would install. One confirmation code covers all of them, and its message lists which boxes it is for."}
            </DialogDescription>
          </DialogHeader>

          {refusal ? <NeedsChannelNotice body={refusal} testId="update-all-no-recipients" onNavigate={() => onOpenChange(false)} /> : null}

          {notes ? (
            <ReleaseNotes
              from={notes.from}
              to={notes.to}
              changes={notes.changes}
              // The rows are the decision; the list is context, so it scrolls before they do.
              className="max-h-[24vh] overflow-y-auto"
              testId="update-all-notes"
            />
          ) : null}

          {plan?.supported === false ? null : (
            <ul className="max-h-[46vh] overflow-y-auto rounded-[10px] border border-line" data-testid="update-all-rows">
              {batch
                ? items.map((item) => <ProgressRow key={item.id} item={item} settled={settled} />)
                : rows.map((row) => (
                    <PlanRow
                      key={row.vmId}
                      row={row}
                      busy={busy}
                      // Per-row Update is offered only before anything has been proposed. Once a
                      // batch exists there is one code in flight for one named set, and adding a box
                      // to it is the thing the summary the person read rules out.
                      onUpdate={batch ? null : onStartOne}
                    />
                  ))}
            </ul>
          )}

          {state.error && state.error !== refusal ? (
            <p className="text-[12.5px] text-block-fg" data-testid="update-all-error">
              {state.error}
            </p>
          ) : null}
          {state.note ? <p className="text-[12.5px] text-ink-2">{state.note}</p> : null}

          <DialogFooter sticky>
            {running ? (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
                {/* Stops the queue; it does not undo a box that is already installing, and there is
                    no "stop" for an Ansible run half way through. The label says queue for that
                    reason. */}
                <Button variant="outline" onClick={onCancelBatch} data-testid="update-all-stop">
                  <X className="h-3.5 w-3.5" />
                  Stop the queue
                </Button>
              </>
            ) : settled ? (
              // Nothing left to start and nothing left to stop. Offering "Update all" here would be
              // a button that does nothing, and "Stop the queue" would be a lie.
              <Button onClick={() => onOpenChange(false)} data-testid="update-all-close">
                Close
              </Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)} disabled={starting}>
                  Cancel
                </Button>
                <Button
                  onClick={onStartAll}
                  disabled={busy || !plan?.supported || (plan?.updatable ?? 0) === 0}
                  data-testid="update-all-submit"
                >
                  {starting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  {plan && plan.updatable > 0 ? `Update all (${plan.updatable})` : "Nothing to update"}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmCodeDialog
        change={codeChange}
        state={state}
        onSubmit={onConfirm}
        onCancel={onCancelChange}
        sender="Your firewall"
        warning={codeChange ? batchWarning(items) : null}
      />
    </>
  );
}

/**
 * Everything the header's Updates button, the Overview's update line and the modal need, in one
 * place (`UpdateStatus.tsx` holds the one instance). It owns the plan read, the change tracking and
 * the toasts; the callers own where the button sits and whether it is drawn at all.
 *
 * The plan is re-read whenever the modal opens and whenever a batch settles, rather than polled: it
 * is six rows and a GitHub answer that is cached per branch, and while a batch is running the rows
 * on screen come from the batch, not the plan.
 */
export function useUpdateEverything({ live, onRefresh }: { live: boolean; onRefresh?: () => void }) {
  const [open, setOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [plan, setPlan] = useState<UpdatePlanView | null>(null);
  const [failed, setFailed] = useState(false);
  /**
   * A batch that failed or whose code expired, kept while the dialog is open. The change hook drops
   * a batch once it ends, and the plan only carries open ones, so without this a refused batch
   * vanished and the dialog went back to "Update all" with no reason given (prod, 9 Nov 2026). A
   * batch that finished goes back to the plan, as before.
   */
  const [finished, setFinished] = useState<UpdateBatchView | null>(null);
  const openRef = useRef(false);
  openRef.current = open;
  /** The batch the dialog last followed, read again when it settles. */
  const lastBatchId = useRef<string | null>(null);
  // When the last read STARTED, so a page load that lands while one is in flight does not send a
  // second. See `refreshIfStale`.
  const lastReadAt = useRef(0);

  const readPlan = async () => {
    lastReadAt.current = Date.now();
    try {
      setPlan(await orpc.updateAll.plan());
      setFailed(false);
    } catch (error) {
      // A member who may not update anything gets a FORBIDDEN here. The button is not drawn for
      // them either way, so this stays out of their face rather than becoming a toast.
      console.error("updateAll.plan failed", error);
      setFailed(true);
    }
  };

  const change = useUpdateAllChange({
    live,
    initial: null,
    onSettled: async () => {
      onRefresh?.();
      await readPlan();
      // Read again rather than taken from the hook: it may never have held the batch's last state
      // (a confirm was waiting, or it set and cleared it in one go).
      const id = lastBatchId.current;
      if (!id || !openRef.current) return;
      try {
        const ended = await orpc.updateAll.getChange({ batchId: id });
        if (openRef.current && (ended.status === "failed" || ended.status === "expired")) setFinished(ended);
      } catch {
        // Nothing to show; the plan is already back.
      }
    },
  });

  useEffect(() => {
    if (!live) return;
    void readPlan();
  }, [live]);

  useEffect(() => {
    if (change.tracking) lastBatchId.current = change.tracking.id;
  }, [change.tracking?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const start = async (vmIds?: string[]) => {
    setFinished(null);
    setStarting(true);
    try {
      // `useFirewallChange` follows a change by `changeId`; a batch's id is its `batchId`. Mapped
      // here, as `useUpdateAllChange` maps the three RPCs, so the server keeps the name this feature
      // uses everywhere else.
      // With nobody to send a code to, the firewall starts the batch on first use: nothing to confirm.
      const note = plan?.firstUse ? "Asking your firewall to start the update…" : "Asking your firewall to confirm with you…";
      await change.start(async () => ({ changeId: (await orpc.updateAll.start({ vmIds })).batchId }), note);
    } finally {
      setStarting(false);
    }
  };

  // `change.start` swallows the failure into `state.error` and leaves `tracking` null, so the code
  // dialog never opens. Without this, pressing "Update all" on an organisation with nobody approved
  // would do nothing visible — the same gap the firewall page had to fix for its own button. While
  // the dialog is open the error stays in it, next to the rows, until it closes or a new start.
  useEffect(() => {
    if (!change.state.error || change.tracking || open) return;
    toast.error(change.state.error);
    change.setState({ busy: false, error: null, note: null });
  }, [change.state.error, change.tracking, open]); // eslint-disable-line react-hooks/exhaustive-deps

  // A batch this tab did not start — begun from the other page, or from a `start` whose response was
  // lost. The hook only seeds `tracking` from its initial value, so without this the modal would
  // draw a plan while the server already has a batch in flight.
  useEffect(() => {
    if (!live || !plan?.batch || change.tracking) return;
    change.setTracking(plan.batch);
  }, [live, plan?.batch?.id, change.tracking]); // eslint-disable-line react-hooks/exhaustive-deps

  const batch = change.tracking ?? plan?.batch ?? finished;

  const cancelBatch = async () => {
    if (!batch) return;
    try {
      await orpc.updateAll.cancel({ batchId: batch.id });
      toast.success("Queue stopped. A box already installing still finishes.");
    } catch (error) {
      toast.error((error as Error).message || "Couldn’t stop the queue.");
    }
    change.setTracking(null);
    await readPlan();
    onRefresh?.();
  };

  return {
    open,
    plan,
    batch,
    starting,
    /** The first read has answered, one way or the other. Until then the Overview draws a skeleton. */
    loaded: plan !== null || failed,
    /** The last read failed. The plan from the one before, if any, is kept. */
    failed,
    state: change.state,
    /** Whether to draw the button at all: some box with newer software found, or a batch in flight. */
    offer: offerUpdateEverything(plan, batch),
    /** What "Update all" would do, including boxes the console could not check. */
    count: plan?.updatable ?? 0,
    /** Boxes with newer software actually found (`countNewer`). */
    newer: plan?.newer ?? 0,
    running: batch?.status === "running",
    setOpen: (o: boolean) => {
      setOpen(o);
      if (o) void readPlan();
      else {
        // Closing clears what the last run left on screen; the next open starts from the plan.
        setFinished(null);
        if (change.state.error && !change.tracking) change.setState({ busy: false, error: null, note: null });
      }
    },
    /**
     * Re-read the plan unless the last read is younger than `maxAgeMs`. The console header calls
     * this on every page load: the plan is DB rows plus a GitHub answer the server caches for ten
     * minutes, and no box is asked anything, so a read per navigation would be cheap — but clicking
     * through five pages in ten seconds should still be one read, not five.
     */
    refreshIfStale: (maxAgeMs: number) => {
      if (Date.now() - lastReadAt.current < maxAgeMs) return;
      void readPlan();
    },
    startAll: () => void start(),
    startOne: (vmId: string) => void start([vmId]),
    confirm: change.confirm,
    cancelChange: () => void change.cancel(),
    cancelBatch: () => void cancelBatch(),
  };
}
