"use client";

import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A bordered section that folds to one row: icon, title, a one-line summary and a chevron. The
 * create-agent dialog uses it for the parts most people never change ("Size and location", "Start
 * from a backup"), so the closed row has to say what happens if it stays closed.
 *
 * Controlled: the caller owns `open`, because some callers must open it themselves (a backup that
 * is already picked has to be visible).
 */
export function CollapsibleSection({
  open,
  onOpenChange,
  icon,
  title,
  summary,
  panelId,
  panelClassName,
  testid,
  toggleTestid,
  summaryTestid,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  icon: React.ReactNode;
  title: string;
  summary: React.ReactNode;
  panelId: string;
  panelClassName?: string;
  testid?: string;
  toggleTestid?: string;
  summaryTestid?: string;
  children: React.ReactNode;
}) {
  return (
    // min-w-0: inside a grid (a FormItem) the unwrapped summary would otherwise set the width.
    <div className="min-w-0 rounded-[11px] border border-line" data-testid={testid}>
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-controls={panelId}
        className="flex w-full items-center gap-2.5 px-3.5 py-3 text-left"
        data-testid={toggleTestid}
      >
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-bg-2 text-ink-2">{icon}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium text-ink">{title}</span>
          <span className="block truncate text-[12.5px] text-ink-2" data-testid={summaryTestid}>
            {summary}
          </span>
        </span>
        <ChevronDown size={16} className={cn("shrink-0 text-ink-2 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div id={panelId} className={cn("border-t border-line px-3.5 py-3.5", panelClassName)}>
          {children}
        </div>
      ) : null}
    </div>
  );
}
