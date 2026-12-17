"use client";

import { useState } from "react";
import { OctagonX } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { KillSwitchPanel } from "./KillSwitchPanel";
import { killHeadline, type KillSwitchView } from "../lib/kill-switch.schema";

/**
 * The kill switch in the console header (`apps/saas/docs/features/kill-switch.md`).
 *
 * In the header rather than on a settings page somewhere, because the brief for this feature is
 * "reachable on a phone in two taps": tap the octagon, tap Stop everything. It is the same size and
 * shape as the notification bell next to it, and it turns solid red the moment anything is stopped,
 * so the state is visible from every page without reading a word.
 *
 * A sheet rather than a dialog: it has to hold a row per agent on a 375px screen, and a sheet is
 * the one surface in this console that scrolls properly when it does.
 */
export function KillSwitchButton({ view, canManage }: { view: KillSwitchView; canManage: boolean }) {
  const [open, setOpen] = useState(false);
  // The same line the banner shows, so the button's colour and its tooltip can never disagree with
  // the band above them: amber for "could not be stopped", red for "is stopped".
  const headline = killHeadline(view);
  const stopped = headline !== null;
  // Nothing to stop and no permission to stop it: the header stays uncluttered. A member still
  // sees it once something IS stopped, because the state matters to them even read-only.
  if (!canManage && !stopped) return null;

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          aria-label={headline?.text ?? "Emergency stop"}
          title={headline?.text ?? "Emergency stop"}
          data-testid="kill-switch-trigger"
          data-stopped={stopped ? "true" : "false"}
          data-failed={headline?.failed ? "true" : "false"}
          className={cn(
            "relative inline-grid h-[34px] w-[34px] place-items-center rounded-[9px] border",
            headline?.failed
              ? "border-ask bg-ask text-ask-fg hover:opacity-90"
              : stopped
                ? "border-block bg-block text-white hover:opacity-90"
                : "border-line bg-surface text-ink-2 hover:bg-bg-2 hover:text-block",
          )}
        >
          <OctagonX className="h-4 w-4" />
        </button>
      </SheetTrigger>
      <SheetContent side="right" className="flex w-full flex-col gap-4 overflow-y-auto p-5 sm:max-w-[520px]">
        <SheetHeader className="p-0">
          <SheetTitle>Emergency stop</SheetTitle>
          <SheetDescription>
            Cut your agents off at your firewall and stop OpenClaw. The machines stay up, so nothing is lost and you can still look at
            what happened.
          </SheetDescription>
        </SheetHeader>
        <KillSwitchPanel view={view} />
      </SheetContent>
    </Sheet>
  );
}
