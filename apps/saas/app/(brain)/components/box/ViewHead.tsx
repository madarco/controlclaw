"use client";

import { cn } from "@/lib/utils";

export type BrainView = "pages" | "lately" | "ask" | "import" | "export";

export const VIEW_TITLE: Record<BrainView, { title: string; sub: string }> = {
  pages: { title: "Pages", sub: "Everything your agents saved, by kind. Open a page to read or correct it." },
  lately: { title: "Lately", sub: "What the brain learned, day by day, and what it knows about each person." },
  ask: { title: "Ask the brain", sub: "It answers from the pages your agents saved, and shows which ones it used." },
  import: { title: "Import", sub: "Add notes you already have." },
  export: { title: "Export", sub: "Take everything in the brain with you." },
};

/** A view's title and line, with its own control (search, day range) at the end. */
export function ViewHead({ view, children }: { view: BrainView; children?: React.ReactNode }) {
  const t = VIEW_TITLE[view];
  return (
    <div className="mb-4 flex flex-wrap items-end gap-x-4 gap-y-3">
      <div className="min-w-0 flex-1 basis-[280px]">
        <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-ink">{t.title}</h1>
        <p className="mt-1 text-[13.5px] text-pretty text-ink-2">{t.sub}</p>
      </div>
      {children}
    </div>
  );
}
