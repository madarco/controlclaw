"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Copy a text, with a short "Copied". `icon`: the icon alone, for a line that has no room. */
export function CopyButton({ text, label = "Copy", icon, className }: { text: string; label?: string; icon?: boolean; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size={icon ? "icon-xs" : "xs"}
      className={cn("shrink-0 text-ink-2", className)}
      aria-label={`${label}: ${text}`}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        });
      }}
    >
      {done ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      {icon ? null : done ? "Copied" : label}
    </Button>
  );
}

/**
 * Commands to run, one per line with a `$` in front (`prompt={false}`: a value to paste, such as a DNS
 * record), and Copy. A long line scrolls inside the block
 * and never breaks a path in two.
 */
export function CmdBlock({ lines, label, className, prompt = true }: { lines: string[]; label: string; className?: string; prompt?: boolean }) {
  return (
    <div className={cn("flex min-w-0 items-start gap-1.5 rounded-[9px] border bg-muted py-[5px] pr-[5px] pl-3", className)}>
      <pre className="min-w-0 flex-1 overflow-x-auto py-[3px] font-mono text-xs leading-relaxed whitespace-pre text-ink" aria-label={label}>
        {lines.map((l, i) => (
          <div key={i}>
            {prompt && (
              <span className="mr-2 text-muted-foreground select-none" aria-hidden="true">
                $
              </span>
            )}
            {l}
          </div>
        ))}
      </pre>
      <CopyButton text={lines.join("\n")} />
    </div>
  );
}

/** A section under the server list: a heading, one line, and its bordered list. */
export function PcSection({ title, sub, children, "data-testid": testId }: { title: string; sub: string; children: React.ReactNode; "data-testid"?: string }) {
  return (
    <section className="mt-10" data-testid={testId}>
      <div className="mb-3">
        <h2 className="text-base font-semibold tracking-[-0.01em] text-ink">{title}</h2>
        <p className="mt-0.5 text-[13.5px] text-muted-foreground">{sub}</p>
      </div>
      {children}
    </section>
  );
}

/** One bordered list, its rows divided by hairlines. */
export const PC_LIST = "rounded-[14px] border bg-surface [&>*+*]:border-t";

/** "3 agents", "1 agent", "No agents". */
export function agentsLabel(n: number): string {
  return n === 0 ? "No agents" : n === 1 ? "1 agent" : `${n} agents`;
}
