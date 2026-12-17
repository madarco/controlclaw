"use client";

import Link from "next/link";
import { AlertTriangle, OctagonX } from "lucide-react";
import { cn } from "@/lib/utils";
import { killHeadline, type KillSwitchView } from "../lib/kill-switch.schema";

/**
 * The org-wide banner, across the top of every console page while anything is stopped
 * (`apps/saas/docs/features/kill-switch.md`).
 *
 * Above the page rather than inside it, and never dismissible: the whole point of an emergency
 * stop is that nobody in the organisation should be able to spend ten minutes wondering why their
 * agent has gone quiet. It is shown to members as well as to owners — a read-only member is
 * exactly the person who needs to be told why nothing is answering.
 */
export function KillSwitchBanner({ view }: { view: Pick<KillSwitchView, "engaged" | "stoppedCount" | "failedCount" | "engagedBy"> }) {
  const headline = killHeadline(view);
  if (!headline) return null;
  return (
    <div
      role="status"
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-[7px] text-[13px] font-medium text-white md:px-[18px]",
        // A failure is amber rather than red, because red here reads as "it is stopped" and the
        // whole content of that line is that it is not.
        headline.failed ? "bg-ask text-ask-fg" : "bg-block",
      )}
      data-testid="kill-banner"
      data-failed={headline.failed ? "true" : "false"}
    >
      {headline.failed ? <AlertTriangle className="h-[15px] w-[15px] shrink-0" /> : <OctagonX className="h-[15px] w-[15px] shrink-0" />}
      <span className="min-w-0">
        {headline.text}
        {headline.failed ? (
          <span className="font-normal opacity-80">
            {view.failedCount === 1 ? " · it is still running." : " · they are still running."} Open your agents and try again.
          </span>
        ) : (
          <>
            {view.engagedBy ? <span className="font-normal opacity-80"> · {view.engagedBy} turned on the emergency stop</span> : null}
            <span className="font-normal opacity-80"> · no model calls, no web, no channels</span>
          </>
        )}
      </span>
      <Link href="/dashboard/agents" className="ml-auto shrink-0 underline underline-offset-2 hover:opacity-80">
        Open your agents
      </Link>
    </div>
  );
}
