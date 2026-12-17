"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import type { DirectorySkillFile } from "@controlclaw/templates/skill-directory";
import { sizeText, type SkillFileData } from "../lib/org-skills.schema";
import { SkillMarkdown } from "./SkillMarkdown";

/**
 * Every file of a skill, read-only: a list to pick from and the one picked. `SKILL.md` can be read
 * rendered or as it was written; any other text file is shown as written; a file that is not text
 * is shown as its name and size, never as text.
 */

const IS: Record<DirectorySkillFile["is"], string | null> = { instructions: "instructions", setup: "setup", runnable: "can be run", file: null };

export function SkillFiles({ files, summary, className }: { files: SkillFileData[]; summary: DirectorySkillFile[]; className?: string }) {
  const [path, setPath] = useState(summary[0]?.path ?? "");
  const [source, setSource] = useState(false);
  const meta = summary.find((f) => f.path === path) ?? summary[0];
  const file = files.find((f) => f.path === meta?.path);
  if (!meta) return null;
  return (
    <div className={cn("grid gap-3 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]", className)} data-testid="skill-files">
      <ul className="flex gap-1.5 overflow-x-auto md:block md:space-y-1 md:overflow-visible">
        {summary.map((f) => (
          <li key={f.path} className="shrink-0">
            <button
              type="button"
              onClick={() => setPath(f.path)}
              aria-current={f.path === meta.path}
              className={cn(
                "w-full rounded-lg border px-2.5 py-1.5 text-left font-mono text-[12px] whitespace-nowrap md:whitespace-normal md:[overflow-wrap:anywhere]",
                f.path === meta.path ? "border-brand bg-brand-soft text-ink" : "border-transparent text-ink-2 hover:bg-bg-2",
              )}
              data-testid="skill-file"
            >
              {f.path}
              {IS[f.is] ? <span className="ml-1.5 font-sans text-[11px] text-ink-2">{IS[f.is]}</span> : null}
            </button>
          </li>
        ))}
      </ul>
      <div className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-ink-2">
          <span className="[overflow-wrap:anywhere]">
            <span className="font-mono text-ink">{meta.path}</span> · {sizeText(meta.bytes)}
            {meta.is === "runnable" ? " · the agent can run this file" : ""}
          </span>
          {meta.path === "SKILL.md" && file ? (
            <button type="button" className="text-brand-ink underline" onClick={() => setSource(!source)} data-testid="skill-file-toggle">
              {source ? "Show formatted" : "Show source"}
            </button>
          ) : null}
        </div>
        {!file || meta.binary || file.encoding === "base64" ? (
          <p className="rounded-[10px] border border-line bg-bg-2 p-3 text-[13px] text-ink-2" data-testid="skill-file-binary">
            This file isn’t text, so it can’t be shown here. It’s installed with the skill, unchanged.
          </p>
        ) : meta.path === "SKILL.md" && !source ? (
          <div className="max-h-[36rem] overflow-auto rounded-[10px] border border-line p-4">
            <SkillMarkdown text={file.content} />
          </div>
        ) : (
          <pre className="max-h-[36rem] min-w-0 overflow-auto rounded-[10px] border border-line bg-bg-2 p-3 font-mono text-[12px] leading-[1.55] text-ink" data-testid="skill-file-text">
            {file.content}
          </pre>
        )}
      </div>
    </div>
  );
}
