"use client";

import { cn } from "@/lib/utils";
import { plainWikilinks, timelineDate } from "../../lib/brain-markdown";

/** Dated entries on a line: date, what happened, where it came from. */
export function Timeline({ entries, className }: { entries: { date: string | null; summary: string | null; source: string | null }[]; className?: string }) {
  return (
    <ol className={className}>
      {entries.map((t, i) => (
        <li
          key={i}
          className={cn(
            "relative ml-1 flex flex-col gap-0.5 border-l-2 border-line py-1.5 pl-4",
            "before:absolute before:top-2.5 before:-left-[6px] before:h-2.5 before:w-2.5 before:rounded-full before:border-2 before:border-brand before:bg-surface",
            i === 0 && "before:bg-brand",
          )}
        >
          {t.date ? <span className="text-[11.5px] font-semibold text-brand-ink">{timelineDate(t.date)}</span> : null}
          <span className="text-[13px] leading-snug text-pretty text-ink">{t.summary ? plainWikilinks(t.summary) : ""}</span>
          {t.source ? <span className="text-[11.5px] text-ink-2">{t.source}</span> : null}
        </li>
      ))}
    </ol>
  );
}
