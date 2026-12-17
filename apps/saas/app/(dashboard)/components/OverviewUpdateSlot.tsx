"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Check, Clock, Download, Loader2, MinusCircle, ShieldAlert, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { orpc } from "@/lib/orpc.client";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useUpdateStatus, type UpdateStatusView } from "@/app/(vm)/components/UpdateStatus";
import { RelativeTime } from "./RelativeTime";
import { failedLastRun, needsConfirmAgain } from "@/app/(vm)/lib/auto-update-view";

/**
 * The Overview's update line: one strip of fixed height that is always there, above the agent cards.
 *
 * It used to be two banners that came and went (Update everything, and the automatic-updates
 * reminder), and each one moved the cards when it did. Now every state takes the same box, and the
 * loading state is a skeleton of that same box, so nothing below it moves on load or when the state
 * changes.
 *
 * The update half reads the console's shared status (`UpdateStatus.tsx`), so the button here and the
 * one in the header open the same dialog. The automatic-updates half is read here, once.
 */

export type UpdateSlotState =
  | { kind: "loading" }
  | { kind: "current"; checkedAt: string | null }
  | { kind: "available"; count: number }
  | { kind: "unchecked" }
  | { kind: "running" }
  | { kind: "auto-off" }
  | { kind: "auto-code" }
  | { kind: "auto-pending" }
  | { kind: "auto-confirm" }
  | { kind: "auto-failed"; reason: string }
  | { kind: "available-auto-off"; count: number }
  | { kind: "unsupported" }
  | { kind: "error" };

const AUTO_HREF = "/dashboard/firewall#automatic-updates";

const dismissKey = (orgId: string) => `auto-updates-dismissed:${orgId}`;

function readDismissed(orgId: string): boolean {
  try {
    return localStorage.getItem(dismissKey(orgId)) === "1";
  } catch {
    return false;
  }
}

/**
 * What the automatic-updates half has to say.
 *
 * - `quiet`: nothing. They are on, the reminder was dismissed (it then reads as if they were on), or
 *   the settings could not be read, which says nothing about them.
 * - `off`: the reminder, with Turn on.
 * - `pending`: on by default and not asked for yet, because nobody is approved on a chat channel to
 *   get the code (a new organization). Said plainly, so nobody takes it for "on".
 * - `code`: the firewall has sent the code that turns them on. It goes before everything but a
 *   running update: the code expires, and for a new organization this is when the default is taken
 *   up or lost.
 * - `confirm`: on in the console, but the firewall holds no permission (a new firewall, after the
 *   last agent was deleted), so every nightly run is refused. Not dismissable.
 * - `failed`: on, and the last nightly run failed, with the reason. Not dismissable; the next run
 *   that works ends it.
 */
export type AutoSlotState = "quiet" | "off" | "pending" | "code" | "confirm" | { failed: string };

/** Which line to draw, from the two reads. `auto` is null while it loads. */
export function updateSlotState(status: UpdateStatusView, auto: AutoSlotState | null): UpdateSlotState {
  if (!status.loaded || auto === null) return { kind: "loading" };
  if (status.running) return { kind: "running" };
  if (auto === "code") return { kind: "auto-code" };
  // Nightly updates are not running at all: said before the update count, which the header shows too.
  if (auto === "confirm") return { kind: "auto-confirm" };
  if (typeof auto === "object") return { kind: "auto-failed", reason: auto.failed };
  const nag: UpdateSlotState | null = auto === "off" ? { kind: "auto-off" } : auto === "pending" ? { kind: "auto-pending" } : null;
  if (status.failed) return nag ?? { kind: "error" };
  if (!status.supported) return nag ?? { kind: "unsupported" };
  if (status.count > 0) return auto === "off" ? { kind: "available-auto-off", count: status.count } : { kind: "available", count: status.count };
  if (nag) return nag;
  // Boxes "Update all" would still do, but the console could not find out what they would get. Not
  // "All up to date": that would claim what the console does not know.
  if (status.updatable > 0) return { kind: "unchecked" };
  return { kind: "current", checkedAt: status.checkedAt };
}

export type AutoRead = { orgId: string; on: boolean; byDefault: boolean; awaitingCode: boolean; confirmAgain: boolean; failed: string | null };

/** The automatic-updates half, from one read. `dismissed` hides only the "off" reminder. */
export function autoSlotOf(auto: AutoRead, dismissed: boolean): AutoSlotState {
  if (auto.awaitingCode) return "code";
  if (auto.confirmAgain) return "confirm";
  if (auto.on) return auto.failed ? { failed: auto.failed } : "quiet";
  if (auto.byDefault) return "pending";
  return dismissed ? "quiet" : "off";
}

/** How often the automatic-updates half is read again: the default's code can be sent at any beat. */
const AUTO_POLL_MS = 30_000;

/**
 * A new organization's window is made with the schema's UTC. While the default still waits, the
 * owner's browser gives it their own time zone, once, as the form does when someone opens it.
 */
function adoptBrowserTimeZone(s: { autoUpdateDefault: boolean; timezone: string; windowStartHour: number; windowHours: number }) {
  if (!s.autoUpdateDefault || s.timezone !== "UTC") return;
  let zone: string | undefined;
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return;
  }
  if (!zone || zone === "UTC" || zone === "Etc/UTC") return;
  void orpc.autoUpdate.setWindow({ windowStartHour: s.windowStartHour, windowHours: s.windowHours, timezone: zone }).catch(() => {});
}

/** The connected line. Renders nothing for a reader who may not update the organisation. */
export function OverviewUpdateSlot() {
  const status = useUpdateStatus();
  const [auto, setAuto] = useState<AutoRead | null>(null);
  const [autoFailed, setAutoFailed] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!status) return;
    let cancelled = false;
    let first = true;
    const read = () =>
      orpc.autoUpdate
        .get()
        .then((s) => {
          if (cancelled) return;
          setAuto({
            orgId: s.organizationId,
            on: s.autoUpdate,
            byDefault: s.autoUpdateDefault,
            awaitingCode: s.pending?.status === "awaiting_code",
            confirmAgain: needsConfirmAgain(s) && s.pending?.status !== "queued" && s.pending?.status !== "awaiting_code",
            failed: failedLastRun(s)?.error ?? null,
          });
          setAutoFailed(false);
          if (first) {
            setDismissed(readDismissed(s.organizationId));
            adoptBrowserTimeZone(s);
          }
          first = false;
        })
        .catch((error) => {
          console.error("autoUpdate.get failed", error);
          if (!cancelled) setAutoFailed(true);
        });
    void read();
    const timer = setInterval(() => void read(), AUTO_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [!!status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!status) return null;
  const autoState: AutoSlotState | null = autoFailed ? "quiet" : auto ? autoSlotOf(auto, dismissed) : null;
  return (
    <UpdateSlotLine
      state={updateSlotState(status, autoState)}
      onUpdate={status.open}
      onDismissAuto={() => {
        if (!auto) return;
        try {
          localStorage.setItem(dismissKey(auto.orgId), "1");
        } catch {
          // Private window: dismissed for this page view only.
        }
        setDismissed(true);
      }}
    />
  );
}

const boxes = (n: number) => `${n} ${n === 1 ? "box has" : "boxes have"}`;
function upToDate(checkedAt: string | null) {
  return (
    <>
      <b>All up to date.</b>{" "}
      {checkedAt ? (
        <>
          Checked <RelativeTime date={checkedAt} />.
        </>
      ) : null}
    </>
  );
}

const updates = (n: number) => `${n} ${n === 1 ? "update" : "updates"}`;

/**
 * Two versions of every sentence: the long one on a wide row, a short one below `xl`, where it
 * shares the row with up to two buttons (340px on a phone) and must not be cut off.
 */
function copyFor(state: Exclude<UpdateSlotState, { kind: "loading" }>): { long: React.ReactNode; short: React.ReactNode } {
  switch (state.kind) {
    case "current":
      return { long: upToDate(state.checkedAt), short: upToDate(state.checkedAt) };
    case "available":
      return {
        long: (
          <>
            <b>{boxes(state.count)}</b> an update ready.
          </>
        ),
        short: (
          <>
            <b>{updates(state.count)}</b> ready.
          </>
        ),
      };
    case "running":
      return { long: "Your boxes are updating, firewall first.", short: "Updating, firewall first." };
    case "auto-off":
      return {
        long: (
          <>
            <b>Automatic updates are off.</b> Pick a nightly time to keep your boxes up to date.
          </>
        ),
        short: <b>Automatic updates are off.</b>,
      };
    case "auto-code":
      return {
        long: (
          <>
            <b>Confirm automatic updates.</b> Enter the code your firewall sent you.
          </>
        ),
        short: <b>Confirm automatic updates.</b>,
      };
    case "auto-pending":
      return {
        long: (
          <>
            <b>Automatic updates</b> start once someone is approved on a chat channel to confirm them.
          </>
        ),
        short: <b>Automatic updates wait for a channel.</b>,
      };
    case "auto-confirm":
      return {
        long: (
          <>
            <b>Your firewall needs to confirm automatic updates again.</b> Nightly updates don’t run until it does.
          </>
        ),
        short: <b>Confirm automatic updates again.</b>,
      };
    case "auto-failed":
      return {
        long: (
          <>
            <b>The last nightly update failed:</b> {state.reason}
          </>
        ),
        short: <b>The last nightly update failed.</b>,
      };
    case "available-auto-off":
      return {
        long: (
          <>
            <b>{boxes(state.count)}</b> an update ready. Automatic updates are off.
          </>
        ),
        // The Turn on button does not fit next to Update below `xl`, so it is a link here.
        short: (
          <>
            <b>{updates(state.count)}</b> ready.{" "}
            <Link href={AUTO_HREF} className="font-medium text-ink underline underline-offset-2" data-testid="overview-update-slot-auto-inline">
              Auto updates off
            </Link>
          </>
        ),
      };
    case "unchecked":
      return { long: "Couldn’t check your boxes for updates.", short: "Couldn’t check for updates." };
    case "unsupported":
      return { long: "Your firewall can’t update all boxes at once yet. Update each box from its own page.", short: "Update each box from its own page." };
    case "error":
      return { long: "Couldn’t check for updates.", short: "Couldn’t check for updates." };
  }
}

/**
 * The line itself, for the page and for `/demo/updates-header`.
 *
 * Fixed height at each width: one row from `sm`, two text lines on a phone, with the actions on
 * the right in both. The copy is short enough to fit two lines at 375px next to two small buttons.
 */
export function UpdateSlotLine({
  state,
  onUpdate,
  onDismissAuto,
}: {
  state: UpdateSlotState;
  onUpdate: () => void;
  onDismissAuto: () => void;
}) {
  const frame = "mb-3 flex h-[64px] items-center gap-3 rounded-[10px] border px-3.5 sm:h-[50px]";
  if (state.kind === "loading") {
    return (
      <div className={cn(frame, "border-line bg-surface")} data-testid="overview-update-slot" data-state="loading" aria-busy="true">
        <Skeleton className="h-4 w-4 shrink-0 rounded-full" />
        <Skeleton className="h-3.5 w-[min(320px,50%)]" />
        <Skeleton className="ml-auto h-8 w-[96px] shrink-0" />
      </div>
    );
  }

  const tone =
    // Neutral for "unsupported" and "unchecked": a firewall that has not reported yet (a new org)
    // lands in the first, and neither is something wrong.
    state.kind === "current" || state.kind === "unsupported" || state.kind === "unchecked" || state.kind === "auto-pending"
      ? "border-line bg-surface"
      : state.kind === "error" || state.kind === "auto-confirm" || state.kind === "auto-failed"
        ? "border-ask-border bg-ask-soft"
        : "border-brand-border bg-brand-soft";

  const icon =
    state.kind === "current" ? (
      <Check className="h-4 w-4 shrink-0 text-allow-fg" />
    ) : state.kind === "running" ? (
      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-brand-soft-fg" />
    ) : state.kind === "auto-off" || state.kind === "auto-code" ? (
      <ShieldAlert className="h-4 w-4 shrink-0 text-brand-soft-fg" />
    ) : state.kind === "error" || state.kind === "auto-confirm" || state.kind === "auto-failed" ? (
      <AlertTriangle className="h-4 w-4 shrink-0 text-ask-fg" />
    ) : state.kind === "auto-pending" ? (
      <Clock className="h-4 w-4 shrink-0 text-ink-2" />
    ) : state.kind === "unsupported" || state.kind === "unchecked" ? (
      <MinusCircle className="h-4 w-4 shrink-0 text-ink-2" />
    ) : (
      <Download className="h-4 w-4 shrink-0 text-brand-soft-fg" />
    );

  const { long, short } = copyFor(state);

  const autoLink = (
    <Button asChild size="sm" variant="outline" className="h-8 px-2.5" data-testid="overview-update-slot-auto">
      <Link href={AUTO_HREF}>
        <span className="xl:hidden">Turn on</span>
        <span className="hidden xl:inline">Turn on automatic updates</span>
      </Link>
    </Button>
  );
  const updateButton = (count: number) => (
    <Button size="sm" className="h-8 px-2.5" onClick={onUpdate} data-testid="overview-update-slot-update">
      <Download className="h-3.5 w-3.5" />
      <span className="xl:hidden">Update ({count})</span>
      <span className="hidden xl:inline">Update everything ({count})</span>
    </Button>
  );
  const dismiss = (
    <button
      type="button"
      aria-label="Dismiss automatic updates reminder"
      onClick={onDismissAuto}
      className="grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-surface hover:text-ink"
      data-testid="overview-update-slot-dismiss"
    >
      <X className="h-4 w-4" />
    </button>
  );

  const actions: React.ReactNode =
    state.kind === "available" ? (
      updateButton(state.count)
    ) : state.kind === "running" ? (
      <Button size="sm" variant="outline" className="h-8 px-2.5" onClick={onUpdate} data-testid="overview-update-slot-progress">
        <span className="xl:hidden">Progress</span>
        <span className="hidden xl:inline">See progress</span>
      </Button>
    ) : state.kind === "auto-off" ? (
      <>
        {autoLink}
        {dismiss}
      </>
    ) : state.kind === "auto-pending" ? (
      <Button asChild size="sm" variant="outline" className="h-8 px-2.5" data-testid="overview-update-slot-pending">
        <Link href={AUTO_HREF}>Details</Link>
      </Button>
    ) : state.kind === "auto-confirm" ? (
      <Button asChild size="sm" className="h-8 px-2.5" data-testid="overview-update-slot-confirm">
        <Link href={AUTO_HREF}>Confirm</Link>
      </Button>
    ) : state.kind === "auto-failed" ? (
      <Button asChild size="sm" variant="outline" className="h-8 px-2.5" data-testid="overview-update-slot-failed">
        <Link href={AUTO_HREF}>Details</Link>
      </Button>
    ) : state.kind === "auto-code" ? (
      <Button asChild size="sm" className="h-8 px-2.5" data-testid="overview-update-slot-code">
        <Link href={AUTO_HREF}>Enter code</Link>
      </Button>
    ) : state.kind === "available-auto-off" ? (
      <>
        <span className="hidden xl:contents">{autoLink}</span>
        {updateButton(state.count)}
      </>
    ) : state.kind === "unchecked" ? (
      // The dialog lists which boxes, and Update all still does them.
      <Button size="sm" variant="outline" className="h-8 px-2.5" onClick={onUpdate} data-testid="overview-update-slot-details">
        Details
      </Button>
    ) : state.kind === "unsupported" ? (
      <Button asChild size="sm" variant="outline" className="h-8 px-2.5">
        <Link href="/dashboard/firewall">Open firewall</Link>
      </Button>
    ) : null;

  return (
    <div className={cn(frame, tone)} data-testid="overview-update-slot" data-state={state.kind}>
      {icon}
      <p className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-[18px] text-ink-2 sm:line-clamp-1 [&_b]:font-semibold [&_b]:text-ink">
        <span className="hidden xl:inline">{long}</span>
        <span className="xl:hidden">{short}</span>
      </p>
      {actions ? <div className="flex shrink-0 items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}
