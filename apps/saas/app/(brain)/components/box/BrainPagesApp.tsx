"use client";

import { Toaster } from "sonner";
import { cn } from "@/lib/utils";
import { AskView } from "./AskView";
import { LatelyView } from "./LatelyView";
import { PagesView } from "./PagesView";
import { ExportView, ImportView } from "./PortViews";
import type { BrainApi } from "./brain-api";
import { type BrainView, ViewHead } from "./ViewHead";

export type { BrainView } from "./ViewHead";

/** The brain's pages, as the brain serves them at `/__cc/brain/*` (one bundle, one view per path). */
export function BrainPagesApp({ view, api, importMaxBytes }: { view: BrainView; api: BrainApi; importMaxBytes: number }) {
  return (
    <div className={cn("mx-auto px-4 pt-6 pb-16 md:px-9", view === "ask" ? "max-w-[880px]" : "max-w-[1280px]")} data-testid={`brain-view-${view}`}>
      {view === "import" || view === "export" ? <ViewHead view={view} /> : null}
      {view === "pages" ? <PagesView api={api} /> : null}
      {view === "lately" ? <LatelyView api={api} /> : null}
      {view === "ask" ? <AskView api={api} /> : null}
      {view === "import" ? <ImportView api={api} maxBytes={importMaxBytes} /> : null}
      {view === "export" ? <ExportView api={api} /> : null}
      <Toaster theme="system" />
    </div>
  );
}
