"use client";

import { createContext, useContext, useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Download, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { UpdateEverythingDialog, useUpdateEverything } from "./UpdateEverything";
import { announceUpdatesChanged, BATCH_SETTLED, UPDATES_CHANGED } from "@controlclaw/console-ui/lib/update-events";

/**
 * Whether anything in the organisation can be updated, for every console page at once.
 *
 * One provider in the console shell owns the plan read, the batch tracking and the one Update
 * everything dialog. The header button and the Overview's update line both read it, so a page load
 * costs one plan read, and two places cannot open two dialogs over the same batch.
 *
 * The plan is cheap: database rows plus a GitHub answer the server caches for ten minutes. No box is
 * asked anything. It is re-read on each page load, but not more than once a minute.
 */

/** How old a plan may be before a page load reads it again. */
export const PLAN_MAX_AGE_MS = 60_000;

/** How often an open, visible page re-reads it anyway: a box finishing its install changes nothing on screen. */
const PLAN_POLL_MS = 5 * 60_000;

// The events between the update flows and the header live with the shared views, which fire them.
export { announceUpdatesChanged, BATCH_SETTLED };

export type UpdateStatusView = {
  /** The first read has answered, one way or the other. */
  loaded: boolean;
  /** The last read failed. */
  failed: boolean;
  /** False when the org has no firewall, or its firewall is too old for a batch. */
  supported: boolean;
  /** How many boxes have newer software the console found. The header's badge. */
  count: number;
  /** How many boxes "Update all" would do: `count` plus the ones the console could not check. */
  updatable: number;
  /** A batch exists: waiting for its code, running, or just finished. */
  hasBatch: boolean;
  /** A batch is installing. */
  running: boolean;
  /** Draw the header button: newer software found, or a batch in flight. */
  offer: boolean;
  /** When the console last asked GitHub (ISO), for "All up to date". */
  checkedAt: string | null;
  /** Open the Update everything dialog. */
  open: () => void;
};

const UpdateStatusContext = createContext<UpdateStatusView | null>(null);

/** Null outside the console, and for a reader who may not update the whole organisation. */
export function useUpdateStatus(): UpdateStatusView | null {
  return useContext(UpdateStatusContext);
}

/**
 * `enabled` is the same rule as the batch itself: the reader may manage both agents and the
 * firewall (`update-all.server.ts` `requireManage`). Anyone else gets no context, so neither the
 * header button nor the Overview line is drawn and no request is made.
 *
 * `demo` replaces the live read with a fixed value, for `/demo` pages that render the whole shell.
 */
export function UpdateStatusProvider({
  enabled,
  demo,
  children,
}: {
  enabled: boolean;
  demo?: UpdateStatusView;
  children: React.ReactNode;
}) {
  if (demo) return <UpdateStatusContext.Provider value={demo}>{children}</UpdateStatusContext.Provider>;
  if (!enabled) return <>{children}</>;
  return <LiveUpdateStatus>{children}</LiveUpdateStatus>;
}

function LiveUpdateStatus({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  // When a batch settles, the page underneath (agent cards, the firewall's version) is stale too.
  // A batch settling also tells the pages that keep their own reads (the Firewall page's version line).
  const everything = useUpdateEverything({
    live: true,
    onRefresh: () => {
      router.refresh();
      window.dispatchEvent(new Event(BATCH_SETTLED));
    },
  });

  // Each page load. The hook's own first read runs before this on mount, so this one is skipped then.
  useEffect(() => {
    everything.refreshIfStale(PLAN_MAX_AGE_MS);
  }, [pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  // A single box's update settling, coming back to the tab, and a slow poll while it stays open:
  // the three ways the count goes stale without a navigation.
  useEffect(() => {
    const now = () => everything.refreshIfStale(0);
    const ifStale = () => {
      if (document.visibilityState === "visible") everything.refreshIfStale(PLAN_MAX_AGE_MS);
    };
    const poll = setInterval(ifStale, PLAN_POLL_MS);
    window.addEventListener(UPDATES_CHANGED, now);
    document.addEventListener("visibilitychange", ifStale);
    return () => {
      clearInterval(poll);
      window.removeEventListener(UPDATES_CHANGED, now);
      document.removeEventListener("visibilitychange", ifStale);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const value: UpdateStatusView = {
    loaded: everything.loaded,
    failed: everything.failed,
    supported: everything.plan?.supported ?? false,
    count: everything.newer,
    updatable: everything.count,
    hasBatch: !!everything.batch,
    running: everything.running,
    offer: everything.offer,
    checkedAt: everything.plan?.checkedAt ?? null,
    open: () => everything.setOpen(true),
  };

  return (
    <UpdateStatusContext.Provider value={value}>
      {children}
      <UpdateEverythingDialog
        open={everything.open}
        onOpenChange={everything.setOpen}
        plan={everything.plan}
        batch={everything.batch}
        state={everything.state}
        starting={everything.starting}
        onStartAll={everything.startAll}
        onStartOne={everything.startOne}
        onConfirm={everything.confirm}
        onCancelChange={everything.cancelChange}
        onCancelBatch={everything.cancelBatch}
      />
    </UpdateStatusContext.Provider>
  );
}

/**
 * The header's Updates button (it opens Update everything). Below `xl` it is an icon with the count as a badge, the
 * size of the bell beside it, so the header does not overflow on a phone.
 */
export function HeaderUpdateButton({
  count,
  running,
  onClick,
}: {
  count: number;
  running: boolean;
  onClick: () => void;
}) {
  const label = running
    ? "Updating everything"
    : `Updates: ${count} ${count === 1 ? "box has" : "boxes have"} an update`;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      data-testid="header-update-all"
      className={cn(
        "relative inline-flex h-[34px] shrink-0 items-center justify-center gap-1.5 rounded-[9px] border text-[13px] font-medium",
        "w-[34px] xl:w-auto xl:px-3",
        running
          ? "border-line bg-surface text-ink-2 hover:bg-bg-2 hover:text-ink"
          : "border-brand-border bg-brand-soft text-brand-soft-fg hover:bg-brand-soft/70",
      )}
    >
      {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
      <span className="hidden whitespace-nowrap xl:inline">{running ? "Updating…" : "Updates"}</span>
      {running ? null : (
        <span
          data-testid="header-update-all-count"
          className={cn(
            "grid h-[18px] min-w-[18px] place-items-center rounded-full bg-brand px-1 text-[11px] leading-none font-semibold text-white tabular-nums",
            // A badge on the icon's corner when there is no label; inline after it when there is.
            "absolute -top-[6px] -right-[6px] ring-2 ring-bg-2 xl:static xl:ring-0",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}

/** The connected button: drawn only when something can be updated or a batch is running. */
export function ConsoleUpdateButton() {
  const status = useUpdateStatus();
  if (!status?.offer) return null;
  return <HeaderUpdateButton count={status.count} running={status.running} onClick={status.open} />;
}
