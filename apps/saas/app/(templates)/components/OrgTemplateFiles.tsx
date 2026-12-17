"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import type { OrgTemplateFile } from "../lib/org-templates.schema";

/** The files of a template, read-only: a list to pick from and the text of the one picked. */
export function OrgTemplateFiles({ files, className }: { files: OrgTemplateFile[]; className?: string }) {
  const ordered = [...files].sort((a, b) => (a.path === "template.yaml" ? -1 : b.path === "template.yaml" ? 1 : a.path.localeCompare(b.path)));
  const [path, setPath] = useState(ordered[0]?.path ?? "");
  const file = ordered.find((f) => f.path === path) ?? ordered[0];
  if (!file) return null;
  return (
    <div className={cn("grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]", className)} data-testid="org-template-files">
      <ul className="flex gap-1.5 overflow-x-auto md:block md:space-y-1 md:overflow-visible">
        {ordered.map((f) => (
          <li key={f.path} className="shrink-0">
            <button
              type="button"
              onClick={() => setPath(f.path)}
              aria-current={f.path === file.path}
              className={cn(
                "w-full rounded-lg border px-2.5 py-1.5 text-left font-mono text-[12px] whitespace-nowrap md:whitespace-normal md:[overflow-wrap:anywhere]",
                f.path === file.path ? "border-brand bg-brand-soft text-ink" : "border-transparent text-ink-2 hover:bg-bg-2",
              )}
              data-testid="org-template-file"
            >
              {f.path}
              {f.executable ? <span className="ml-1.5 font-sans text-[11px] text-ink-2">script</span> : null}
            </button>
          </li>
        ))}
      </ul>
      <pre className="max-h-[32rem] min-w-0 overflow-auto rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12px] leading-[1.55] text-ink" data-testid="org-template-file-text">
        {file.content}
      </pre>
    </div>
  );
}
